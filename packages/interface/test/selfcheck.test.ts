// SPDX-License-Identifier: GPL-3.0-or-later
//
// The self-check against a fake app. In the real app, `CollabGod --bridge-check` runs it
// through the real web view.

import {
  backgroundColour,
  BridgeClient,
  CommandQueue,
  contractVersion,
  type EventName,
  FakeHost,
  commands,
  type FakeHandlers,
  functions,
} from '@collabgod/bridge';
import { describe, expect, it } from 'vitest';
import type { AudioStatus } from '../src/audio';
import { ProbeTracker } from '../src/diagnostics';
import { type Frame, type FrameDelivery, FrameFeed } from '../src/feed';
import { controlPrograms } from '../src/glsl';
import { noSamples } from '../src/engine/document';
import { EngineProjector, holdsEngineCommands } from '../src/engine/projector';
import { cssRgb, type Report, runSelfCheck } from '../src/selfcheck';
import type { ShaderProgramSource } from '../src/shaders';
import type { BenchmarkReport } from '../src/timeline/benchmark';
import { idleTransport, Transport } from '../src/transport';
import { InlinePeakComputer, type PeakComputer } from '../src/timeline/peakWorker';
import { FakeEngine } from './engineHelpers';
import { FakeGl, type FakeGlOptions } from './fakegl';

/** A computer that says it runs in a worker, as the page's does. */
function workerLike(inner: PeakComputer): PeakComputer {
  return { offThread: true, compute: (job) => inner.compute(job), dispose: () => inner.dispose() };
}

/** A runner's benchmark: far from 60 fps, which must not fail the check. */
const slowBenchmark: BenchmarkReport = {
  clips: 1000,
  tracks: 16,
  missing: 20,
  peaksOffThread: true,
  gpu: 'ANGLE (Microsoft Basic Render Driver)',
  glRoundTripMicros: 60,
  firstVertex: false,
  canvas: undefined,
  holds60: false,
  phases: [
    {
      name: 'still',
      frames: 20,
      fps: 20,
      intervalMedianMs: 50,
      intervalP95Ms: 60,
      intervalMaxMs: 70,
      slowFrames: 20,
      drawMedianMs: 30,
      drawP95Ms: 40,
      clipsOnScreenMin: 1000,
      clipsOnScreenMax: 1000,
      glCallsMedian: 25,
      glCallsMax: 30,
      uploadBytesMedian: 0,
      uploadBytesTotal: 0,
      relayouts: 0,
      labelClears: 0,
      fontClears: 0,
      readbacks: 0,
      parts: [],
      afterPageMeanMs: 0,
      afterPageSlowFrames: 0,
      afterPageFrames: 0,
      afterPageCutShort: 0,
      restOfCallbackMeanMs: 0,
      restOfCallbackSlowFrames: 0,
      lateStartMeanMs: 0,
      slowShares: { frames: 0, page: 0, restOfCallback: 0, afterPage: 0, cutShort: 0, neither: 0 },
      holds60: false,
    },
  ],
};

/**
 * The app's project functions, on files kept in memory: what `--bridge-check` does on a
 * temporary folder. `closeRequested` is sent when quit asks with unsaved changes.
 */
export function memoryProjects(emitClose: () => void, options: { keepNoBackup?: boolean } = {}): FakeHandlers {
  const files = new Map<string, string>();
  const table = new Map<string, string[]>();
  const data = new Map<string, string>();
  let unsaved = false;
  let ids = 0;
  let last = '';
  const id = (prefix: string): string => `${prefix}${(++ids).toString(16).padStart(32, '0')}`;
  return {
    chooseProjectFile: (p) => {
      if (p.purpose === 'save') last = `/check/${p.name}`;
      return { chosen: last !== '', path: last };
    },
    readProjectFile: (p) => {
      const text = files.get(p.path);
      if (text === undefined) throw new Error(`There is no file at ${p.path}`);
      return { text, backupPath: files.has(`${p.path}.backup`) ? `${p.path}.backup` : '' };
    },
    writeProjectFile: (p) => {
      const old = files.get(p.path);
      if (old !== undefined && options.keepNoBackup !== true) files.set(`${p.path}.backup`, old);
      files.set(p.path, p.text);
      return { backupPath: old === undefined ? '' : `${p.path}.backup`, originalPath: '' };
    },
    readAppData: (p) => ({ exists: data.has(p.name), text: data.get(p.name) ?? '' }),
    writeAppData: (p) => void data.set(p.name, p.text),
    statFiles: (p) => ({
      files: p.paths.map((path) => {
        const text = files.get(path);
        return { exists: text !== undefined, size: text?.length ?? 0, modifiedMs: text === undefined ? 0 : 1 };
      }),
    }),
    newProjectId: () => ({ projectId: id('p-') }),
    findMembership: (p) => ({
      memberId: [...(table.get(p.projectId) ?? [])].reverse().find((m) => p.memberIds.includes(m)) ?? '',
    }),
    newMember: (p) => {
      const memberId = id('m-');
      table.set(p.projectId, [...(table.get(p.projectId) ?? []), memberId]);
      return Promise.resolve({ memberId, verifier: memberId.slice(2).padStart(64, '0'), name: 'Check' });
    },
    shareMembership: (p) => void table.set(p.to, [...(table.get(p.to) ?? []), ...(table.get(p.from) ?? [])]),
    setProjectState: (p) => void (unsaved = p.unsaved),
    quit: (p) => {
      if (p.ask && unsaved) setTimeout(emitClose, 1);
    },
  };
}

/** A fake app that pushes a frame every few milliseconds while delivery is push, and carries out probes. */
/** The tone `--bridge-check` writes, and its import dialog picks. */
const hash = (n: number): string => n.toString(16).padStart(64, '0');

const CHECK_TONE = '/tmp/collabgod-check/samples/check tone.wav';

/** The app's sample functions in the bridge check: one 2 s tone, and droppedFiles sending filesDropped. */
function checkSamples(host: () => FakeHost): FakeHandlers {
  const frames = 88_200;
  const peaks = Math.ceil(frames / 256);
  const level0 = btoa(String.fromCharCode(...Array.from({ length: peaks }, () => [64, 191]).flat()));
  return {
    chooseAudioFiles: () => ({ paths: [CHECK_TONE] }),
    analyseSample: (p) => {
      if (p.path !== CHECK_TONE) throw new Error(`${p.path} is not there any more`);
      return {
        path: CHECK_TONE,
        name: 'check tone.wav',
        fileHash: hash(0xc4ec),
        audioHash: hash(0xa0d1),
        size: 176_444,
        modifiedMs: 1_790_000_000_000,
        format: 'WAV file',
        sampleRate: 44_100,
        channels: 1,
        frames,
      };
    },
    sampleLength: (p) => {
      if (p.path !== CHECK_TONE) throw new Error(`${p.path} is not there any more`);
      return { sampleRate: 44_100, frames };
    },
    samplePeaks: (p) => ({ sampleRate: 44_100, frames, framesPerPeak: p.framesPerPeak, peaks: level0 }),
    droppedFiles: (p) => {
      const paths = p.files.filter((f) => f.startsWith('/'));
      setTimeout(() => host().emit('filesDropped', { paths, x: 0, y: 0 }), 1);
      return { paths };
    },
  };
}

function setup(
  options: {
    background?: string;
    /** Bundled font families that do not load. */
    missingFonts?: readonly string[];
    dropCommands?: boolean;
    skipEvents?: boolean;
    /** The page's WebGL2; none at all when null. */
    gl?: FakeGlOptions | null;
    shaderPrograms?: readonly ShaderProgramSource[];
    /** The app has one simulated output instead of two. */
    oneAudioDevice?: boolean;
    /** The app never sends audioChanged. */
    silentAudio?: boolean;
    /** What builds peaks; a worker by default. */
    peakComputer?: PeakComputer;
    /** What the timeline draw check finds wrong. */
    drawFailures?: string[];
    /** No timeline to run the benchmark on. */
    noTimeline?: boolean;
    /** The engine loses its first engine command, without an error. */
    loseEngineCommand?: boolean;
    /** Saving over a project keeps no backup. */
    keepNoBackup?: boolean;
    /** quit never sends closeRequested. */
    neverAsks?: boolean;
  } = {},
) {
  let seq = 0;
  let lastProbe = -1;
  let delivery: FrameDelivery = 'pull';
  const reports: Report[] = [];
  const logs: string[] = [];
  const fakeGl = options.gl === null ? undefined : new FakeGl(options.gl ?? { webkit: true });
  let released = 0;
  let benchmarks = 0;
  // The transport: moves on 16.7 ms a frame while playing, and wraps in the loop.
  let transport = { ...idleTransport };
  const makeFrame = (): Frame => {
    if (transport.playing) {
      let position = transport.position + 0.0167;
      if (transport.looping && transport.position < transport.loopEnd && position >= transport.loopEnd)
        position = transport.loopStart + (position - transport.loopEnd);
      transport = { ...transport, position };
    }
    return { seq: seq++, hostTimeMs: seq * 16.7, lastProbe, lateCallbacks: 0, transport: { ...transport } };
  };

  // Audio: the contract's example status, on a simulated type with one or two devices.
  const outputs = options.oneAudioDevice ? ['Simulated Output 1'] : ['Simulated Output 1', 'Simulated Output 2'];
  let audio: AudioStatus = {
    ...functions.chooseAudioOutput.example.result,
    type: 'Simulated',
    device: 'Simulated Output 1',
    chosen: { type: 'Simulated', device: 'Simulated Output 1', sampleRate: 0, bufferSize: 0, audioThreads: 0 },
  };
  let audioEvents = 0;

  // The engine: the reference semantics, where no sample file exists.
  const engine = new FakeEngine();
  // Only the check tone is a file the engine can read.
  engine.readable = (file) => file === CHECK_TONE;
  engine.loseNext = options.loseEngineCommand ?? false;

  let closeRequests = 0;
  const host: FakeHost = new FakeHost({
    handlers: {
      ...memoryProjects(() => (options.neverAsks === true ? undefined : host.emit('closeRequested', {})), {
        keepNoBackup: options.keepNoBackup ?? false,
      }),
      engineReadback: () => engine.readback(),
      hello: () => ({ ...functions.hello.example.result, selfCheck: true, contractVersion }),
      ping: (p) => ({ sentAtMs: p.sentAtMs, hostTimeMs: 1 }),
      pullFrame: () => makeFrame(),
      setFrameDelivery: (p) => ((delivery = p.frameDelivery), { frameDelivery: delivery }),
      audioDevices: () => ({ types: [{ name: 'Simulated', devices: outputs }], status: audio }),
      chooseAudioOutput: (c) => {
        if (outputs.includes(c.device)) audio = { ...audio, device: c.device, chosen: c };
        if (!options.silentAudio) setTimeout(() => host.emit('audioChanged', audio), 1);
        return audio;
      },
      ...checkSamples(() => host),
      log: (p) => void logs.push(p.message),
      selfCheckDone: (r) => void reports.push(r),
    },
    commands: {
      probe: (a) => {
        if (!options.dropCommands) lastProbe = a.id;
      },
      trackAdd: (args) => engine.apply([{ type: 'trackAdd', args }]),
      trackMove: (args) => engine.apply([{ type: 'trackMove', args }]),
      trackRemove: (args) => engine.apply([{ type: 'trackRemove', args }]),
      clipAdd: (args) => engine.apply([{ type: 'clipAdd', args }]),
      clipSet: (args) => engine.apply([{ type: 'clipSet', args }]),
      clipRemove: (args) => engine.apply([{ type: 'clipRemove', args }]),
      engineReset: (args) => engine.apply([{ type: 'engineReset', args }]),
      timelineSet: (args) => engine.apply([{ type: 'timelineSet', args }]),
      transportPlay: () => void (transport = { ...transport, playing: true }),
      transportStop: () => void (transport = { ...transport, playing: false }),
      transportSeek: (args) => {
        engine.apply([{ type: 'transportSeek', args }]);
        transport = { ...transport, position: args.position };
      },
      transportLoop: (args) => {
        engine.apply([{ type: 'transportLoop', args }]);
        transport = { ...transport, looping: args.looping, loopStart: args.start, loopEnd: args.end };
      },
      metronome: (args) => void (transport = { ...transport, metronome: args.on }),
    },
  });

  const client = new BridgeClient(host);
  const queue = new CommandQueue((b) => client.sendCommands(b), {
    onError: (e, batch) => {
      if (holdsEngineCommands(batch)) projector.batchRefused(e, batch);
    },
    scheduler: {
      requestFrame: (fn) => setTimeout(fn, 1),
      cancelFrame: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    },
  });
  const projector = new EngineProjector(
    {
      push: (c) => queue.pushCommand(c),
      request: () => queue.request(),
      flush: () => queue.flush(),
      readback: () => client.call('engineReadback'),
    },
    noSamples,
  );
  queue.addProducer(() => projector.produce());
  const pageTransport = new Transport({ push: (c) => queue.pushCommand(c), request: () => queue.request() });
  queue.addProducer(() => pageTransport.produce());
  const feed = new FrameFeed(
    'pull',
    () => client.call('pullFrame'),
    () => undefined,
  );
  const eventsSeen = new Set<EventName>();
  let pushed = 0;
  client.on(
    'audioChanged',
    () => {
      eventsSeen.add('audioChanged');
      audioEvents += 1;
    },
    () => undefined,
  );
  client.on(
    'filesDropped',
    () => eventsSeen.add('filesDropped'),
    () => undefined,
  );
  client.on(
    'closeRequested',
    () => {
      eventsSeen.add('closeRequested');
      closeRequests += 1;
    },
    () => undefined,
  );
  client.on(
    'frame',
    (f) => {
      eventsSeen.add('frame');
      pushed += 1;
      feed.receive(f, 0);
    },
    () => undefined,
  );

  // The app's display refresh and the page's drawing loop, every 2 ms.
  const loop = setInterval(() => {
    if (delivery === 'push' && !options.skipEvents) host.emit('frame', makeFrame());
    feed.beginDraw();
  }, 2);

  const run = () =>
    runSelfCheck({
      client,
      queue,
      feed,
      probes: new ProbeTracker(),
      host: { ...functions.hello.example.result, selfCheck: true },
      eventsSeen,
      pushedFrames: () => pushed,
      backgrounds: () => [options.background ?? cssRgb(backgroundColour)],
      fontLoaded: (family) => Promise.resolve(!(options.missingFonts ?? []).includes(family)),
      diagnostics: () => functions.reportDiagnostics.example.params,
      audioEvents: () => audioEvents,
      setDelivery: async (d) => {
        const answer = await client.call('setFrameDelivery', { frameDelivery: d });
        feed.setDelivery(answer.frameDelivery);
      },
      waitFor: (ready, timeoutMs) =>
        new Promise((resolve, reject) => {
          const start = Date.now();
          const poll = (): void =>
            ready()
              ? resolve()
              : Date.now() - start > timeoutMs
                ? reject(new Error('timed out'))
                : void setTimeout(poll, 2);
          poll();
        }),
      now: () => performance.now(),
      recordRoundTrip: () => undefined,
      stepTimeoutMs: 300,
      webgl: () =>
        fakeGl === undefined ? undefined : { gl: fakeGl.gl, renderer: 'Fake GPU', release: () => void (released += 1) },
      ...(options.shaderPrograms === undefined ? {} : { shaderPrograms: options.shaderPrograms }),
      peakComputer: options.peakComputer ?? workerLike(new InlinePeakComputer()),
      projector,
      drawTimeline: () => Promise.resolve(options.drawFailures ?? []),
      closeRequests: () => closeRequests,
      projectState: () => ({ title: 'Untitled - CollabGod', unsaved: false }),
      transport: pageTransport,
      benchmark: options.noTimeline
        ? undefined
        : () => {
            benchmarks += 1;
            return Promise.resolve(slowBenchmark);
          },
    }).finally(() => clearInterval(loop));

  return { run, reports, host, logs, fakeGl, engine, released: () => released, benchmarks: () => benchmarks };
}

describe('runSelfCheck', () => {
  it('passes against an app that keeps the contract, and calls every function', async () => {
    const { run, reports, host } = setup();
    const report = await run();
    expect(report.failures).toEqual([]);
    expect(report.passed).toBe(true);
    expect(reports).toEqual([report]);
    const called = new Set(host.calls.map((c) => c.name));
    for (const name of Object.keys(functions)) expect(called).toContain(name);
    expect(called).toContain('commands');
  });

  it('switches the audio output and back, and sees audioChanged', async () => {
    const { run, host } = setup();
    const report = await run();
    expect(report.failures).toEqual([]);
    const chosen = host.calls
      .filter((c) => c.name === 'chooseAudioOutput')
      .map((c) => (c.params[0] as { device: string }).device);
    expect(chosen).toEqual(['Simulated Output 2', 'Simulated Output 1']);
  });

  it('fails when there is no second audio device to switch to', async () => {
    const { run } = setup({ oneAudioDevice: true });
    const report = await run();
    expect(report.failures.join('\n')).toContain('needs a second device of type Simulated');
  });

  it('fails when the app never sends audioChanged', async () => {
    const { run } = setup({ silentAudio: true });
    const report = await run();
    expect(report.failures.join('\n')).toContain('audio output: timed out');
    expect(report.failures).toContain('the page never received audioChanged');
  });

  it("projects a session onto the engine, edits it, rebuilds it, and puts the page's own back", async () => {
    const { run, host, engine } = setup();
    const report = await run();
    expect(report.failures).toEqual([]);
    const sentTypes = new Set(host.batches.flat().map((c) => c.type));
    for (const name of Object.keys(commands)) expect(sentTypes).toContain(name);
    expect(engine.document.tracks).toEqual([]);
  });

  it('fails when the engine does not hold what it was sent', async () => {
    const { run } = setup({ loseEngineCommand: true });
    const report = await run();
    expect(report.failures.join('\n')).toContain('the engine drifted');
  });

  it('fails when commands never reach the engine', async () => {
    const { run } = setup({ dropCommands: true });
    const report = await run();
    expect(report.passed).toBe(false);
    expect(report.failures.join('\n')).toContain('commands: timed out');
  });

  it('fails when no frame is ever pushed, and says the event never came', async () => {
    const { run } = setup({ skipEvents: true });
    const report = await run();
    expect(report.failures).toContain('the page never received frame');
  });

  it('loads every bundled font family, and fails if one does not load', async () => {
    const passed = await setup().run();
    expect(passed.failures).toEqual([]);
    const { run } = setup({ missingFonts: ['JetBrains Mono'] });
    const report = await run();
    expect(report.failures).toContain(
      "font JetBrains Mono: not loaded from the app's files, so the page draws a fallback",
    );
    expect(report.failures.join('\n')).not.toContain('font Manrope');
  });

  it('checks the presence colours against the golden values, and passes where they agree', async () => {
    const { run } = setup();
    const report = await run();
    expect(report.failures.filter((f) => f.startsWith('presence colours'))).toEqual([]);
    expect(report.checks).toBeGreaterThan(0);
  });

  it('fails when the page background differs from the contract', async () => {
    const { run } = setup({ background: 'rgb(255, 255, 255)' });
    const report = await run();
    expect(report.failures.join('\n')).toContain('background is rgb(255, 255, 255)');
  });

  it('builds every shader in the web view, gives the context back, and logs where', async () => {
    const second = { ...controlPrograms.valid, name: 'second' };
    const { run, logs, fakeGl, released } = setup({ shaderPrograms: [controlPrograms.valid, second] });
    const report = await run();
    expect(report.failures).toEqual([]);
    expect(fakeGl?.linked).toHaveLength(3); // the valid control, then both programs
    expect(fakeGl?.livePrograms.size).toBe(0);
    expect(released()).toBe(1);
    expect(logs).toContain('Shaders: 2 of 2 programs built in Fake GPU');
  });

  it('fails, naming the program, when a shader does not build in the web view', async () => {
    const broken = { ...controlPrograms.broken, name: 'timeline clips' };
    const { run, released } = setup({ shaderPrograms: [controlPrograms.valid, broken] });
    const report = await run();
    expect(report.passed).toBe(false);
    expect(report.failures).toEqual([
      "shaders: timeline clips: the fragment shader did not compile: ERROR: 0:4: '}' : syntax error",
    ]);
    expect(released()).toBe(1);
  });

  it('fails when the web view has no WebGL2', async () => {
    const { run } = setup({ gl: null });
    const report = await run();
    expect(report.failures).toEqual([
      'shaders: no WebGL2 context, and the interface draws with WebGL2 (webview-ui finding 3)',
    ]);
  });

  it('fails when even a broken program builds, since the check would then prove nothing', async () => {
    const { run } = setup({ gl: { compiles: () => true } });
    const report = await run();
    expect(report.failures).toEqual([
      'shaders: a program with a syntax error built, so this check would miss a broken shader',
    ]);
  });

  it('fails when a program whose shaders do not match links, since link failures would then go unseen', async () => {
    const { run } = setup({ gl: { linksEverything: true } });
    const report = await run();
    expect(report.failures).toEqual([
      'shaders: a program whose shaders do not match linked, so this check would miss a link failure',
    ]);
  });

  it('fails when a valid program does not build, and gives the context back', async () => {
    const { run, released } = setup({ gl: { lost: true } });
    const report = await run();
    expect(report.failures.join('\n')).toContain('shaders: a valid program did not build');
    expect(released()).toBe(1);
  });

  it('builds peaks in the worker and checks what comes back', async () => {
    const { run } = setup();
    const report = await run();
    expect(report.failures).toEqual([]);
  });

  it('fails when peaks are built on the main thread, since no worker started', async () => {
    const { run } = setup({ peakComputer: new InlinePeakComputer() });
    const report = await run();
    expect(report.failures).toEqual(['peak worker: no worker started, so waveform peaks are built on the main thread']);
  });

  it('saves and opens a project through the app, and fails when a save keeps no backup', async () => {
    const good = await setup().run();
    expect(good.failures).toEqual([]);
    const { run } = setup({ keepNoBackup: true });
    const report = await run();
    expect(report.failures).toEqual(['readProjectFile: saving over a project kept no backup beside it']);
  });

  it('fails when closing with unsaved changes does not ask the page', async () => {
    const { run } = setup({ neverAsks: true });
    const report = await run();
    expect(report.failures).toEqual(['closing: timed out', 'the page never received closeRequested']);
  });

  it('fails when the worker never answers', async () => {
    const silent: PeakComputer = {
      offThread: true,
      compute: () => new Promise(() => undefined),
      dispose: () => undefined,
    };
    const { run } = setup({ peakComputer: silent });
    const report = await run();
    expect(report.failures).toEqual(['samples: no peaks after 300 ms', 'peak worker: no answer after 300 ms']);
  });

  it('fails with what the timeline draw check found', async () => {
    const { run } = setup({ drawFailures: ['timeline check: no waveform in the clip'] });
    const report = await run();
    expect(report.failures).toEqual(['timeline check: no waveform in the clip']);
  });

  it('runs the benchmark and logs it, but never fails on its numbers', async () => {
    const { run, logs, benchmarks } = setup();
    const report = await run();
    expect(report.passed).toBe(true);
    expect(benchmarks()).toBe(1);
    expect(
      logs.find((l) => l.startsWith('Informational, never a gate: Timeline benchmark: did NOT hold')),
    ).toBeDefined();
  });

  it('fails when there is no timeline to benchmark', async () => {
    const { run } = setup({ noTimeline: true });
    const report = await run();
    expect(report.failures).toEqual(['timeline benchmark: there is no timeline to run it on']);
  });
});
