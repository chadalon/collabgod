// SPDX-License-Identifier: GPL-3.0-or-later
//
// The page's half of `CollabGod --bridge-check`: every function called, every event
// received and every command sent through the real web view, each answer checked
// against the contract. The app checks its half (every message arrived) when the report
// comes in. Loops over the contract, so a new message must be exercised here or the
// check fails and says which.

import {
  backgroundColour,
  type BridgeClient,
  type CommandName,
  type CommandQueue,
  commands,
  contractVersion,
  type EventName,
  events,
  type FunctionName,
  functions,
  type Infer,
  type SelfCheckReport,
} from '@collabgod/bridge';
import { checkPresenceGolden, fontFamilies, themes } from '@collabgod/design';
import { SampleLocations } from '@collabgod/project';
import { canonical, type Change, Session, type SessionView } from '@collabgod/session';
import type { Diagnostics, HostInfo, ProbeTracker } from './diagnostics';
import { firstDifference, fromReadback, project, type SampleResolver } from './engine/document';
import type { EngineProjector } from './engine/projector';
import type { FrameDelivery, FrameFeed } from './feed';
import { buildProgram, checkPrograms, controlPrograms, type ShaderGl } from './glsl';
import { bridgeProjectApp, ProjectController, type ProjectPrompts } from './project';
import { type ShaderProgramSource, shaderPrograms } from './shaders';
import { type BenchmarkReport, formatReport } from './timeline/benchmark';
import type { PeakComputer } from './timeline/peakWorker';
import type { Transport } from './transport';

export interface SelfCheckDeps {
  client: BridgeClient;
  queue: CommandQueue;
  feed: FrameFeed;
  probes: ProbeTracker;
  host: HostInfo;
  /** Events the page has received from the app, by name. */
  eventsSeen: ReadonlySet<EventName>;
  /** Frames received through the `frame` event. */
  pushedFrames: () => number;
  /** The computed background colours of the page's root and body, as CSS. */
  backgrounds: () => string[];
  /** Loads a bundled font family from the page's files; true if it loaded and can be drawn (ADR-0029). */
  fontLoaded: (family: string) => Promise<boolean>;
  diagnostics: () => Diagnostics;
  /** audioChanged events received so far. */
  audioEvents: () => number;
  /** Changes delivery on both sides. */
  setDelivery: (d: FrameDelivery) => Promise<void>;
  /** Resolves once `ready` returns true, polling every few milliseconds; rejects after `timeoutMs`. */
  waitFor: (ready: () => boolean, timeoutMs: number) => Promise<void>;
  now: () => number;
  /** Adds a ping's round trip to the diagnostics. */
  recordRoundTrip: (ms: number) => void;
  /** How long to wait for frames or a command to show; 5 s by default. */
  stepTimeoutMs?: number;
  /** A WebGL2 context to check the shaders in, and how to give it back; undefined if there is none. */
  webgl: () => { gl: ShaderGl; renderer: string; release: () => void } | undefined;
  /** The programs to check; every program the interface ships by default. */
  shaderPrograms?: readonly ShaderProgramSource[];
  /** The page's engine projector (#29), which the check borrows and gives back. */
  projector: EngineProjector;
  /** What builds waveform peaks; it must be a worker, off the page's main thread (#31). */
  peakComputer: PeakComputer;
  /** Draws a small timeline on a canvas of its own and reads it back; one line per failure. */
  drawTimeline: () => Promise<string[]>;
  /** Runs a short timeline benchmark, which is logged and never judged; undefined if there is no timeline. */
  benchmark: (() => Promise<BenchmarkReport>) | undefined;
  /** closeRequested events received so far. */
  closeRequests: () => number;
  /** The page's own project's title and saved state, to give the app back after the check. */
  projectState: () => { title: string; unsaved: boolean };
  /** The page's transport (#30), which the check borrows and gives back stopped. */
  transport: Transport;
}

export type Report = Infer<typeof SelfCheckReport>;

/** `#07080b` as a browser reports it computed: `rgb(7, 8, 11)`. */
export function cssRgb(hex: string): string {
  const n = Number.parseInt(hex.slice(1), 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} after ${ms} ms`)), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

export async function runSelfCheck(deps: SelfCheckDeps): Promise<Report> {
  const { client, queue, feed, probes } = deps;
  const failures: string[] = [];
  let checks = 0;
  const called = new Set<FunctionName>();
  const sent = new Set<CommandName>();

  const check = (ok: boolean, what: string): void => {
    checks += 1;
    if (!ok) failures.push(what);
  };

  /** Runs one step; a step that throws (a refused or mistyped answer, a time-out) is a failure. */
  const step = async (what: string, fn: () => Promise<void>): Promise<void> => {
    try {
      await fn();
    } catch (e) {
      check(false, `${what}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const call: BridgeClient['call'] = (name, ...params) => {
    called.add(name);
    return client.call(name, ...params);
  };

  const original = feed.frameDelivery;
  const timeout = deps.stepTimeoutMs ?? 5000;

  await step('hello', async () => {
    const info = await call('hello');
    check(
      info.contractVersion === contractVersion,
      `hello: the app speaks contract v${info.contractVersion}, the page v${contractVersion}`,
    );
    check(info.selfCheck, 'hello: the app did not ask for a self-check');
  });

  await step('ping', async () => {
    for (let i = 0; i < 20; i++) {
      const sentAtMs = deps.now();
      const answer = await call('ping', { sentAtMs });
      deps.recordRoundTrip(deps.now() - sentAtMs);
      check(answer.sentAtMs === sentAtMs, 'ping: the app did not return sentAtMs unchanged');
    }
  });

  await step('log', async () => {
    await call('log', { level: 'info', message: 'Bridge self-check: every function, event and command' });
  });

  await step('pullFrame', async () => {
    const a = await call('pullFrame');
    const b = await call('pullFrame');
    check(
      b.seq > a.seq && b.hostTimeMs >= a.hostTimeMs,
      `pullFrame: frames did not count up (${a.seq}, then ${b.seq})`,
    );
  });

  await step('push delivery', async () => {
    called.add('setFrameDelivery');
    await deps.setDelivery('push');
    const before = deps.pushedFrames();
    await deps.waitFor(() => deps.pushedFrames() >= before + 3, timeout);
    check(true, 'frames are pushed');
  });

  await step('commands', async () => {
    const batches = queue.batches;
    let last = -1;
    for (let i = 0; i < 3; i++) {
      last = probes.next(deps.now());
      queue.push('probe', { id: last });
      sent.add('probe');
    }
    await deps.waitFor(() => (feed.latest?.lastProbe ?? -1) >= last, timeout);
    check(
      queue.batches === batches + 1,
      `three commands queued together went in ${queue.batches - batches} batches, not 1`,
    );
  });

  await step('pull delivery', async () => {
    await deps.setDelivery('pull');
    const before = feed.received;
    await deps.waitFor(() => feed.received >= before + 3, timeout);
    check(true, 'frames are pulled');
  });

  await step('restore delivery', () => deps.setDelivery(original));

  await step('setFrameDelivery answer', async () => {
    const answer = await call('setFrameDelivery', { frameDelivery: original });
    check(
      answer.frameDelivery === original,
      `setFrameDelivery: asked for ${original}, the app uses ${answer.frameDelivery}`,
    );
  });

  await step('reportDiagnostics', () => call('reportDiagnostics', deps.diagnostics()));

  // The audio settings (#27). `--bridge-check` runs the app on simulated sound cards with
  // settings in a temporary folder, so this changes nothing a person chose. It opens another
  // device of the open type, waits for audioChanged, and puts the original choice back.
  await step('audio output', async () => {
    const devices = await call('audioDevices');
    check(devices.types.length > 0, 'audioDevices: the app lists no driver types');
    const before = devices.status;
    check(before.state !== 'none', `audioDevices: no output is open (${before.message})`);
    const other = devices.types.find((t) => t.name === before.type)?.devices.find((d) => d !== before.device);
    if (other === undefined) {
      check(
        false,
        `chooseAudioOutput: needs a second device of type ${before.type} to switch to; the app runs this on simulated ones`,
      );
      return;
    }

    const events = deps.audioEvents();
    const switched = await call('chooseAudioOutput', {
      ...before.chosen,
      type: before.type,
      device: other,
      sampleRate: 0,
      bufferSize: 0,
    });
    check(
      switched.state === 'open' && switched.device === other,
      `chooseAudioOutput: asked for ${other}, the app has ${switched.device} (${switched.message})`,
    );
    await deps.waitFor(() => deps.audioEvents() > events, timeout);

    const back = await call('chooseAudioOutput', before.chosen);
    check(
      back.device === before.device,
      `chooseAudioOutput: put back ${before.device}, the app has ${back.device} (${back.message})`,
    );
    const frame = await call('pullFrame');
    check(frame.lateCallbacks >= 0, 'pullFrame: lateCallbacks is negative');
  });

  // The engine projection (#29): a small session projected onto the engine through the
  // real bridge, edited, checked against a readback after each step, rebuilt from nothing,
  // and the page's own session put back. The samples are files that do not exist, so the
  // engine makes silent clips and says they cannot play.
  await step('engine projection', async () => {
    const { projector } = deps;
    const before = projector.lastSent;
    const resolverBefore = projector.resolver;
    const folder = deps.host.webView === 'WebView2' ? 'C:\\collabgod-self-check\\' : '/collabgod-self-check/';
    const resolve: SampleResolver = (sample) => `${folder}${sample.name}`;
    const session = engineCheckSession();
    let original: SessionView | undefined;
    const expectMatch = async (what: string): Promise<void> => {
      const result = await withTimeout(projector.check(), timeout, `${what}: no readback`);
      check(result.drift === undefined, `engine projection, ${what}: the engine drifted: ${result.drift ?? ''}`);
      called.add('engineReadback');
      const readback = fromReadback(await call('engineReadback'));
      const want = project(session, resolve).document;
      const diff = firstDifference(readback.document, want);
      check(diff === undefined, `engine projection, ${what}: ${diff ?? ''}`);
      check(
        readback.unplayable.length === session.clips.size,
        `engine projection, ${what}: ${readback.unplayable.length} clips cannot play, expected all ${session.clips.size}`,
      );
    };
    try {
      original = projector.session;
      projector.setResolver(resolve);
      projector.setSession(session);
      await expectMatch('the session sent');

      for (const change of engineCheckEdits) {
        const result = session.apply({ id: `self-check:${change.type}:${checks}`, author: 'self-check', change });
        check(result.applied, `engine projection: the self-check's own ${change.type} did not apply`);
        projector.sessionChanged();
      }
      await expectMatch('after edits');

      await withTimeout(projector.rebuild(), timeout, 'rebuild: no readback');
      await expectMatch('rebuilt from nothing');
    } finally {
      projector.setResolver(resolverBefore);
      projector.setSession(original);
      await projector.check();
      for (const type of projector.sentTypes) sent.add(type);
      check(
        before.tracks.length === projector.lastSent.tracks.length,
        "engine projection: the page's own session is not back in the engine",
      );
    }
  });

  // The transport (#30), through the real bridge on a simulated sound card: play waits for
  // the engine if it must, the playhead moves on in frames, a seek lands, the loop and the
  // metronome reach the engine, and stop stops. Given back stopped, as the page had it.
  await step('transport', async () => {
    const { transport } = deps;
    const state = () => feed.latest?.transport;
    const metronomeBefore = transport.metronome;
    // Says what it waited for and what the engine last said, if it times out.
    const until = async (what: string, ready: () => boolean, ms: number): Promise<void> => {
      try {
        await deps.waitFor(ready, ms);
      } catch (e) {
        throw new Error(
          `${what}: ${e instanceof Error ? e.message : String(e)}; the engine last said ${JSON.stringify(state())}`,
          { cause: e },
        );
      }
    };
    try {
      transport.setLoop({ start: 0, end: 4 * 3840 });
      transport.setMetronome(true);
      transport.seek(3840);
      transport.play();
      for (const name of ['transportLoop', 'metronome', 'transportSeek', 'transportPlay'] as const) sent.add(name);
      // Play waits until the engine has settled: the audio check above changed the output.
      const asked = deps.now();
      await until('waiting to play', () => state()?.playing === true, 4 * timeout);
      const tookMs = Math.round(deps.now() - asked);
      const loopEnd = transport.seconds(4 * 3840);
      const s = state();
      check(
        s?.looping === true && Math.abs(s.loopEnd - loopEnd) < 1e-6 && s.metronome,
        `transport: the frame does not show the loop to ${loopEnd} s and the metronome on: ${JSON.stringify(s)}`,
      );
      const from = s?.position ?? 0;
      // Moved either way: it may go back to the loop's start.
      await until(
        `waiting to move on from ${from} s, ${tookMs} ms after play`,
        () => Math.abs((state()?.position ?? from) - from) > 0.1,
        timeout,
      );
      check(true, 'transport: the playhead moves on while playing');

      const target = transport.seconds(3 * 3840);
      transport.seek(3 * 3840);
      await until(`waiting to land at ${target} s`, () => Math.abs((state()?.position ?? 0) - target) < 0.3, timeout);
      check(true, 'transport: a seek while playing lands');

      transport.stop();
      sent.add('transportStop');
      await until('waiting to stop', () => state()?.playing === false, timeout);
      check(true, 'transport: stop stops');
    } finally {
      transport.stop();
      transport.setLooping(false);
      transport.setMetronome(metronomeBefore);
      queue.flush();
    }
  });

  // Projects (#161): a new project joined by its first edit, saved twice (the second keeps a
  // backup), opened again by a second controller as this install's own, and saved as a new
  // project. `--bridge-check` gives the app a temporary folder for projects and for its data,
  // and dialogs that pick a file there, so nothing of the person's is touched.
  await step('projects', async () => {
    const app = bridgeProjectApp(call);
    const told: string[] = [];
    const prompts: ProjectPrompts = {
      unsavedChanges: () => Promise.resolve('discard'),
      cannotOpen: (message) => (told.push(message), Promise.resolve(false)),
      tell: (message) => (told.push(message), Promise.resolve()),
    };
    const report = (level: 'info' | 'warning' | 'error', text: string): void => {
      if (level !== 'info') told.push(text);
    };
    const first = new ProjectController(app, prompts, { report });
    await first.start();
    check(await first.edit({ type: 'tempo.set', tempo: 133 }), 'projects: the first edit of a new project failed');
    check(first.state.member !== null, 'projects: the first edit did not make this install a member');
    check(await first.save(), 'projects: a new project was not saved');
    await first.edit({ type: 'tempo.set', tempo: 134 });
    check(await first.save(), 'projects: a project was not saved over');
    const path = first.state.path ?? '';

    const read = await call('readProjectFile', { path });
    check(read.backupPath !== '', 'readProjectFile: saving over a project kept no backup beside it');
    const stats = await call('statFiles', { paths: [path] });
    check(
      stats.files.length === 1 && stats.files.every((file) => file.exists && file.size > 0),
      `statFiles: the project just saved is not there (${JSON.stringify(stats.files)})`,
    );

    const second = new ProjectController(app, prompts, { report });
    check(await second.openPath(path), 'projects: the project just saved did not open');
    check(canonical(second.view) === canonical(first.view), 'projects: the project opened is not the one saved');
    check(second.state.member === first.state.member, 'projects: the app did not find this install as its member');
    check(
      JSON.stringify(second.history) === JSON.stringify(first.history),
      'projects: the undo history did not survive saving and opening',
    );
    const before = second.view.projectId;
    check(await second.saveAsNewProject(), 'projects: saving as a new project failed');
    check(second.view.projectId !== before, 'projects: a project saved as a new one kept its id');
    const third = new ProjectController(app, prompts, { report });
    check(await third.openPath(second.state.path ?? ''), 'projects: the new project did not open');
    check(third.state.member === first.state.member, 'projects: this install is not a member of the new project');

    const table = SampleLocations.empty().encode();
    await call('writeAppData', { name: 'sampleLocations', text: table });
    const back = await call('readAppData', { name: 'sampleLocations' });
    check(back.exists && back.text === table, 'readAppData: the sample location table did not read back as written');
    for (const t of told) check(false, `projects: ${t}`);
  });

  // Audio files (#32). `--bridge-check` gives the app an import dialog that picks a tone it
  // wrote to its temporary folder. The tone is read and hashed by the app, its peaks read and
  // built in the worker, its path asked for as a drop asks for it, and imported into a project
  // as a clip that names it by hash, never by path. Then the engine is given that project,
  // and must find the tone's file and play it: the clip is not listed as unplayable.
  await step('samples', async () => {
    const picked = await call('chooseAudioFiles', { title: 'Import audio' });
    const path = picked.paths[0];
    check(picked.paths.length === 1 && path !== undefined, 'chooseAudioFiles: the check dialog picked no file');
    if (path === undefined) return;

    const info = await call('analyseSample', { path });
    check(
      /^[0-9a-f]{64}$/.test(info.fileHash) && /^[0-9a-f]{64}$/.test(info.audioHash),
      `analyseSample: no file and audio hash (${info.fileHash}, ${info.audioHash})`,
    );
    check(
      info.frames === 88_200 && info.sampleRate === 44_100 && info.channels === 1,
      `analyseSample: the tone is 2 s of mono 44.1 kHz, read as ${info.frames} frames at ${info.sampleRate} Hz`,
    );
    const length = await call('sampleLength', { path });
    check(
      length.frames === info.frames && length.sampleRate === info.sampleRate,
      `sampleLength: ${length.frames} frames at ${length.sampleRate} Hz, not the ${info.frames} at ${info.sampleRate} Hz analyseSample read`,
    );

    // On its own, so the rest is checked even when the worker fails, which its own step reports.
    await step('samples', async () => {
      const level0 = await call('samplePeaks', { path, framesPerPeak: 256 });
      const pyramid = await withTimeout(
        deps.peakComputer.compute({
          kind: 'level0',
          base64: level0.peaks,
          sampleRate: level0.sampleRate,
          frames: level0.frames,
          framesPerPeak: level0.framesPerPeak,
        }),
        timeout,
        'no peaks',
      );
      check(pyramid.frames === info.frames, `samplePeaks: peaks of ${pyramid.frames} frames, not ${info.frames}`);
    });

    const seen = deps.eventsSeen.has('filesDropped');
    const dropped = await call('droppedFiles', { files: [path, 'not a full path'] });
    check(
      dropped.paths.length === 1 && dropped.paths[0] === path,
      `droppedFiles: answered ${JSON.stringify(dropped.paths)}, not only the full path`,
    );
    if (!seen) await deps.waitFor(() => deps.eventsSeen.has('filesDropped'), timeout);

    const told: string[] = [];
    const prompts: ProjectPrompts = {
      unsavedChanges: () => Promise.resolve('discard'),
      cannotOpen: (message) => (told.push(message), Promise.resolve(false)),
      tell: (message) => (told.push(message), Promise.resolve()),
    };
    const project = new ProjectController(bridgeProjectApp(call), prompts, {
      report: (level, text) => (level === 'info' ? undefined : told.push(text)),
    });
    project.onNotice = (text) => told.push(text);
    await project.start();
    const trackId = await project.addTrack('Self-check');
    check(trackId !== undefined, 'samples: a track was not added');
    if (trackId === undefined) return;
    check((await project.importFiles([path], { trackId, start: 0 })) === 1, 'samples: the tone was not imported');
    const clip = [...project.view.clips.values()][0];
    check(
      clip?.sample.fileHash === info.fileHash && clip.sample.audioHash === info.audioHash,
      'samples: the clip does not name the tone by its hashes',
    );
    check(!canonical(project.view).includes(path), "samples: the tone's path is in the session");
    const table = await call('readAppData', { name: 'sampleLocations' });
    check(table.exists && table.text.includes(info.fileHash), 'samples: the tone is not in the sample location table');
    for (const t of told) check(false, `samples: ${t}`);

    const { projector } = deps;
    const sessionBefore = projector.session;
    const resolverBefore = projector.resolver;
    try {
      projector.setResolver((sample) => project.samplePath(sample));
      projector.setSession(project.view);
      const result = await withTimeout(projector.check(), timeout, 'samples: no readback');
      check(result.drift === undefined, `samples: the engine drifted: ${result.drift ?? ''}`);
      const readback = fromReadback(await call('engineReadback'));
      const held = readback.document.tracks.flatMap((track) => track.clips);
      check(
        held.length === 1 && held[0]?.file === path,
        `samples: the engine does not hold the tone's clip (${JSON.stringify(held)})`,
      );
      check(
        readback.unplayable.length === 0,
        `samples: the engine cannot play the tone (${readback.unplayable.join()})`,
      );
    } finally {
      projector.setResolver(resolverBefore);
      projector.setSession(sessionBefore);
      await projector.check();
    }
  });

  // Closing with unsaved changes asks the page first (#161). The app quits only when the page
  // calls quit without asking, which this does not do.
  await step('closing', async () => {
    const seen = deps.closeRequests();
    await call('setProjectState', { title: 'Bridge check - CollabGod', unsaved: true });
    await call('quit', { ask: true });
    await deps.waitFor(() => deps.closeRequests() > seen, timeout);
    await call('setProjectState', deps.projectState());
  });

  // Every shader the interface ships, compiled and linked in this web view (#20). CI runs
  // this in WKWebView and WebView2, because WebKit refused one that Chromium accepted.
  await step('shaders', async () => {
    const context = deps.webgl();
    if (context === undefined) {
      check(false, 'shaders: no WebGL2 context, and the interface draws with WebGL2 (webview-ui finding 3)');
      return;
    }
    const { gl } = context;
    try {
      const valid = buildProgram(gl, controlPrograms.valid);
      check(
        valid.ok,
        `shaders: a valid program did not build, so no shader can be checked here (${valid.ok ? '' : valid.error})`,
      );
      if (valid.ok) gl.deleteProgram(valid.program);
      const broken = buildProgram(gl, controlPrograms.broken);
      check(!broken.ok, 'shaders: a program with a syntax error built, so this check would miss a broken shader');
      if (broken.ok) gl.deleteProgram(broken.program);
      const unlinked = buildProgram(gl, controlPrograms.unlinked);
      check(
        !unlinked.ok && unlinked.error.includes('did not link'),
        `shaders: a program whose shaders do not match ${unlinked.ok ? 'linked' : `failed before linking (${unlinked.error})`}, so this check would miss a link failure`,
      );
      if (unlinked.ok) gl.deleteProgram(unlinked.program);

      const programs = deps.shaderPrograms ?? shaderPrograms;
      const failures = checkPrograms(gl, programs);
      for (const f of failures) check(false, `shaders: ${f}`);
      await call('log', {
        level: 'info',
        message: `Shaders: ${programs.length - failures.length} of ${programs.length} programs built in ${context.renderer}`,
      });
    } finally {
      context.release();
    }
  });

  // A drag on the ruler locks the pointer where the web view offers it, so it can zoom out
  // past the top of the screen (#187). Granted only after a real click, which this check
  // cannot make, so it says only whether the web view offers it at all; never a failure.
  await step('pointer lock', async () => {
    const offered =
      typeof HTMLElement !== 'undefined' && typeof HTMLElement.prototype.requestPointerLock === 'function';
    await call('log', {
      level: 'info',
      message: `Pointer lock: ${offered ? 'offered by this web view' : 'not offered by this web view; a ruler drag follows the pointer instead'}`,
    });
  });

  // Waveform peaks are built in a worker (#31). The worker is a blob URL; check it starts
  // in this web view, and that what it builds comes back.
  await step('peak worker', async () => {
    check(
      deps.peakComputer.offThread,
      'peak worker: no worker started, so waveform peaks are built on the main thread',
    );
    const pyramid = await withTimeout(
      deps.peakComputer.compute({
        kind: 'generated',
        spec: { kind: 'drums', seed: 1, seconds: 1, sampleRate: 8000, tempo: 120 },
      }),
      timeout,
      'no answer',
    );
    check(pyramid.frames === 8000, `peak worker: built ${pyramid.frames} frames of peaks, not 8000`);
  });

  // The timeline drawn in this web view and read back: a clip, its waveform, and a
  // missing sample's placeholder (#31). What is drawn, not how fast.
  await step('timeline', async () => {
    for (const f of await deps.drawTimeline()) check(false, f);
    check(true, 'the timeline draws');
  });

  // The 60 fps check, short. Logged for comparison between runs; a runner draws in
  // software, so it never fails the check (#20). The real check is on the maintainers' machines.
  await step('timeline benchmark', async () => {
    if (deps.benchmark === undefined) {
      check(false, 'timeline benchmark: there is no timeline to run it on');
      return;
    }
    const report = await withTimeout(deps.benchmark(), 60_000, 'did not finish');
    check(report.phases.length > 0, 'timeline benchmark: no phase ran');
    await call('log', { level: 'info', message: `Informational, never a gate: ${formatReport(report)}` });
  });

  // The bundled fonts (ADR-0029), served by the app beside the page: each family loads, and
  // the document can draw it. Without them the page and the timeline's labels fall back to
  // the system's fonts, and nothing else would say so.
  await step('fonts', async () => {
    for (const family of fontFamilies) {
      const loaded = await withTimeout(deps.fontLoaded(family), timeout, `font ${family}: did not load`);
      check(loaded, `font ${family}: not loaded from the app's files, so the page draws a fallback`);
    }
  });

  // A member's presence colour is derived per theme (ADR-0030) with thresholds and rounding,
  // so JavaScriptCore and V8 must agree with the golden values to the last bit.
  await step('presence colours', () => {
    const differences = checkPresenceGolden(themes);
    check(
      differences.length === 0,
      `presence colours: ${differences.length} differ from the golden values in this web view: ${differences.slice(0, 3).join('; ')}`,
    );
    return Promise.resolve();
  });

  const expected = cssRgb(backgroundColour);
  for (const colour of deps.backgrounds()) {
    check(
      colour === expected,
      `the page's background is ${colour}, not ${expected} as the web view's and the window's are`,
    );
  }

  // Everything in the contract must have been exercised. selfCheckDone is called next.
  called.add('selfCheckDone');
  for (const name of Object.keys(functions) as FunctionName[])
    check(called.has(name), `the self-check never calls ${name}`);
  for (const name of Object.keys(events) as EventName[])
    check(deps.eventsSeen.has(name), `the page never received ${name}`);
  for (const name of Object.keys(commands) as CommandName[])
    check(sent.has(name), `the self-check never sends ${name}`);

  const report: Report = { passed: failures.length === 0, checks, failures, diagnostics: deps.diagnostics() };
  await client.call('selfCheckDone', report);
  return report;
}

const hash = (n: number): string => n.toString(16).padStart(64, '0');

/** Two tracks and three clips, as the engine check sends them. */
function engineCheckSession(): Session {
  const session = Session.empty('self-check');
  const changes: Change[] = [
    { type: 'track.add', track: { id: 'drums', name: 'Drums', position: 'i' } },
    { type: 'track.add', track: { id: 'bass', name: 'Bass', position: 'r' } },
    { type: 'track.add', track: { id: 'keys', name: 'Keys', position: 'v' } },
    ...['k', 's', 'b'].map((id, i): Change => ({
      type: 'clip.add',
      clip: {
        id,
        trackId: i < 2 ? 'drums' : 'bass',
        start: i * 960,
        length: 1920,
        offset: 0,
        gain: 0,
        fadeIn: 0,
        fadeOut: 0,
        fadeInCurve: 0,
        fadeOutCurve: 0,
        sample: { fileHash: hash(i + 1), name: `${id}.wav` },
      },
    })),
  ];
  for (const [i, change] of changes.entries())
    session.apply({ id: `self-check:setup:${i}`, author: 'self-check', change });
  return session;
}

/** An edit of each kind the engine commands carry: the tempo and time signature, a track moved and one removed, a clip moved, changed and removed. */
const engineCheckEdits: readonly Change[] = [
  { type: 'tempo.set', tempo: 96 },
  { type: 'timeSignature.set', timeSignature: { numerator: 7, denominator: 8 } },
  { type: 'track.move', trackId: 'bass', position: 'a' },
  { type: 'clip.move', clipId: 'k', trackId: 'bass', start: 3840 },
  { type: 'clip.gain', clipId: 's', gain: -6 },
  { type: 'clip.remove', clipId: 'b' },
  { type: 'track.remove', trackId: 'keys' },
];
