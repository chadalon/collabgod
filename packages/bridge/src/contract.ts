// SPDX-License-Identifier: GPL-3.0-or-later
//
// Every message that crosses the web view bridge between the interface (TypeScript, in
// the web view) and the app (C++). This file is the only definition: the interface's
// types and checks come from it, and `npm run build` generates the C++ side from it
// (src/cpp.ts), so the C++ compiler checks the app against it too. See README.md.
//
// Three kinds of message:
//   functions  the page calls the app and gets an answer
//   events     the app sends to the page
//   commands   the page sends to the engine. They only travel in one batch per display
//              frame (CommandQueue), through the reserved function `commands`.
//
// Every message has an example. The contract tests on both sides check every example,
// so a new message is covered as soon as it is added here.
//
// Change the contract version when a message changes shape. Both sides are built from
// this file in one build, so a mismatch means a stale page, which the page reports.

import { type Infer, type ObjectSchema, t } from './schema';

export const contractVersion = 3;

/**
 * Behind the page, in the web view and the window, so nothing flashes white before the
 * page draws or while the window resizes (webview-ui finding 11). The design system
 * (#33) owns the palette; this is the one colour the app needs before the page runs.
 */
export const backgroundColour = '#0b0d12';

// ---------------------------------------------------------------------------- types

export const WebView = t.enum(
  'WebView',
  ['WebView2', 'WKWebView', 'WebKitGTK'],
  'Which web view the app hosts the page in',
);

export const FrameDelivery = t.enum(
  'FrameDelivery',
  ['push', 'pull'],
  'How engine frames reach the page: pushed by the app on its display refresh, or pulled by the page as it starts drawing a frame (ADR-0016)',
);

export const LogLevel = t.enum('LogLevel', ['info', 'warning', 'error']);

export const HostInfo = t.object(
  'HostInfo',
  {
    contractVersion: t.integer('The contract version the app was built with'),
    appVersion: t.string(),
    platform: t.string('The operating system and its version'),
    webView: WebView,
    juceVersion: t.string(),
    engineVersion: t.string('Tracktion Engine, as the commit the app was built against'),
    development: t.boolean('The page is served from a folder on disk and reloads when it changes'),
    frameDelivery: FrameDelivery,
    showDiagnostics: t.boolean('Open the diagnostics panel at start'),
    selfCheck: t.boolean('Run the bridge self-check and report it with selfCheckDone'),
  },
  'What the app tells the page when it loads',
);

export const Frame = t.object(
  'Frame',
  {
    seq: t.integer('Counts frames built, push or pull, from 0 when the app starts'),
    hostTimeMs: t.number('Milliseconds since the app started, when this frame was built'),
    lastProbe: t.integer('The id of the last probe command the app carried out, or -1'),
    lateCallbacks: t.integer(
      'Audio callbacks that took longer than their block since the app started, timed by the app itself',
    ),
  },
  'A snapshot of engine state for one drawn frame. Transport fields arrive with #30',
);

export const AudioState = t.enum(
  'AudioState',
  ['open', 'fallback', 'none'],
  'Which audio output is open: the chosen one (or the default when none was chosen); another one, because the chosen one is unplugged; or none at all',
);

export const AudioChoice = t.object(
  'AudioChoice',
  {
    type: t.string(
      'A driver type as the app lists it, such as "Windows Audio", "ASIO" or "CoreAudio"; empty for the default',
    ),
    device: t.string('An output device of that type; empty for its default device'),
    sampleRate: t.number("Samples per second; 0 for the device's own"),
    bufferSize: t.integer(
      "Samples per block; 0 for the device's own (in exclusive mode, the smallest of at least 10 ms)",
    ),
    audioThreads: t.integer(
      "CPUs the engine may use for audio, the audio thread included; 0 for the app's default (one, until #113)",
    ),
  },
  'An audio output, as a person chooses it. The app remembers it, and opens it again when it is plugged back in',
);

export const AudioStatus = t.object(
  'AudioStatus',
  {
    state: AudioState,
    type: t.string('The driver type of the open device; empty if none is open'),
    device: t.string('The open device; empty if none is open'),
    sampleRate: t.number('0 if no device is open'),
    bufferSize: t.integer('Samples per block; 0 if no device is open'),
    outputLatencyMs: t.number('What the driver reports as its output latency'),
    sampleRates: t.array(t.number(), 'What the open device offers'),
    bufferSizes: t.array(t.integer(), 'What the open device offers'),
    chosen: t.doc(AudioChoice, 'What was chosen and is remembered'),
    audioThreads: t.integer('CPUs the engine uses for audio now, the audio thread included'),
    cpus: t.integer('CPUs the machine has'),
    settled: t.boolean('The engine has settled since the device last started, so playback may start'),
    lateCallbacks: t.integer('Audio callbacks that took longer than their block, timed by the app itself'),
    deviceDropouts: t.integer(
      'Dropouts the drivers reported, over every device opened; -1 if the device does not count them, as CoreAudio does not',
    ),
    message: t.string('Why the output is not as chosen, or why the last choice did not open; empty if all is well'),
  },
  'The audio output, as it is now',
);

export const AudioDeviceType = t.object('AudioDeviceType', {
  name: t.string('As JUCE names it, such as "Windows Audio (Exclusive Mode)"'),
  devices: t.array(t.string(), 'Its output devices, connected now'),
});

export const AudioDevices = t.object(
  'AudioDevices',
  {
    types: t.array(AudioDeviceType, 'Every driver type on this machine, in the order the app offers them'),
    status: AudioStatus,
  },
  'What can be chosen, and what is open',
);

export const PingParams = t.object('PingParams', { sentAtMs: t.number('The page clock when the ping was sent') });

export const PingResult = t.object('PingResult', {
  sentAtMs: t.number('Returned unchanged'),
  hostTimeMs: t.number('Milliseconds since the app started, when it answered'),
});

export const FrameDeliverySetting = t.object('FrameDeliverySetting', { frameDelivery: FrameDelivery });

export const LogParams = t.object('LogParams', { level: LogLevel, message: t.string() });

export const Timings = t.object(
  'Timings',
  {
    samples: t.integer('How many were measured'),
    medianMs: t.number(),
    p95Ms: t.number(),
    maxMs: t.number(),
  },
  'A summary of recent timings; all 0 when there are no samples',
);

export const Diagnostics = t.object(
  'Diagnostics',
  {
    frameDelivery: FrameDelivery,
    framesPerSecond: t.number('Frames the page drew per second, recently'),
    drawnFrames: t.integer('Frames drawn since delivery last changed'),
    staleFrames: t.integer('Of those, frames drawn with no engine frame newer than the previous drawn frame'),
    roundTrip: t.doc(Timings, 'A ping to the app and back: the bridge on its own'),
    probe: t.doc(Timings, 'A probe command sent to the app until a frame shows it carried out'),
    commandBatches: t.integer('Batches of commands sent'),
    commands: t.integer('Commands sent, in those batches'),
  },
  'What the page measures about the bridge. The panel shows it and the app writes it to its log',
);

export const SelfCheckReport = t.object(
  'SelfCheckReport',
  {
    passed: t.boolean(),
    checks: t.integer('How many checks ran'),
    failures: t.array(t.string(), 'What failed, one line each'),
    diagnostics: Diagnostics,
  },
  'The result of the self-check the page runs when HostInfo.selfCheck is set',
);

export const ProbeCommand = t.object(
  'ProbeCommand',
  { id: t.integer('Chosen by the page; the next frame carries it as lastProbe') },
  'Does nothing but record its id: a command to the engine and back, measured',
);

// ---------------------------------------------------------------------------- the engine projection
//
// The page projects the session onto an engine document and sends the difference as
// these commands (#29, ADR-0022). The app carries them out on Tracktion's edit and
// decides nothing. Times are seconds on the edit's timeline; ids are the model's.
// `file` is a path on this machine: it goes from the page to the app on the same
// machine and nowhere else, never into the session or over the network (AGENTS.md).

export const TrackAddCommand = t.object(
  'TrackAddCommand',
  {
    id: t.string("The model's track id. Refused if the engine already has it"),
    after: t.string('The track it goes straight after; empty for first'),
  },
  'A new, empty track',
);

export const TrackMoveCommand = t.object(
  'TrackMoveCommand',
  {
    id: t.string('The track to move'),
    after: t.string('The track it goes straight after; empty for first. Not the track itself'),
  },
  'Puts a track somewhere else in the order',
);

export const TrackRemoveCommand = t.object(
  'TrackRemoveCommand',
  { id: t.string('The track to remove, with every clip on it') },
  'Removes a track and its clips',
);

const clipFields = {
  id: t.string("The model's clip id"),
  trackId: t.string('The track it is on'),
  start: t.number('Where it starts, in seconds, 0 or more'),
  length: t.number('How long it is, in seconds, more than 0'),
  offset: t.number('Seconds into its file where it starts playing, 0 or more'),
  gainDb: t.number('Clip gain in decibels, -96 to 24'),
  fadeIn: t.number('Seconds; with fadeOut, no more than length'),
  fadeOut: t.number('Seconds'),
} as const;

export const ClipAddCommand = t.object(
  'ClipAddCommand',
  {
    ...clipFields,
    sampleHash: t.string("The sample's file hash, kept only so the readback can report it"),
    file: t.string(
      "The sample's file on this machine, absolute, in the platform's own form. A file that cannot be read gives a silent clip that the readback marks as not playable",
    ),
  },
  'A new audio clip. Its position is written whole, never through Tracktion setStart or setLength (engine-projection finding 3)',
);

export const ClipSetCommand = t.object(
  'ClipSetCommand',
  clipFields,
  'Gives a clip all these values at once. Its sample and file never change: a clip with another file is removed and added',
);

export const ClipRemoveCommand = t.object(
  'ClipRemoveCommand',
  { id: t.string('The clip to remove') },
  'Removes a clip',
);

export const EngineResetCommand = t.object(
  'EngineResetCommand',
  { reason: t.string('Why, for the log') },
  'Removes every track and clip the page made, so the page can send everything again: rebuilding the engine from the model',
);

export const EngineClipState = t.object(
  'EngineClipState',
  {
    ...clipFields,
    sampleHash: t.string(),
    file: t.string('As the operating system writes it'),
    playable: t.boolean('Its file could be read. A clip that cannot is silent, and the page lists it as missing'),
  },
  'A clip as the engine holds it',
);

export const EngineTrackState = t.object(
  'EngineTrackState',
  { id: t.string(), clips: t.array(EngineClipState, 'Sorted by id') },
  'A track as the engine holds it',
);

export const EngineStats = t.object(
  'EngineStats',
  {
    batches: t.integer('Batches of engine commands carried out since the app started'),
    commands: t.integer('Engine commands in them'),
    refused: t.integer('Commands the engine refused, each of which ended its batch'),
    lastRefusal: t.string('Why the last one was refused; empty if none was'),
    apply: t.doc(Timings, "Changing Tracktion's edit, per batch, recently"),
    rebuild: t.doc(Timings, 'Tracktion rebuilding its whole playback graph after a batch, recently'),
    fades: t.integer(
      'Fades made instead of cuts, when an edit changed a clip while it sounded: one for each clip faded out, one for each faded in (engine-projection finding 8)',
    ),
    fading: t.integer('Clips fading out or in now'),
  },
  'What the engine side of the projection has done',
);

export const EngineReadback = t.object(
  'EngineReadback',
  {
    tracks: t.array(EngineTrackState, "In the edit's order"),
    stats: EngineStats,
  },
  "What Tracktion's edit holds, read from Tracktion's own objects, in the page's terms",
);

// ---------------------------------------------------------------------------- messages

/** What a function takes or returns: an object, or nothing. */
type Shape = ObjectSchema | null;
type Value<S extends Shape> = S extends ObjectSchema ? Infer<S> : undefined;

export interface FunctionDef<P extends Shape = Shape, R extends Shape = Shape> {
  readonly doc: string;
  readonly params: P;
  readonly result: R;
  readonly example: { readonly params: Value<P>; readonly result: Value<R> };
}

export interface EventDef<P extends ObjectSchema = ObjectSchema> {
  readonly doc: string;
  readonly payload: P;
  readonly example: Infer<P>;
}

export interface CommandDef<A extends ObjectSchema = ObjectSchema> {
  readonly doc: string;
  readonly args: A;
  readonly example: Infer<A>;
}

const fn = <P extends Shape, R extends Shape>(def: FunctionDef<P, R>): FunctionDef<P, R> => def;
const event = <P extends ObjectSchema>(def: EventDef<P>): EventDef<P> => def;
const command = <A extends ObjectSchema>(def: CommandDef<A>): CommandDef<A> => def;

const exampleDiagnostics: Infer<typeof Diagnostics> = {
  frameDelivery: 'pull',
  framesPerSecond: 60,
  drawnFrames: 600,
  staleFrames: 0,
  roundTrip: { samples: 20, medianMs: 0.1, p95Ms: 0.2, maxMs: 0.4 },
  probe: { samples: 20, medianMs: 16.6, p95Ms: 17.1, maxMs: 18 },
  commandBatches: 20,
  commands: 20,
};

const exampleAudioStatus: Infer<typeof AudioStatus> = {
  state: 'open',
  type: 'Windows Audio',
  device: 'Focusrite USB (Focusrite USB Audio)',
  sampleRate: 44100,
  bufferSize: 441,
  outputLatencyMs: 10,
  sampleRates: [44100, 48000, 88200, 96000],
  bufferSizes: [441],
  chosen: {
    type: 'Windows Audio',
    device: 'Focusrite USB (Focusrite USB Audio)',
    sampleRate: 0,
    bufferSize: 0,
    audioThreads: 0,
  },
  audioThreads: 1,
  cpus: 16,
  settled: true,
  lateCallbacks: 0,
  deviceDropouts: 0,
  message: '',
};

export const functions = {
  hello: fn({
    doc: 'The page has loaded, or reloaded. Answers with what the page needs to know about the app',
    params: null,
    result: HostInfo,
    example: {
      params: undefined,
      result: {
        contractVersion,
        appVersion: '0.1.0',
        platform: 'Windows 11',
        webView: 'WebView2',
        juceVersion: 'JUCE v9.0.5',
        engineVersion: 'a5e44996f5f0',
        development: false,
        frameDelivery: 'pull',
        showDiagnostics: false,
        selfCheck: false,
      },
    },
  }),
  ping: fn({
    doc: 'Answers at once with no engine work: the bridge round trip on its own',
    params: PingParams,
    result: PingResult,
    example: { params: { sentAtMs: 1520.25 }, result: { sentAtMs: 1520.25, hostTimeMs: 70183.5 } },
  }),
  pullFrame: fn({
    doc: 'Builds a frame now. The page calls it as it starts drawing a frame when delivery is pull',
    params: null,
    result: Frame,
    example: { params: undefined, result: { seq: 4211, hostTimeMs: 70183.25, lastProbe: 17, lateCallbacks: 0 } },
  }),
  setFrameDelivery: fn({
    doc: 'Switches between pushed and pulled frames. Answers with the delivery now in use',
    params: FrameDeliverySetting,
    result: FrameDeliverySetting,
    example: { params: { frameDelivery: 'push' }, result: { frameDelivery: 'push' } },
  }),
  audioDevices: fn({
    doc: 'Lists the driver types and their output devices, scanned again now, and what is open',
    params: null,
    result: AudioDevices,
    example: {
      params: undefined,
      result: {
        types: [
          { name: 'Windows Audio', devices: ['Focusrite USB (Focusrite USB Audio)', 'Speakers (Realtek(R) Audio)'] },
          {
            name: 'Windows Audio (Exclusive Mode)',
            devices: ['Focusrite USB (Focusrite USB Audio)', 'Speakers (Realtek(R) Audio)'],
          },
          { name: 'ASIO', devices: ['Focusrite USB ASIO'] },
        ],
        status: exampleAudioStatus,
      },
    },
  }),
  chooseAudioOutput: fn({
    doc: 'Opens this output and remembers it. If it will not open, what was open stays open and the answer says why in its message',
    params: AudioChoice,
    result: AudioStatus,
    example: {
      params: {
        type: 'Windows Audio',
        device: 'Focusrite USB (Focusrite USB Audio)',
        sampleRate: 0,
        bufferSize: 0,
        audioThreads: 0,
      },
      result: exampleAudioStatus,
    },
  }),
  log: fn({
    doc: "Writes to the app's log, so the page's errors are where a person or CI can read them",
    params: LogParams,
    result: null,
    example: { params: { level: 'error', message: 'frame.seq is a string, not a whole number' }, result: undefined },
  }),
  reportDiagnostics: fn({
    doc: 'The page sends its diagnostics every few seconds; the app keeps the latest and writes it to its log',
    params: Diagnostics,
    result: null,
    example: { params: exampleDiagnostics, result: undefined },
  }),
  engineReadback: fn({
    doc: "Reads back what Tracktion's edit holds. The page compares it with what it sent, on a timer and after a refused batch, and sends whatever makes them match (engine-projection finding 2). A clip fading in after an edit reports the values it is fading to",
    params: null,
    result: EngineReadback,
    example: {
      params: undefined,
      result: {
        tracks: [
          {
            id: 't1',
            clips: [
              {
                id: 'c1',
                trackId: 't1',
                start: 1,
                length: 0.5,
                offset: 0.25,
                gainDb: -3,
                fadeIn: 0.01,
                fadeOut: 0.05,
                sampleHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
                file: 'C:\\Samples\\kick.wav',
                playable: true,
              },
            ],
          },
          { id: 't2', clips: [] },
        ],
        stats: {
          batches: 12,
          commands: 30,
          refused: 0,
          lastRefusal: '',
          apply: { samples: 12, medianMs: 0.1, p95Ms: 0.4, maxMs: 0.6 },
          rebuild: { samples: 12, medianMs: 2.5, p95Ms: 4, maxMs: 5.5 },
          fades: 3,
          fading: 0,
        },
      },
    },
  }),
  selfCheckDone: fn({
    doc: 'The self-check has finished. The app writes the report to its log and, in --bridge-check, closes its window and exits with 0 only if it passed',
    params: SelfCheckReport,
    result: null,
    example: { params: { passed: true, checks: 24, failures: [], diagnostics: exampleDiagnostics }, result: undefined },
  }),
} as const;

export const events = {
  frame: event({
    doc: 'Sent on every display refresh while delivery is push',
    payload: Frame,
    example: { seq: 4212, hostTimeMs: 70199.9, lastProbe: 17, lateCallbacks: 0 },
  }),
  audioChanged: event({
    doc: 'The audio output changed: a device was chosen, unplugged or plugged back in, or the engine settled. Not sent for the counters alone; frames carry lateCallbacks',
    payload: AudioStatus,
    example: {
      ...exampleAudioStatus,
      state: 'fallback',
      device: 'Speakers (Realtek(R) Audio)',
      settled: false,
      message:
        '"Focusrite USB (Focusrite USB Audio)" (Windows Audio) is not available; playing through "Speakers (Realtek(R) Audio)" (Windows Audio) until it is back',
    },
  }),
} as const;

export const commands = {
  probe: command({
    doc: 'Recorded at once; the next frame shows its id. Lets the page measure a command on its way to the engine',
    args: ProbeCommand,
    example: { id: 17 },
  }),
  trackAdd: command({
    doc: 'Adds an empty track after another, or first',
    args: TrackAddCommand,
    example: { id: 't1', after: '' },
  }),
  trackMove: command({
    doc: 'Moves a track to straight after another, or first',
    args: TrackMoveCommand,
    example: { id: 't1', after: 't2' },
  }),
  trackRemove: command({
    doc: 'Removes a track and its clips. A clip sounding now fades out first',
    args: TrackRemoveCommand,
    example: { id: 't1' },
  }),
  clipAdd: command({
    doc: 'Adds an audio clip. One added under the playhead while playing fades in',
    args: ClipAddCommand,
    example: {
      id: 'c1',
      trackId: 't1',
      start: 1,
      length: 0.5,
      offset: 0.25,
      gainDb: -3,
      fadeIn: 0.01,
      fadeOut: 0.05,
      sampleHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
      file: 'C:\\Samples\\kick.wav',
    },
  }),
  clipSet: command({
    doc: 'Gives a clip new values, all at once. A clip sounding now crosses over to them with a short fade',
    args: ClipSetCommand,
    example: { id: 'c1', trackId: 't2', start: 2, length: 0.25, offset: 0.5, gainDb: 0, fadeIn: 0, fadeOut: 0 },
  }),
  clipRemove: command({
    doc: 'Removes a clip. One sounding now fades out first',
    args: ClipRemoveCommand,
    example: { id: 'c1' },
  }),
  engineReset: command({
    doc: 'Removes everything the page made, so the page can send the whole projection again',
    args: EngineResetCommand,
    example: { reason: 'rebuild from the model' },
  }),
} as const;

/** The reserved function that carries a batch of commands. */
export const commandBatchFunction = 'commands';

/** The whole contract, as one value. */
export const contract = {
  version: contractVersion,
  backgroundColour,
  functions,
  events,
  commands,
} as const;

export type Contract = typeof contract;
export type FunctionName = keyof typeof functions;
export type EventName = keyof typeof events;
export type CommandName = keyof typeof commands;

export type ParamsOf<N extends FunctionName> = Value<(typeof functions)[N]['params']>;
export type ResultOf<N extends FunctionName> = Value<(typeof functions)[N]['result']>;
export type PayloadOf<E extends EventName> = Infer<(typeof events)[E]['payload']>;
export type ArgsOf<C extends CommandName> = Infer<(typeof commands)[C]['args']>;

/** One command as it travels in a batch: `{ type: "probe", args: { id: 17 } }`. */
export type Command = { [C in CommandName]: { readonly type: C; readonly args: ArgsOf<C> } }[CommandName];

/** The parameter of the `commands` function. */
export interface CommandBatch {
  readonly commands: readonly Command[];
}

/** The answer to every function call, as it crosses the bridge. The client unwraps it. */
export type Envelope<R> = { ok: true; result?: R } | { ok: false; error: string };
