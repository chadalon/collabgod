// SPDX-License-Identifier: GPL-3.0-or-later
//
// The app shell's page: connects to the app over the bridge, keeps engine frames
// coming (pushed or pulled), draws the timeline, and shows the diagnostics panel.

import { BridgeClient, CommandQueue, type EventName, type JuceBackend } from '@collabgod/bridge';
import { AudioPanel, type AudioStatus } from './audio';
import { isTempo, isTimeSignature } from '@collabgod/session';
import { type Diagnostics, formatDiagnostics, type HostInfo, ProbeTracker } from './diagnostics';
import { noSamples } from './engine/document';
import { EngineProjector, holdsEngineCommands } from './engine/projector';
import { type FrameDelivery, FrameFeed } from './feed';
import type { ShaderGl } from './glsl';
import { bridgeProjectApp, ProjectController, type ProjectPrompts } from './project';
import { runSelfCheck } from './selfcheck';
import { RateMeter, RollingTimings } from './stats';
import { Surface } from './surface';
import {
  BenchmarkRun,
  type BenchmarkReport,
  benchmarkSession,
  formatReport,
  fullPlan,
  type PhasePlan,
  quickPlan,
} from './timeline/benchmark';
import { checkTimelineDrawing } from './timeline/check';
import { GeneratedSamples } from './timeline/generated';
import { generatedSource, noLocalSamples } from './timeline/peakCache';
import { type PeakComputer, startPeakComputer } from './timeline/peakWorker';
import { Timeline } from './timeline/timeline';
import { formatPosition, idleTransport, PlayheadClock, Transport } from './transport';

export interface ShellOptions {
  /** The peak worker's bundled script; without it peaks are built on the main thread. */
  readonly peakWorkerSource?: string;
  /** Turns snapping to the grid on and off. */
  readonly snapButton?: HTMLButtonElement | null;
  /** Asks the person about unsaved changes and files that will not open; without it every answer is "cancel". */
  readonly prompts?: ProjectPrompts;
  /** The transport bar's controls; without them the transport is driven by keys and the ruler only. */
  readonly transportBar?: TransportBar;
}

/** The transport bar (#30): plain HTML until the design system (#33) restyles it. */
export interface TransportBar {
  readonly play: HTMLButtonElement;
  readonly loop: HTMLButtonElement;
  readonly metronome: HTMLButtonElement;
  readonly tempo: HTMLInputElement;
  readonly numerator: HTMLInputElement;
  readonly denominator: HTMLSelectElement;
  readonly position: HTMLElement;
}

/** The transport commands the bar and the keyboard give. */
export type TransportCommand = 'play' | 'loop' | 'metronome';

/** How often the engine is read back and checked against the session (engine-projection finding 2). */
export const ENGINE_CHECK_MS = 5000;

/** Answers every question with no: for a page with nobody to ask, such as the tests'. */
const declineAll: ProjectPrompts = {
  unsavedChanges: () => Promise.resolve('cancel'),
  cannotOpen: () => Promise.resolve(false),
  tell: () => Promise.resolve(),
};

/** The project commands the toolbar and the keyboard give. */
export type ProjectCommand = 'new' | 'open' | 'save' | 'saveAs' | 'saveAsNew' | 'undo' | 'redo';

export class Shell {
  private readonly client: BridgeClient;
  private readonly queue: CommandQueue;
  /** Keeps the engine a projection of the session (#29). */
  readonly projector: EngineProjector;
  /** This person's transport (#30): personal, never part of the session. */
  readonly transport: Transport;
  private readonly clock = new PlayheadClock();
  private readonly bar: TransportBar | undefined;
  private shownPosition = '';
  private readonly feed: FrameFeed;
  private readonly probes = new ProbeTracker();
  private readonly roundTrip = new RollingTimings(120);
  private readonly drawRate = new RateMeter();
  private readonly eventsSeen = new Set<EventName>();
  private pushedFrames = 0;
  private host: HostInfo | undefined;
  private nextPanelUpdate = 0;
  private audio: AudioStatus | undefined;
  private audioEvents = 0;
  private readonly audioPanel: AudioPanel | undefined;
  private readonly peakComputer: PeakComputer;
  private readonly samples = new GeneratedSamples();
  /** Undefined if this web view has no WebGL2, or the timeline's programs would not build. */
  readonly timeline: Timeline | undefined;
  private benchmark: { run: BenchmarkRun; done: (report: BenchmarkReport) => void } | undefined;
  private lastBenchmark: string | undefined;
  /** Whether the benchmark's session is on screen in place of the open project's. */
  private benchmarkOnScreen = false;
  /**
   * Whether the engine follows the open project yet. Not until `start` has read back what
   * the engine holds: a batch sent before that could add tracks an earlier page left there.
   */
  private engineFollows = false;
  /** The open project (#161). */
  readonly project: ProjectController;
  private closeRequests = 0;
  private selfChecking = false;

  constructor(
    backend: JuceBackend,
    private readonly surface: Surface,
    private readonly panel: HTMLElement,
    audioRoot?: HTMLElement,
    options: ShellOptions = {},
  ) {
    this.client = new BridgeClient(backend);
    this.peakComputer = startPeakComputer(options.peakWorkerSource, (text) => this.report('warning', text));
    // No source finds a real clip's file until #32; the benchmark's made-up samples are built here.
    const peaks = generatedSource(this.samples, this.peakComputer, noLocalSamples);
    if (surface.gl === null) {
      this.timeline = undefined;
      this.report('error', 'This web view has no WebGL2, so the timeline cannot be drawn (webview-ui finding 3)');
    } else {
      this.timeline = new Timeline(surface.gl, {
        peaks,
        report: (level, text) => this.report(level, text),
        onSeek: (tick) => this.transport.seek(tick),
        onLoop: (range) => this.transport.setLoop(range),
      });
      this.timeline.attach(surface.canvas);
      surface.setPainter(this.timeline);
    }
    const snap = options.snapButton;
    if (snap !== null && snap !== undefined) {
      const show = (): void => snap.setAttribute('aria-pressed', String(this.timeline?.snap ?? false));
      snap.addEventListener('click', () => {
        this.timeline?.setSnap(!this.timeline.snap);
        show();
      });
      show();
    }
    this.project = new ProjectController(
      bridgeProjectApp((name, ...params) => this.client.call(name, ...params)),
      options.prompts ?? declineAll,
      { report: (level, text) => this.report(level, text) },
    );
    this.project.onChange = () => this.showProject();

    this.client.on(
      'closeRequested',
      () => {
        this.eventsSeen.add('closeRequested');
        this.closeRequests += 1;
        // The self-check asks for this itself, to see it arrive; the app must not close then.
        if (!this.selfChecking) void this.closeIfAllowed();
      },
      (e) => this.report('error', e.message),
    );

    this.queue = new CommandQueue((batch) => this.client.sendCommands(batch), {
      onError: (e, batch) => {
        if (holdsEngineCommands(batch)) this.projector.batchRefused(e, batch);
        else this.report('error', `Commands refused: ${message(e)}`);
      },
    });
    // The open project finds where its samples are on this machine (`sampleResolutions`,
    // #161), but the engine is not given them until #32 makes clips playable: every clip is
    // left out of the engine and listed as missing, and the timeline draws it as a
    // placeholder (#31).
    this.projector = new EngineProjector(
      {
        push: (command) => this.queue.pushCommand(command),
        request: () => this.queue.request(),
        flush: () => this.queue.flush(),
        readback: () => this.client.call('engineReadback'),
      },
      noSamples,
      (level, text) => this.report(level, text),
    );
    this.queue.addProducer(() => this.projector.produce());
    // After the projector's, so a tempo change's new playhead and loop go with the clips' moves.
    this.transport = new Transport({
      push: (command) => this.queue.pushCommand(command),
      request: () => this.queue.request(),
    });
    this.queue.addProducer(() => this.transport.produce());
    this.bar = options.transportBar;
    if (this.bar !== undefined) this.attachTransportBar(this.bar);
    this.feed = new FrameFeed(
      'pull',
      () => this.client.call('pullFrame'),
      (e) => this.report('warning', `pullFrame: ${message(e)}`),
    );

    this.client.on(
      'frame',
      (frame) => {
        this.eventsSeen.add('frame');
        this.pushedFrames += 1;
        this.receive(frame);
      },
      (e) => this.report('error', e.message),
    );

    this.audioPanel =
      audioRoot === undefined
        ? undefined
        : new AudioPanel(audioRoot, {
            list: () => this.client.call('audioDevices'),
            choose: (choice) => this.client.call('chooseAudioOutput', choice),
            report: (text) => this.report('warning', text),
          });

    this.client.on(
      'audioChanged',
      (status) => {
        this.eventsSeen.add('audioChanged');
        this.audioEvents += 1;
        this.audio = status;
        this.audioPanel?.statusChanged(status);
      },
      (e) => this.report('error', e.message),
    );
  }

  async start(): Promise<void> {
    this.host = await this.client.call('hello');
    // What is open now; audioChanged keeps it current from here.
    this.audio = (await this.client.call('audioDevices')).status;
    this.feed.setDelivery(this.host.frameDelivery);
    this.panel.hidden = !this.host.showDiagnostics;
    await this.project.start();

    requestAnimationFrame((t) => this.tick(t));
    window.addEventListener('keydown', (e) => this.key(e));
    // A focused button presses itself on Space's key up; Space is play and stop instead.
    window.addEventListener('keyup', (e) => {
      if (isSpace(e) && !takesSpace(e.target)) e.preventDefault();
    });

    // The engine may still hold what an earlier page sent (a reload in development):
    // read it back and send what makes it match this page's session. From here on it
    // follows the open project, as the timeline does. Then check it on a timer, never from
    // frames, so it goes on while the window is out of sight.
    this.engineFollows = true;
    this.projector.setSession(this.project.view);
    // The engine may still play what an earlier page asked for: put it as this page has it.
    this.transport.reset(this.project.view.timeline);
    await this.projector.reconcile('start').catch((e: unknown) => this.report('error', `Engine: ${message(e)}`));
    setInterval(
      () => void this.projector.check().catch((e: unknown) => this.report('warning', `Engine check: ${message(e)}`)),
      ENGINE_CHECK_MS,
    );

    // The bridge on its own, measured once a second for the diagnostics.
    setInterval(() => void this.ping(), 1000);
    // The app keeps the latest diagnostics and writes them to its log.
    setInterval(() => void this.client.call('reportDiagnostics', this.diagnostics()).catch(() => undefined), 30_000);
    // A command's way to the app and back, measured while the panel is open.
    setInterval(() => {
      if (!this.panel.hidden) this.queue.push('probe', { id: this.probes.next(performance.now()) });
    }, 500);

    if (this.host.selfCheck) {
      this.selfChecking = true;
      const report = await runSelfCheck({
        client: this.client,
        queue: this.queue,
        feed: this.feed,
        probes: this.probes,
        host: this.host,
        eventsSeen: this.eventsSeen,
        pushedFrames: () => this.pushedFrames,
        backgrounds: () => [document.documentElement, document.body].map((el) => getComputedStyle(el).backgroundColor),
        diagnostics: () => this.diagnostics(),
        audioEvents: () => this.audioEvents,
        setDelivery: (d) => this.setDelivery(d),
        waitFor,
        now: () => performance.now(),
        recordRoundTrip: (ms) => this.roundTrip.push(ms),
        webgl: offscreenWebgl,
        peakComputer: this.peakComputer,
        projector: this.projector,
        drawTimeline: async () => {
          const context = offscreenWebgl();
          if (context === undefined) return ['timeline check: no WebGL2 context'];
          try {
            return await checkTimelineDrawing(context.gl as WebGL2RenderingContext);
          } finally {
            context.release();
          }
        },
        // A second a phase, logged and never judged: CI runners draw in software (#20).
        benchmark: this.timeline === undefined ? undefined : () => this.runBenchmark(quickPlan, true),
        closeRequests: () => this.closeRequests,
        projectState: () => ({ title: this.project.title, unsaved: this.project.unsaved }),
        transport: this.transport,
      });
      this.selfChecking = false;
      console.info('Bridge self-check', report);
    }
  }

  /** Runs a project command from the toolbar or the keyboard, and reports what goes wrong. */
  command(which: ProjectCommand): void {
    const p = this.project;
    const run = {
      new: () => p.newProject(),
      open: () => p.open(),
      save: () => p.save(),
      saveAs: () => p.saveAs(),
      saveAsNew: () => p.saveAsNewProject(),
      undo: () => p.undo(),
      redo: () => p.redo(),
    }[which];
    run().catch((e: unknown) => this.report('error', `${which}: ${message(e)}`));
  }

  /** The window was closed with unsaved changes: ask, and quit if the person says so. */
  private async closeIfAllowed(): Promise<void> {
    try {
      if (await this.project.confirmClose()) await this.client.call('quit', { ask: false });
    } catch (e) {
      this.report('error', `Closing: ${message(e)}`);
    }
  }

  /**
   * The open project changed: on Open and New it is a new session, on an edit, undo or redo
   * the same one changed. The engine plays it and the timeline shows it, unless the
   * benchmark's session is on screen; then both get it when the benchmark ends.
   */
  private showProject(): void {
    const view = this.project.view;
    if (this.benchmarkOnScreen) return;
    // Another project starts stopped at the start; the same one keeps its place in the music.
    if (this.projector.session !== view && this.engineFollows) this.transport.reset(view.timeline);
    else this.transport.setTimeline(view.timeline);
    if (this.timeline !== undefined) {
      if (this.timeline.session === view) this.timeline.sessionChanged();
      else this.timeline.setSession(view);
    }
    if (!this.engineFollows) return;
    if (this.projector.session === view) this.projector.sessionChanged();
    else this.projector.setSession(view);
  }

  private receive(frame: Parameters<FrameFeed['receive']>[0]): void {
    this.feed.receive(frame, performance.now());
  }

  private tick(timestamp: number): void {
    requestAnimationFrame((t) => this.tick(t));
    this.drawRate.tick(timestamp);

    // This frame's commands go before the pull, so the frame pulled now already includes them.
    this.queue.flush();
    const frame = this.feed.beginDraw();
    // A command counts as shown when a frame that includes it is drawn, pushed or pulled alike.
    if (frame !== undefined) this.probes.seen(frame.lastProbe, performance.now());
    this.drawTransport(frame);

    const benchmark = this.benchmark;
    if (benchmark !== undefined && !benchmark.run.frame(timestamp)) {
      this.benchmark = undefined;
      benchmark.done(this.benchmarkReport(benchmark.run));
    }
    this.timeline?.setStatus(this.status());
    this.surface.draw();

    if (!this.panel.hidden && timestamp >= this.nextPanelUpdate) {
      this.nextPanelUpdate = timestamp + 250;
      this.panel.textContent = [
        formatDiagnostics(this.host, this.diagnostics(), this.audio, this.feed.latest?.lateCallbacks),
        this.timelineLine(),
        this.engineLine(),
        this.lastBenchmark ?? 'B runs the timeline benchmark: 1,000 clips, about 25 seconds; leave the window alone',
      ].join('\n');
    }
  }

  /**
   * The playhead for this drawn frame, from the latest engine frame's position and time,
   * moved on by the clock (webview-ui finding 6), and the transport bar to match.
   */
  private drawTransport(frame: Parameters<FrameFeed['receive']>[0] | undefined): void {
    const state = frame?.transport ?? idleTransport;
    const hostNow = this.feed.hostTimeNowMs(performance.now()) ?? frame?.hostTimeMs ?? 0;
    const seconds = this.clock.position(state, frame?.hostTimeMs ?? 0, hostNow);
    this.transport.observe(seconds);
    const view = this.project.view;
    const loop = this.transport.loopRange;
    if (this.timeline !== undefined && !this.benchmarkOnScreen) {
      this.timeline.setPlayhead(this.transport.ticks(seconds));
      this.timeline.setLoop(loop === undefined ? undefined : { ...loop, on: this.transport.isLooping });
    }
    const bar = this.bar;
    if (bar === undefined) return;
    const text = formatPosition(seconds, view.timeline) + (state.waiting ? ' · waiting for the audio output' : '');
    if (text !== this.shownPosition) {
      this.shownPosition = text;
      bar.position.textContent = text;
    }
    setPressed(bar.play, this.transport.playing);
    setPressed(bar.loop, this.transport.isLooping);
    setPressed(bar.metronome, this.transport.metronome);
    const focused = typeof document === 'undefined' ? undefined : document.activeElement;
    if (focused !== bar.tempo) setValue(bar.tempo, String(view.timeline.tempo));
    if (focused !== bar.numerator) setValue(bar.numerator, String(view.timeline.timeSignature.numerator));
    if (focused !== bar.denominator) setValue(bar.denominator, String(view.timeline.timeSignature.denominator));
  }

  /** Runs a transport command from the bar or the keyboard. Personal: never an edit. */
  transportCommand(which: TransportCommand): void {
    if (which === 'play') this.transport.toggle();
    else if (which === 'loop') this.transport.toggleLoop();
    else this.transport.toggleMetronome();
  }

  /** Sets the project's tempo: an edit to the session, shared and undoable (DAW-5). */
  setTempo(tempo: number): void {
    if (!isTempo(tempo) || tempo === this.project.view.timeline.tempo) return;
    this.project.edit({ type: 'tempo.set', tempo }).catch((e: unknown) => this.report('error', `Tempo: ${message(e)}`));
  }

  /** Sets the project's time signature: an edit to the session (DAW-5). */
  setTimeSignature(numerator: number, denominator: number): void {
    const timeSignature = { numerator, denominator };
    const now = this.project.view.timeline.timeSignature;
    if (!isTimeSignature(timeSignature) || (now.numerator === numerator && now.denominator === denominator)) return;
    this.project
      .edit({ type: 'timeSignature.set', timeSignature })
      .catch((e: unknown) => this.report('error', `Time signature: ${message(e)}`));
  }

  private attachTransportBar(bar: TransportBar): void {
    bar.play.addEventListener('click', () => this.transportCommand('play'));
    bar.loop.addEventListener('click', () => this.transportCommand('loop'));
    bar.metronome.addEventListener('click', () => this.transportCommand('metronome'));
    bar.tempo.addEventListener('change', () => this.setTempo(Number(bar.tempo.value)));
    const signature = (): void => this.setTimeSignature(Number(bar.numerator.value), Number(bar.denominator.value));
    bar.numerator.addEventListener('change', signature);
    bar.denominator.addEventListener('change', signature);
  }

  private status(): string {
    if (this.benchmark !== undefined) return `Benchmark: ${this.benchmark.run.phaseName}`;
    if (this.benchmarkOnScreen) return 'Benchmark session · Esc goes back';
    return this.host === undefined ? 'Connecting…' : `${this.host.webView} · frames ${this.feed.frameDelivery}`;
  }

  private timelineLine(): string {
    const t = this.timeline;
    if (t === undefined) return 'Timeline: not drawn, no WebGL2';
    const s = t.stats();
    return (
      `Timeline: ${s.clips} clips on ${s.tracks} tracks, ${s.missing} missing here, ${s.loading} waiting for peaks; ` +
      `page work ${s.drawMs.toFixed(1)} ms a frame; peaks ${(s.peakBytes / 1024).toFixed(0)} kB, ` +
      `built ${this.peakComputer.offThread ? 'in a worker' : 'on the main thread'}` +
      `; drawn by ${t.gpu ?? 'nothing'}`
    );
  }

  private engineLine(): string {
    const s = this.projector.status();
    const engine = s.engine;
    const rebuild =
      engine === undefined || engine.rebuild.samples === 0
        ? 'no rebuilds yet'
        : `graph rebuild median ${engine.rebuild.medianMs.toFixed(1)} ms, max ${engine.rebuild.maxMs.toFixed(1)} ms`;
    return (
      `Engine: ${s.tracks} tracks, ${s.clips} clips, ${s.missing.length} missing here; ` +
      `${s.commands} commands in ${s.batches} batches; ${rebuild}; ` +
      `${engine?.fades ?? 0} fades on edits; checked ${s.checks} times, drifted ${s.drifts}` +
      (engine !== undefined && engine.refused > 0 ? `; refused ${engine.refused}: ${engine.lastRefusal}` : '')
    );
  }

  /**
   * Shows the benchmark's session and runs a plan on it. With `restore`, what was shown
   * before comes back when it is over; otherwise the session stays until Esc.
   */
  runBenchmark(plan: readonly PhasePlan[] = fullPlan, restore = false): Promise<BenchmarkReport> {
    const timeline = this.timeline;
    if (timeline === undefined) return Promise.reject(new Error('the timeline is not drawn'));
    if (this.benchmark !== undefined) return Promise.reject(new Error('a benchmark is already running'));
    this.benchmarkOnScreen = true;
    timeline.setSession(benchmarkSession(this.samples));
    const run = new BenchmarkRun(
      {
        setCamera: (c) => timeline.setCamera(c),
        fit: () => timeline.fit(),
        get currentCamera() {
          return timeline.currentCamera;
        },
        bounds: () => timeline.bounds(),
        relayoutNextFrame: () => timeline.relayoutNextFrame(),
        clipsOnScreen: () => timeline.clipsOnScreen(),
        lastDrawMs: () => timeline.stats().drawMs,
        loading: () => timeline.stats().loading,
      },
      plan,
    );
    return new Promise((resolve) => {
      this.benchmark = {
        run,
        done: (report) => {
          this.lastBenchmark = formatReport(report);
          void this.client
            .call('log', { level: 'info', message: `${this.lastBenchmark}\n${JSON.stringify(report)}` })
            .catch(() => undefined);
          if (restore) this.endBenchmarkSession();
          resolve(report);
        },
      };
    });
  }

  private benchmarkReport(run: BenchmarkRun): BenchmarkReport {
    const s = this.timeline?.stats();
    return {
      clips: s?.clips ?? 0,
      tracks: s?.tracks ?? 0,
      missing: s?.missing ?? 0,
      peaksOffThread: this.peakComputer.offThread,
      gpu: this.timeline?.gpu ?? 'no GPU: the timeline is not drawn',
      phases: run.phases,
      holds60: run.phases.length > 0 && run.phases.every((p) => p.holds60),
    };
  }

  private endBenchmarkSession(): void {
    if (!this.benchmarkOnScreen || this.benchmark !== undefined) return;
    this.benchmarkOnScreen = false;
    // The project may have been opened, or replaced, while the benchmark was on screen.
    this.showProject();
  }

  private async ping(): Promise<void> {
    const sentAtMs = performance.now();
    try {
      await this.client.call('ping', { sentAtMs });
      this.roundTrip.push(performance.now() - sentAtMs);
    } catch (e) {
      this.report('warning', `ping: ${message(e)}`);
    }
  }

  private async setDelivery(delivery: FrameDelivery): Promise<void> {
    const answer = await this.client.call('setFrameDelivery', { frameDelivery: delivery });
    this.feed.setDelivery(answer.frameDelivery);
  }

  private diagnostics(): Diagnostics {
    return {
      frameDelivery: this.feed.frameDelivery,
      framesPerSecond: this.drawRate.perSecond(performance.now()),
      drawnFrames: this.feed.drawnFrames,
      staleFrames: this.feed.staleFrames,
      roundTrip: this.roundTrip.summary(),
      probe: this.probes.timings.summary(),
      commandBatches: this.queue.batches,
      commands: this.queue.sent,
    };
  }

  /** Shows or hides the audio settings. */
  toggleAudio(): void {
    void this.audioPanel?.toggle();
  }

  private key(e: KeyboardEvent): void {
    // Keys without a modifier belong to a control that has focus, such as a device list
    // the person is typing into.
    const bare = !e.ctrlKey && !e.metaKey && !e.altKey && !typing(e.target);
    const commandKey = (e.ctrlKey || e.metaKey) && !e.altKey;
    const project = commandKey ? projectKey(e.key.toLowerCase(), e.shiftKey) : undefined;
    if (project !== undefined && !(typing(e.target) && (project === 'undo' || project === 'redo'))) {
      e.preventDefault();
      this.command(project);
    } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key === ',') {
      e.preventDefault();
      this.toggleAudio();
    } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'd') {
      e.preventDefault();
      this.panel.hidden = !this.panel.hidden;
      this.nextPanelUpdate = 0;
    } else if (bare && !this.panel.hidden && e.key.toLowerCase() === 'p') {
      void this.setDelivery(this.feed.frameDelivery === 'push' ? 'pull' : 'push').catch((err: unknown) =>
        this.report('warning', `setFrameDelivery: ${message(err)}`),
      );
    } else if (bare && !this.panel.hidden && e.key.toLowerCase() === 'b') {
      if (this.benchmark === undefined) {
        this.lastBenchmark = 'Timeline benchmark running: leave the window alone for about 25 seconds';
        this.runBenchmark().catch((err: unknown) => this.report('warning', `Benchmark: ${message(err)}`));
      }
    } else if (isSpace(e) && !takesSpace(e.target)) {
      // Space plays and stops wherever the focus is, as in other DAWs, except in a field
      // where it types a space. It never presses the focused button.
      e.preventDefault();
      if (!e.repeat) this.transportCommand('play');
    } else if (bare && e.key.toLowerCase() === 'l') {
      this.transportCommand('loop');
    } else if (bare && e.key === 'Escape' && this.benchmark === undefined) {
      this.endBenchmarkSession();
    }
  }

  /** To the app's log, where a person or CI can read it. */
  report(level: 'info' | 'warning' | 'error', text: string): void {
    console.warn(text);
    void this.client.call('log', { level, message: text }).catch(() => undefined);
  }
}

/** Ctrl or Cmd with N, O, S, Shift+S, Z and Shift+Z (or Y). */
function projectKey(key: string, shift: boolean): ProjectCommand | undefined {
  if (key === 'n' && !shift) return 'new';
  if (key === 'o' && !shift) return 'open';
  if (key === 's') return shift ? 'saveAs' : 'save';
  if (key === 'z') return shift ? 'redo' : 'undo';
  if (key === 'y' && !shift) return 'redo';
  return undefined;
}

/** Whether a key goes to a control that takes text or choices: a field, a list, or editable text. */
function isSpace(e: KeyboardEvent): boolean {
  return e.key === ' ' && !e.ctrlKey && !e.metaKey && !e.altKey;
}

/** Whether Space types a space where the focus is, so is not play and stop there. */
function takesSpace(target: EventTarget | null): boolean {
  if (typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement)) return false;
  return typesSpace(target);
}

/** Text fields take a typed space; buttons, lists, numbers and the rest do not (#187). */
export function typesSpace(element: {
  readonly tagName: string;
  readonly isContentEditable: boolean;
  readonly type?: string;
}): boolean {
  if (element.isContentEditable || element.tagName === 'TEXTAREA') return true;
  if (element.tagName !== 'INPUT') return false;
  return ['text', 'search', 'email', 'url', 'password', 'tel', ''].includes((element.type ?? 'text').toLowerCase());
}

function typing(target: EventTarget | null): boolean {
  if (typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ['INPUT', 'SELECT', 'TEXTAREA'].includes(target.tagName);
}

function setPressed(button: HTMLButtonElement, on: boolean): void {
  const value = String(on);
  if (button.getAttribute('aria-pressed') !== value) button.setAttribute('aria-pressed', value);
}

function setValue(input: { value: string }, value: string): void {
  if (input.value !== value) input.value = value;
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function waitFor(ready: () => boolean, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = performance.now();
    const poll = (): void => {
      if (ready()) resolve();
      else if (performance.now() - start > timeoutMs) reject(new Error(`still waiting after ${timeoutMs} ms`));
      else setTimeout(poll, 5);
    };
    poll();
  });
}

/** A WebGL2 context on a canvas of its own, for the self-check's shader step. */
function offscreenWebgl(): { gl: ShaderGl; renderer: string; release: () => void } | undefined {
  const gl = document.createElement('canvas').getContext('webgl2');
  if (gl === null) return undefined;
  // WebKit masks the GPU's name (webview-ui finding 4); WebView2 reports it.
  const info = gl.getExtension('WEBGL_debug_renderer_info');
  const renderer = String(gl.getParameter(info === null ? gl.RENDERER : info.UNMASKED_RENDERER_WEBGL));
  return { gl, renderer, release: () => gl.getExtension('WEBGL_lose_context')?.loseContext() };
}
