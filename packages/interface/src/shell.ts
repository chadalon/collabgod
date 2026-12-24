// SPDX-License-Identifier: GPL-3.0-or-later
//
// The app shell's page: connects to the app over the bridge, keeps engine frames
// coming (pushed or pulled), draws the timeline, and shows the diagnostics panel.

import { BridgeClient, CommandBatchError, CommandQueue, type EventName, type JuceBackend } from '@collabgod/bridge';
import { ink } from '@collabgod/design';
import { AudioPanel, type AudioStatus } from './audio';
import { isTempo, isTimeSignature, type SessionView } from '@collabgod/session';
import { ClipEditor } from './clipEditor';
import { type Diagnostics, formatDiagnostics, type HostInfo, ProbeTracker } from './diagnostics';
import { attachDrop, findWebView2, webView2Paths } from './drop';
import { beatsDrag, FieldDrag, tempoDrag } from './fieldDrag';
import { EngineProjector, holdsEngineCommands } from './engine/projector';
import { type FrameDelivery, FrameFeed } from './feed';
import type { ShaderGl } from './glsl';
import { bridgeProjectApp, newId, type Placement, ProjectController, type ProjectPrompts } from './project';
import { runSelfCheck } from './selfcheck';
import { RateMeter, RollingTimings } from './stats';
import { Surface } from './surface';
import {
  AfterPageProbe,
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
import { appSource, generatedSource } from './timeline/peakCache';
import { type PeakComputer, startPeakComputer } from './timeline/peakWorker';
import { Timeline } from './timeline/timeline';
import { idleTransport, PlayheadClock, positionParts, Transport } from './transport';

export interface ShellOptions {
  /** The peak worker's bundled script; without it peaks are built on the main thread. */
  readonly peakWorkerSource?: string;
  /** Turns snapping to the grid on and off. */
  readonly snapButton?: HTMLButtonElement | null;
  /** Asks the person about unsaved changes and files that will not open; without it every answer is "cancel". */
  readonly prompts?: ProjectPrompts;
  /** The transport bar's controls; without them the transport is driven by keys and the ruler only. */
  readonly transportBar?: TransportBar;
  /** Where to show, for a few seconds, what an edit could not do (#32). */
  readonly notice?: HTMLElement | null;
  /** The open project's name, its unsaved mark, and undo and redo, in the transport bar. */
  readonly projectBar?: ProjectBar;
  /** The button that shows the audio settings, which says whether they are shown. */
  readonly audioButton?: HTMLElement | null;
}

/** The transport bar's transport controls (#30), in Signal (#33). */
export interface TransportBar {
  readonly play: HTMLButtonElement;
  readonly loop: HTMLButtonElement;
  readonly metronome: HTMLButtonElement;
  readonly tempo: HTMLInputElement;
  readonly numerator: HTMLInputElement;
  readonly denominator: HTMLSelectElement;
  readonly position: PositionReadout;
  /** The bar itself, which says by `data-state` and `data-loop` whether it plays and loops. */
  readonly root?: HTMLElement;
  /** Called when the readout grew or shrank, so the bar can fit itself again. */
  readonly changed?: () => void;
}

/** The position readout's parts, each written only when it changes. */
export interface PositionReadout {
  readonly bar: HTMLElement;
  readonly beat: HTMLElement;
  readonly sixteenth: HTMLElement;
  readonly clock: HTMLElement;
  /** Shown while play waits for the audio output to settle. */
  readonly waiting: HTMLElement;
}

/** The open project in the transport bar. */
export interface ProjectBar {
  readonly name: HTMLElement;
  /** Shown while the project has unsaved changes. */
  readonly unsaved: HTMLElement;
  /** Disabled while there is nothing to undo or redo. */
  readonly undo: HTMLButtonElement;
  readonly redo: HTMLButtonElement;
  /** Called when what it shows changed, so the bar can fit itself again. */
  readonly changed?: () => void;
}

/** The transport commands the bar and the keyboard give. */
export type TransportCommand = 'play' | 'loop' | 'metronome';

/** How long a notice stays on screen: the shipped theme's toast (#33), as the gallery shows it. */
export const NOTICE_MS = ink.motion.duration.toast;

/** How often the engine is read back and checked against the session (engine-projection finding 2). */
export const ENGINE_CHECK_MS = 5000;

/** Answers every question with no: for a page with nobody to ask, such as the tests'. */
const declineAll: ProjectPrompts = {
  unsavedChanges: () => Promise.resolve('cancel'),
  cannotOpen: () => Promise.resolve(false),
  tell: () => Promise.resolve(),
};

/** The project commands the toolbar and the keyboard give. */
export type ProjectCommand =
  'new' | 'open' | 'save' | 'saveAs' | 'saveAsNew' | 'undo' | 'redo' | 'addTrack' | 'importAudio';

export class Shell {
  private readonly client: BridgeClient;
  private readonly queue: CommandQueue;
  /** Keeps the engine a projection of the session (#29). */
  readonly projector: EngineProjector;
  /** This person's transport (#30): personal, never part of the session. */
  readonly transport: Transport;
  private readonly clock = new PlayheadClock();
  private readonly bar: TransportBar | undefined;
  /** The tempo and beats-in-a-bar fields' drags, so the bar leaves them alone while they move. */
  private readonly fieldDrags: FieldDrag[] = [];
  private readonly projectBar: ProjectBar | undefined;
  private readonly audioButton: HTMLElement | undefined;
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
  private benchmark:
    { run: BenchmarkRun; done: (report: BenchmarkReport) => void; probe: AfterPageProbe | undefined } | undefined;
  private lastBenchmark: string | undefined;
  /** Whether the benchmark's session is on screen in place of the open project's. */
  private benchmarkOnScreen = false;
  /**
   * Whether the engine follows the open project yet. Not until `start` has read back what
   * the engine holds: a batch sent before that could add tracks an earlier page left there.
   */
  private engineFollows = false;
  /** The project the transport was last put at the start for, as `projectsOpened` counts them. */
  private transportProject = -1;
  /** The open project (#161). */
  readonly project: ProjectController;
  private closeRequests = 0;
  private selfChecking = false;
  /** Selecting and editing clips on the timeline (#32). */
  readonly editor: ClipEditor;
  private readonly noticeElement: HTMLElement | undefined;
  /** The project's questions to the person; while one is open, no key runs behind it. */
  private readonly prompts: ProjectPrompts;
  private noticeTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    backend: JuceBackend,
    private readonly surface: Surface,
    private readonly panel: HTMLElement,
    audioRoot?: HTMLElement,
    options: ShellOptions = {},
  ) {
    this.client = new BridgeClient(backend);
    this.noticeElement = options.notice ?? undefined;
    this.peakComputer = startPeakComputer(options.peakWorkerSource, (text) => this.report('warning', text));
    // A clip's sample is found through the open project's sample locations, and the app reads
    // its finest peaks; the benchmark's made-up samples are built here.
    const peaks = generatedSource(
      this.samples,
      this.peakComputer,
      appSource(
        (sample) => this.project.samplePath(sample),
        async (path, framesPerPeak) => {
          const read = await this.client.call('samplePeaks', { path, framesPerPeak });
          if (read.sampleRate > 0) this.project.noteSampleLength(path, read.frames / read.sampleRate);
          return read;
        },
        this.peakComputer,
      ),
    );
    if (surface.gl === null) {
      this.timeline = undefined;
      this.report('error', 'This web view has no WebGL2, so the timeline cannot be drawn (webview-ui finding 3)');
    } else {
      this.timeline = new Timeline(surface.gl, {
        peaks,
        report: (level, text) => this.report(level, text),
        onSeek: (tick) => this.transport.seek(tick),
        onLoop: (range) => this.transport.setLoop(range),
        onLoopToggle: () => this.transport.toggleLoop(),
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
    this.prompts = options.prompts ?? declineAll;
    this.project = new ProjectController(
      bridgeProjectApp((name, ...params) => this.client.call(name, ...params)),
      this.prompts,
      { report: (level, text) => this.report(level, text) },
    );
    this.projectBar = options.projectBar;
    this.audioButton = options.audioButton ?? undefined;
    this.project.onChange = () => this.showProject();
    this.project.onNotice = (text) => this.notice(text);
    this.project.onSamplesFound = (hashes) => {
      // Drawn as missing until now: their waveforms can be read, and the engine can play them.
      for (const hash of hashes) this.timeline?.peaks.forget(hash);
      this.projector.sessionChanged();
    };

    const timeline = this.timeline;
    const project = this.project;
    this.editor = new ClipEditor({
      get view() {
        return project.view;
      },
      camera: () => timeline?.currentCamera ?? { originTick: 0, ticksPerPx: 1, scrollY: 0, trackHeight: 72 },
      snap: (tick, free) => timeline?.snapTick(tick, timeline.snap && !free) ?? Math.round(tick),
      playhead: () => timeline?.playhead ?? 0,
      fileSeconds: (clip) => project.sampleSeconds(clip.sample),
      readFileSeconds: (clip) => project.readSampleLength(clip.sample),
      newClipId: () => newId('clip'),
      newTrackId: () => newId('track'),
      submit: (change) => project.edit(change),
      showPreview: () => this.showProject(false),
      notice: (text) => this.notice(text),
      // The timeline draws every frame.
      redraw: () => undefined,
    });
    timeline?.setInput(this.editor);
    this.project.onHistory = (changes) => this.editor.followHistory(changes);
    this.listenForDrops(surface.canvas);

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
        this.transport.batchRefused(batch, e instanceof CommandBatchError ? e.failedAt : undefined);
      },
    });
    // The open project finds where its samples are on this machine (#161, #32); a clip whose
    // sample is not here is left out of the engine and listed as missing, and the timeline
    // draws it as a placeholder (#31).
    this.projector = new EngineProjector(
      {
        push: (command) => this.queue.pushCommand(command),
        request: () => this.queue.request(),
        flush: () => this.queue.flush(),
        readback: () => this.client.call('engineReadback'),
      },
      (sample) => this.project.samplePath(sample),
      (level, text) => this.report(level, text),
    );
    this.transport = new Transport({
      push: (command) => this.queue.pushCommand(command),
      request: () => this.queue.request(),
      probe: () => this.probes.next(performance.now()),
    });
    // A tempo change's new playhead and loop go in the same batch as the clips' moves, before
    // them, so a clip the engine refuses cannot leave them out (#187). The probe that says
    // which frames are at the new tempo, or after a seek, goes last.
    this.queue.addProducer(() => this.transport.produce());
    this.queue.addProducer(() => this.projector.produce());
    this.queue.addProducer(() => this.transport.produceProbe());
    this.bar = options.transportBar;
    if (this.bar !== undefined) this.attachTransportBar(this.bar);
    this.drawProjectBar();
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
    window.addEventListener('keyup', (e) => {
      if (this.modifierKey(e)) return;
      // A focused button presses itself on Space's key up; Space is play and stop instead.
      if (isSpace(e) && !takesSpace(e.target)) e.preventDefault();
    });

    // The engine may still hold what an earlier page sent (a reload in development):
    // read it back and send what makes it match this page's session. From here on it
    // follows the open project, as the timeline does. Then check it on a timer, never from
    // frames, so it goes on while the window is out of sight.
    this.engineFollows = true;
    this.projector.setSession(this.project.view);
    // The engine may still play what an earlier page asked for: put it as this page has it.
    this.resetTransport();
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
        fontLoaded: loadFont,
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
      addTrack: () => p.addTrack(),
      importAudio: () => p.importAudio(this.importPlace()),
    }[which];
    run().catch((e: unknown) => this.report('error', `${which}: ${message(e)}`));
  }

  /** Where imported audio goes: the selected clip's track, or the first, or a new one, at the playhead. */
  private importPlace(): Placement {
    const trackId = this.editor.selected?.trackId ?? this.project.view.trackOrder[0];
    return { trackId, start: Math.round(this.timeline?.playhead ?? 0) };
  }

  /** Files dropped on the timeline (#32, ADR-0024): from the page in WebView2, from the app in WKWebView. */
  private listenForDrops(canvas: HTMLCanvasElement): void {
    // A file dropped anywhere else on the page must not replace the page with the file.
    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('drop', (e) => e.preventDefault());
    this.client.on(
      'filesDropped',
      (dropped) => {
        this.eventsSeen.add('filesDropped');
        // The self-check's own, which has no place on the timeline.
        if (this.selfChecking) return;
        const box = canvas.getBoundingClientRect();
        this.editor.setDropHint(undefined);
        this.dropFiles(dropped.paths, dropped.x - box.left, dropped.y - box.top);
      },
      (e) => this.report('error', e.message),
    );
    // Without a timeline there is nowhere to drop.
    if (this.timeline === undefined) return;
    const webview = findWebView2(window);
    const hint = (at: { x: number; y: number } | undefined): void => {
      const point = at === undefined || this.timeline === undefined ? undefined : this.timeline.pointAt(at.x, at.y);
      this.editor.setDropHint(
        point?.inside === true && !this.benchmarkOnScreen ? { x: point.x, y: point.y } : undefined,
      );
    };
    attachDrop(
      canvas,
      { hover: hint, dropped: (paths, x, y) => this.dropFiles(paths, x, y), notice: (text) => this.notice(text) },
      webview === undefined ? undefined : (files) => webView2Paths(this.client, webview, files),
    );
  }

  /** Adds dropped files as clips where they were dropped, at `x`, `y` in the canvas. */
  private dropFiles(paths: readonly string[], x: number, y: number): void {
    if (this.benchmarkOnScreen) {
      this.notice('Press Esc to go back to the project, then drop the files on a track.');
      return;
    }
    const point = this.timeline?.pointAt(x, y);
    // In the arrangement but on no track: below the last one, where a new track goes.
    if (point === undefined || !point.inside) {
      this.notice('Drop audio on a track, or below the last one for a new track.');
      return;
    }
    const start = this.timeline?.snapTick(point.tick) ?? Math.round(point.tick);
    this.project
      .importFiles(paths, { trackId: point.trackId, start })
      .catch((e: unknown) => this.report('error', `Adding dropped files: ${message(e)}`));
  }

  /** Tells the person something briefly, such as an edit that had no effect. */
  notice(text: string): void {
    this.report('info', `Notice: ${text}`);
    const element = this.noticeElement;
    if (element === undefined) return;
    element.textContent = text;
    element.hidden = false;
    if (this.noticeTimer !== undefined) clearTimeout(this.noticeTimer);
    this.noticeTimer = setTimeout(() => {
      element.hidden = true;
    }, NOTICE_MS);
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
  private showProject(projectChanged = true): void {
    // A drag under way is shown, and heard, on the project as it is now.
    if (projectChanged) this.editor.projectChanged();
    this.drawProjectBar();
    const view = this.editor.preview ?? this.project.view;
    if (this.benchmarkOnScreen) return;
    // Another project, opened or new, starts stopped at the start; the same one keeps its
    // place in the music through an edit, a drag's preview, undo, a save and a save as a new
    // project (#187).
    if (this.engineFollows && this.project.projectsOpened !== this.transportProject) this.resetTransport();
    else this.transport.setTimeline(view.timeline);
    if (this.timeline !== undefined) {
      if (this.timeline.session === view) this.timeline.sessionChanged();
      else this.timeline.setSession(view);
    }
    if (!this.engineFollows) return;
    if (this.projector.session === view) this.projector.sessionChanged();
    else this.projector.setSession(view, this.projector.session?.projectId === view.projectId);
  }

  /** Stopped at the start with no loop, for the project open now. */
  private resetTransport(): void {
    this.transportProject = this.project.projectsOpened;
    this.transport.reset(this.project.view.timeline);
  }

  private receive(frame: Parameters<FrameFeed['receive']>[0]): void {
    this.feed.receive(frame, performance.now());
  }

  private tick(timestamp: number): void {
    this.benchmark?.probe?.frameStarted(timestamp);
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
        this.lastBenchmark ?? 'B runs the timeline benchmark: 1,000 clips, about 30 seconds; leave the window alone',
      ].join('\n');
    }
    // Last: the time from here to the probe's message is the browser's, after the page's.
    this.benchmark?.probe?.frameEnded();
  }

  /**
   * The playhead for this drawn frame, from the latest engine frame's position and time,
   * moved on by the clock (webview-ui finding 6), and the transport bar to match.
   */
  private drawTransport(frame: Parameters<FrameFeed['receive']>[0] | undefined): void {
    const state = frame?.transport ?? idleTransport;
    const hostNow = this.feed.hostTimeNowMs(performance.now()) ?? frame?.hostTimeMs ?? 0;
    // The first frame at a new tempo: the clock's seconds change with it, the music does not.
    const retimed = frame === undefined ? undefined : this.transport.frameSeen(frame.lastProbe);
    if (retimed !== undefined) this.clock.retime(retimed);
    const clockSeconds = this.clock.position(state, frame?.hostTimeMs ?? 0, hostNow);
    // Until a frame made after a seek comes, the playhead stays where the seek put it (#187).
    const playhead = this.transport.shownPlayhead(clockSeconds, frame?.lastProbe ?? -1);
    const seconds = this.transport.frameSeconds(playhead);
    const view = this.project.view;
    const loop = this.transport.loopRange;
    if (this.timeline !== undefined && !this.benchmarkOnScreen) {
      this.timeline.setPlayhead(playhead);
      this.timeline.setLoop(loop === undefined ? undefined : { ...loop, on: this.transport.isLooping });
    }
    const bar = this.bar;
    if (bar === undefined) return;
    const parts = positionParts(seconds, { ...view.timeline, tempo: this.transport.framesTempo });
    const readout = bar.position;
    setText(readout.bar, parts.bar);
    setText(readout.beat, parts.beat);
    setText(readout.sixteenth, parts.sixteenth);
    setText(readout.clock, parts.clock);
    // The waiting note widens the bar: fit it again. The loop shows only on the ruler.
    if (setHidden(readout.waiting, !state.waiting)) bar.changed?.();
    if (bar.root !== undefined) {
      setAttribute(bar.root, 'data-state', this.transport.playing ? 'playing' : 'stopped');
      setAttribute(bar.root, 'data-loop', this.transport.isLooping ? 'on' : 'off');
    }
    setPressed(bar.play, this.transport.playing);
    setPressed(bar.loop, this.transport.isLooping);
    setPressed(bar.metronome, this.transport.metronome);
    const focused = typeof document === 'undefined' ? undefined : document.activeElement;
    // A field being typed in or dragged shows what the person is doing, not the session.
    const [tempoDrag, beatsDrag] = this.fieldDrags;
    // Two decimals, as the field takes them: 120.00.
    if (focused !== bar.tempo && tempoDrag?.dragging !== true) setValue(bar.tempo, view.timeline.tempo.toFixed(2));
    if (focused !== bar.numerator && beatsDrag?.dragging !== true)
      setValue(bar.numerator, String(view.timeline.timeSignature.numerator));
    if (focused !== bar.denominator) setValue(bar.denominator, String(view.timeline.timeSignature.denominator));
  }

  /**
   * The open project in the bar: its name, whether it has unsaved changes, and whether there
   * is anything to undo or redo. Undo and redo follow the history the project would be saved
   * with, which is this person's own; with no member yet, as before the first project opens,
   * there is none.
   */
  private drawProjectBar(): void {
    const bar = this.projectBar;
    if (bar === undefined) return;
    const { name, unsaved } = this.project.state;
    const history = this.project.history;
    const before = `${bar.name.textContent}|${String(bar.unsaved.hidden)}`;
    setText(bar.name, name);
    setHidden(bar.unsaved, !unsaved);
    setDisabled(bar.undo, history.undo.length === 0);
    setDisabled(bar.redo, history.redo.length === 0);
    if (`${name}|${String(!unsaved)}` !== before) bar.changed?.();
  }

  /** Runs a transport command from the bar or the keyboard. Personal: never an edit. */
  transportCommand(which: TransportCommand): void {
    if (which === 'play') {
      this.transport.toggle();
      // Stopped, the playhead stays where it is shown; playing, it follows frames again (#187).
      if (this.transport.playing) this.clock.release();
      else this.clock.hold();
    } else if (which === 'loop') this.transport.toggleLoop();
    else this.transport.toggleMetronome();
  }

  /**
   * Home: the playhead to the start, playing or not, and the view back to bar 1 at the zoom
   * it has. Personal, as every transport command is: never an edit.
   */
  home(): void {
    this.transport.seek(0);
    const timeline = this.timeline;
    if (timeline !== undefined) timeline.setCamera({ ...timeline.currentCamera, originTick: 0 });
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
    // Dragged up or down, each is one edit when the button comes up (#237).
    const timeline = (): SessionView['timeline'] => this.project.view.timeline;
    this.fieldDrags.push(
      new FieldDrag(
        bar.tempo,
        tempoDrag,
        () => timeline().tempo,
        (tempo) => this.setTempo(tempo),
      ),
      new FieldDrag(
        bar.numerator,
        beatsDrag,
        () => timeline().timeSignature.numerator,
        (beats) => this.setTimeSignature(beats, timeline().timeSignature.denominator),
      ),
    );
  }

  private status(): string {
    if (this.benchmark !== undefined) return `Benchmark: ${this.benchmark.run.phaseName}`;
    if (this.benchmarkOnScreen) return 'Benchmark session · Esc goes back';
    const editing = this.editor.status;
    if (editing !== undefined) return editing;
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
    // The benchmark's clips are not the project's: nothing on screen can be edited meanwhile.
    this.editor.cancel();
    timeline.setInput(undefined);
    timeline.setSession(benchmarkSession(this.samples));
    // One listener for the run (`AfterPageProbe`), on the page's own window.
    const probe = typeof window === 'undefined' ? undefined : new AfterPageProbe(window);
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
        counters: () => timeline.counters(),
        frameStamps: () => timeline.frameStamps(),
        afterPage: () => probe,
        glRoundTripMicros: (calls) => timeline.glRoundTripMicros(calls),
      },
      plan,
    );
    return new Promise((resolve) => {
      this.benchmark = {
        run,
        probe,
        done: (report) => {
          probe?.close();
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
      glRoundTripMicros: run.glRoundTripMicros,
      firstVertex: this.timeline?.firstVertex,
      canvas: {
        cssWidth: this.surface.size.width,
        cssHeight: this.surface.size.height,
        deviceWidth: this.surface.canvas.width,
        deviceHeight: this.surface.canvas.height,
        pixelRatio: this.surface.size.dpr,
      },
      phases: run.phases,
      holds60: run.phases.length > 0 && run.phases.every((p) => p.holds60),
    };
  }

  private endBenchmarkSession(): void {
    if (!this.benchmarkOnScreen || this.benchmark !== undefined) return;
    this.benchmarkOnScreen = false;
    this.timeline?.setInput(this.editor);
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
    const panel = this.audioPanel;
    if (panel === undefined) return;
    // The panel shows or hides at once; its lists are read after.
    void panel.toggle();
    this.audioButton?.setAttribute('aria-expanded', String(!panel.hidden));
  }

  /**
   * Alt (Option on a Mac) or Shift went down or up: a clip drag under way follows it at once,
   * without waiting for the pointer to move. Alt switches between copy and move; Shift between
   * the grid and free placement. True if a drag took it. The key is taken, so a lone Alt on
   * Windows does not move the focus to the window's menu.
   */
  private modifierKey(e: KeyboardEvent): boolean {
    if (e.key !== 'Alt' && e.key !== 'Shift') return false;
    if (!this.editor.modifiersChanged({ shift: e.shiftKey, alt: e.altKey })) return false;
    e.preventDefault();
    return true;
  }

  private key(e: KeyboardEvent): void {
    if (this.modifierKey(e)) return;
    const commandKey = (e.ctrlKey || e.metaKey) && !e.altKey;
    const project = commandKey ? projectKey(e.key.toLowerCase(), e.shiftKey) : undefined;
    // While the page's own question is open, such as the one about unsaved changes, a key is
    // the question's (#197). It is modal, so nothing behind it answers a key: no project
    // command, clip edit, undo or transport key, then or once it is answered. This goes by
    // whether a question is open, not only by where the key went: a click on the question's
    // text leaves the focus on the page. The shortcuts the shell owns are still taken from
    // the web view, which would otherwise act on them itself.
    if (this.prompts.open === true || inOpenDialog(e.target)) {
      if (project !== undefined || (commandKey && clipKeyOf(e) !== undefined)) e.preventDefault();
      return;
    }
    // Keys without a modifier belong to a control that has focus, such as a device list
    // the person is typing into.
    const bare = !e.ctrlKey && !e.metaKey && !e.altKey && !typing(e.target);
    const history = project === 'undo' || project === 'redo';
    if (history && this.editor.busy) {
      // An undo or redo during a drag would change what the drag is changing.
      e.preventDefault();
    } else if (project !== undefined && !(typing(e.target) && history)) {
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
        this.lastBenchmark = 'Timeline benchmark running: leave the window alone for about 30 seconds';
        this.runBenchmark().catch((err: unknown) => this.report('warning', `Benchmark: ${message(err)}`));
      }
    } else if (isSpace(e) && !takesSpace(e.target)) {
      // Space plays and stops wherever the focus is, as in other DAWs, except in a field
      // where it types a space or in an open dialog. It never presses the focused button
      // outside a dialog.
      e.preventDefault();
      if (!e.repeat) this.transportCommand('play');
    } else if (bare && e.key.toLowerCase() === 'l') {
      this.transportCommand('loop');
    } else if (bare && e.key === 'Home') {
      e.preventDefault();
      this.home();
    } else if (bare && e.key === 'Escape') {
      if (this.editor.cancel()) return;
      if (this.benchmarkOnScreen) {
        if (this.benchmark === undefined) this.endBenchmarkSession();
      } else this.editor.select(undefined);
    } else if (!this.benchmarkOnScreen && !typing(e.target)) {
      if (this.editor.busy ? isClipKey(e) : this.clipKey(e)) e.preventDefault();
    }
  }

  /**
   * The keys that edit the selected clip or add to the project (#32). True if the key was one
   * of them. During a drag they do nothing (`isClipKey`).
   */
  private clipKey(e: KeyboardEvent): boolean {
    switch (clipKeyOf(e)) {
      case 'addTrack':
        this.command('addTrack');
        return true;
      case 'importAudio':
        this.command('importAudio');
        return true;
      case 'delete':
        return this.editor.deleteSelected();
      case 'duplicate':
        return this.editor.duplicateSelected();
      case 'split':
        return this.editor.splitSelected();
      case undefined:
        return false;
    }
  }

  /** To the app's log, where a person or CI can read it. */
  report(level: 'info' | 'warning' | 'error', text: string): void {
    console.warn(text);
    void this.client.call('log', { level, message: text }).catch(() => undefined);
  }
}

type ClipKey = 'addTrack' | 'importAudio' | 'delete' | 'duplicate' | 'split';

/** Which clip key `e` is, if any: Ctrl/Cmd+T, Ctrl/Cmd+I, Delete or Backspace, Ctrl/Cmd+D, S or Ctrl/Cmd+E. */
function clipKeyOf(e: KeyboardEvent): ClipKey | undefined {
  const key = e.key.toLowerCase();
  const command = (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey;
  const bare = !e.ctrlKey && !e.metaKey && !e.altKey;
  if (command && key === 't') return 'addTrack';
  if (command && key === 'i') return 'importAudio';
  if (bare && (e.key === 'Delete' || e.key === 'Backspace')) return 'delete';
  if (command && key === 'd') return 'duplicate';
  if ((bare && !e.shiftKey && key === 's') || (command && key === 'e')) return 'split';
  return undefined;
}

const isClipKey = (e: KeyboardEvent): boolean => clipKeyOf(e) !== undefined;

/** Ctrl or Cmd with N, O, S, Shift+S, Z and Shift+Z (or Y). */
function projectKey(key: string, shift: boolean): ProjectCommand | undefined {
  if (key === 'n' && !shift) return 'new';
  if (key === 'o' && !shift) return 'open';
  if (key === 's') return shift ? 'saveAs' : 'save';
  if (key === 'z') return shift ? 'redo' : 'undo';
  if (key === 'y' && !shift) return 'redo';
  return undefined;
}

/** Space with no Ctrl, Cmd or Alt. */
function isSpace(e: KeyboardEvent): boolean {
  return e.key === ' ' && !e.ctrlKey && !e.metaKey && !e.altKey;
}

/** Whether Space does its own thing where the focus is, so is not play and stop there. */
function takesSpace(target: EventTarget | null): boolean {
  if (typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement)) return false;
  return keepsSpace(target);
}

/**
 * Whether Space keeps its own meaning on this element: text fields take a typed space,
 * and in an open dialog Space presses the focused button, as the dialog's keyboard use
 * expects (#187). Elsewhere buttons, lists, numbers and the rest leave it to play and stop.
 */
export function keepsSpace(element: {
  readonly tagName: string;
  readonly isContentEditable: boolean;
  readonly type?: string;
  closest?(selector: string): unknown;
}): boolean {
  const dialog = element.closest?.('dialog[open]');
  if (dialog !== null && dialog !== undefined) return true;
  if (element.isContentEditable || element.tagName === 'TEXTAREA') return true;
  if (element.tagName !== 'INPUT') return false;
  return ['text', 'search', 'email', 'url', 'password', 'tel', ''].includes((element.type ?? 'text').toLowerCase());
}

/** Whether a key goes to an open dialog, such as the page's own questions (`prompts.ts`). */
export function inOpenDialog(target: EventTarget | null): boolean {
  const element = target as { closest?: (selector: string) => unknown } | null;
  if (typeof element?.closest !== 'function') return false;
  const dialog = element.closest('dialog[open]');
  return dialog !== null && dialog !== undefined;
}

/** Whether a key goes to a control that takes text or choices: a field, a list, or editable text. */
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

/** Sets an element's text; true if that changed it. */
function setText(element: { textContent: string | null }, text: string): boolean {
  if (element.textContent === text) return false;
  element.textContent = text;
  return true;
}

/** Shows or hides an element; true if that changed. */
function setHidden(element: Pick<HTMLElement, 'hidden'>, hidden: boolean): boolean {
  if (element.hidden === hidden) return false;
  element.hidden = hidden;
  return true;
}

function setDisabled(button: { disabled: boolean }, disabled: boolean): void {
  if (button.disabled !== disabled) button.disabled = disabled;
}

function setAttribute(element: HTMLElement, name: string, value: string): void {
  if (element.getAttribute(name) !== value) element.setAttribute(name, value);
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

/**
 * Loads one of the bundled font families (ADR-0029) from the page's own files, and says
 * whether it is there: every face the load matched has loaded, and the document agrees it
 * can draw the family without waiting. False if no face matched: the family is missing.
 */
async function loadFont(family: string): Promise<boolean> {
  const font = `${ink.type.weight.medium} ${ink.type.size.md}px '${family}'`;
  const faces = await document.fonts.load(font);
  return faces.length > 0 && faces.every((face) => face.status === 'loaded') && document.fonts.check(font);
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
