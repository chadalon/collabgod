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

export const contractVersion = 6;

/**
 * Behind the page, in the web view and the window, so nothing flashes white before the
 * page draws or while the window resizes (webview-ui finding 11). The design system
 * (@collabgod/design, #33) owns the palette; this is the one colour the app needs before
 * the page runs: Signal Ink's `--color-bg`, which the interface's tests hold it to.
 */
export const backgroundColour = '#07080b';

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

export const TransportState = t.object(
  'TransportState',
  {
    playing: t.boolean('The engine is playing now'),
    waiting: t.boolean(
      'Play was asked for and the engine has not settled yet, after starting or after the audio output changed: it plays once it has',
    ),
    position: t.number(
      "Seconds on the edit's timeline that are being heard at the frame's hostTimeMs: the page moves the playhead on from here by the clock, never by counting frames",
    ),
    looping: t.boolean('Playback goes back to loopStart at loopEnd'),
    loopStart: t.number('Seconds'),
    loopEnd: t.number('Seconds; more than loopStart'),
    metronome: t.boolean('The click plays with what is heard'),
    resumes: t.integer(
      'Times since the app started that the transport stopped without being asked and the app played again from where it was (#30, #125)',
    ),
  },
  "This person's transport, as the engine has it. Personal: never part of the session (ADR-0005, ADR-0013)",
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
    transport: TransportState,
  },
  'A snapshot of engine state for one drawn frame',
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
      "Samples per block; 0 for the app's default: the smallest the device offers of at least 10 ms, or the device's own if that is longer",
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
      'Dropouts the drivers reported, over every device opened; -1 if the device does not count them',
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
// these commands (#29, ADR-0023). The app carries them out on Tracktion's edit and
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
  fadeInCurve: t.number(
    "The fade in's curve, -1 to 1, 0 a straight line: its level at t, from 0 to 1 through the fade, is t^(2^(-3 x curve)) (fadeGain in @collabgod/session, ADR-0027)",
  ),
  fadeOutCurve: t.number("The fade out's curve, likewise, with t from 1 where it starts to 0 at the clip's end"),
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

export const TimelineSetCommand = t.object(
  'TimelineSetCommand',
  {
    tempo: t.number('Quarter notes per minute, 20 to 999, whatever the time signature'),
    numerator: t.integer('Beats in a bar, 1 to 32'),
    denominator: t.integer('The note value of a beat: 1, 2, 4, 8, 16 or 32'),
  },
  "The project's one tempo and time signature (DAW-5), which the metronome follows. Clips are placed in seconds by the page, so this moves none of them: a tempo change sends every clip's new place in the same batch (engine-projection finding 9)",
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
    timeline: t.doc(TimelineSetCommand, "The tempo and time signature, read from Tracktion's tempo sequence"),
    stats: EngineStats,
  },
  "What Tracktion's edit holds, read from Tracktion's own objects, in the page's terms",
);

// ---------------------------------------------------------------------------- the transport
//
// This person's own transport (ADR-0005, ADR-0013): never an operation, never in the
// session. The page keeps it and sends it as commands in the frame's batch, so a seek or
// play is carried out within a display frame of being asked.

export const TransportPlayCommand = t.object(
  'TransportPlayCommand',
  {},
  'Play from where the playhead is. Held until the engine has settled (engine-toolchain finding 8): a play asked for earlier waits, and is not lost',
);

export const TransportStopCommand = t.object(
  'TransportStopCommand',
  {},
  'Stop where it is, and forget a play still waiting for the engine to settle',
);

export const TransportSeekCommand = t.object(
  'TransportSeekCommand',
  { position: t.number("Seconds on the edit's timeline, 0 or more") },
  'Move the playhead, playing or not',
);

export const TransportLoopCommand = t.object(
  'TransportLoopCommand',
  {
    looping: t.boolean('Whether playback loops'),
    start: t.number('Seconds, 0 or more'),
    end: t.number('Seconds, more than start'),
  },
  'The loop range, and whether it is on. Personal, like the playhead (ADR-0013)',
);

export const MetronomeCommand = t.object(
  'MetronomeCommand',
  { on: t.boolean('Whether the click plays') },
  'The metronome. Personal (ADR-0013). It follows the tempo and time signature, accenting the first beat of each bar',
);

export const FilePurpose = t.enum(
  'FilePurpose',
  ['open', 'save'],
  'Whether the system file dialog picks a project to open or a place to save one',
);

export const FileDialog = t.object(
  'FileDialog',
  {
    purpose: FilePurpose,
    title: t.string('The dialog\'s title, such as "Save as a new project"'),
    name: t.string('For save, the file name to suggest, without a folder; empty for open'),
  },
  'A system file dialog for a project file',
);

export const ChosenFile = t.object(
  'ChosenFile',
  {
    chosen: t.boolean('False if the person cancelled'),
    path: t.string('The file chosen, as this machine spells it; empty if none. It never goes into a project'),
  },
  'What the person picked in a file dialog',
);

export const FilePath = t.object('FilePath', { path: t.string('A file on this machine') });

export const ProjectText = t.object(
  'ProjectText',
  {
    text: t.string('The whole file, read as UTF-8'),
    backupPath: t.string('The backup of the last save beside it, if there is one; empty if not'),
  },
  'A project file as read from disk, not yet checked. The page loads it with loadProject',
);

export const ProjectSave = t.object(
  'ProjectSave',
  {
    path: t.string('Where to save'),
    text: t.string('The whole file, from saveProject'),
    keepOriginalOfVersion: t.integer(
      'When the file at path was migrated from this older format version on open, the app keeps a copy of it before saving over it; 0 when it was not',
    ),
    restoresBackup: t.boolean(
      'The project was opened from the backup because the file at path is damaged: the backup is left as it is instead of being replaced by the damaged file',
    ),
  },
  'A project to save. The app keeps what it replaces as the backup, and writes it atomically, off the message thread',
);

export const SavedProject = t.object(
  'SavedProject',
  {
    backupPath: t.string('The backup of what this save replaced; empty if nothing was replaced'),
    originalPath: t.string('The copy kept of a file migrated on open, if one was made by this save; empty if not'),
  },
  'Where the app put the files beside a project it saved',
);

export const AppDataName = t.enum(
  'AppDataName',
  ['sampleLocations'],
  "A file the page keeps in the app's data folder: sampleLocations is sample-locations.json, this install's sample location table",
);

export const AppDataRead = t.object('AppDataRead', { name: AppDataName });

export const AppDataText = t.object(
  'AppDataText',
  {
    exists: t.boolean('False if the file is not there yet, or cannot be read'),
    text: t.string('Its text; empty if it does not exist'),
  },
  "A file from the app's data folder",
);

export const AppDataWrite = t.object(
  'AppDataWrite',
  { name: AppDataName, text: t.string('Written atomically, off the message thread') },
  "A file to write in the app's data folder",
);

export const FileStatsRequest = t.object('FileStatsRequest', {
  paths: t.array(t.string(), 'Files on this machine, from the sample location table'),
});

export const FileStatus = t.object(
  'FileStatus',
  {
    exists: t.boolean('False if there is no file at the path'),
    size: t.integer('Bytes; 0 if it does not exist'),
    modifiedMs: t.number('Modification time, in milliseconds since 1970; 0 if it does not exist'),
  },
  'What the file system says is at a path now',
);

export const FileStats = t.object('FileStats', {
  files: t.array(FileStatus, 'One for each path asked about, in the same order'),
});

export const NewProjectId = t.object('NewProjectId', {
  projectId: t.string('At least 128 random bits from the system, as an opaque string'),
});

export const MembershipQuery = t.object('MembershipQuery', {
  projectId: t.string(),
  memberIds: t.array(t.string(), 'Every member id in the project, removed ones included'),
});

export const Membership = t.object(
  'Membership',
  { memberId: t.string('The member this install is in the project; empty if it is none of them') },
  "Which of a project's members this install is, from the table in its data folder",
);

export const NewMemberRequest = t.object('NewMemberRequest', { projectId: t.string() });

export const NewMember = t.object(
  'NewMember',
  {
    memberId: t.string('New for every project, so one person cannot be linked across projects (#73)'),
    verifier: t.string(
      "SHA-256 of the member's secret, 64 lowercase hex digits. The secret stays in the app's data folder",
    ),
    name: t.string("A display name from this machine's user name, until first run (#70)"),
  },
  'This install as a new member of a project. The app has kept its id and secret, written atomically, before it answers',
);

export const MembershipShare = t.object(
  'MembershipShare',
  {
    from: t.string('The project id saved as a new project'),
    to: t.string('The new project id'),
  },
  'A project saved as a new one keeps its members, so this install is the same member, with the same secret, in both',
);

export const ProjectState = t.object(
  'ProjectState',
  {
    title: t.string('What the window title shows, such as "Song - CollabGod"'),
    unsaved: t.boolean('The project has changes that are not saved'),
  },
  'What the app needs to know about the open project: the title, and whether closing must ask first',
);

export const QuitRequest = t.object('QuitRequest', {
  ask: t.boolean(
    'True to quit as the close button does, asking the page first with closeRequested if there are unsaved changes; false to quit now',
  ),
});

export const CloseRequest = t.object(
  'CloseRequest',
  {},
  'The person closed the window, or quit, with unsaved changes. The page asks them, and calls quit if it should go ahead',
);

// ---------------------------------------------------------------------------- samples
//
// Audio files a person adds to the project (#32). The app reads them: the page cannot. A path
// goes from the page to the app on this machine and back, never into the session or over the
// network; the session gets the hashes and the file's name (ADR-0008, AGENTS.md).

export const SamplePath = t.object('SamplePath', { path: t.string('An audio file on this machine') });

export const SampleInfo = t.object(
  'SampleInfo',
  {
    path: t.string('The file, as this machine spells it'),
    name: t.string('Its name without the folder, for the clip'),
    fileHash: t.string("SHA-256 of the file's bytes, 64 lowercase hex digits: the sample's identity (ADR-0008)"),
    audioHash: t.string(
      'SHA-256 of its PCM audio in the canonical layout, for PCM WAV, AIFF and AIFF-C; empty for any other format',
    ),
    size: t.integer('Bytes, as read'),
    modifiedMs: t.number('Modification time, in milliseconds since 1970, as read'),
    format: t.string('What the engine reads it as, such as "WAV file"'),
    sampleRate: t.number(),
    channels: t.integer(),
    frames: t.integer('Its length in frames'),
  },
  'An audio file, read once: its identity and what the engine will play. Refused, with the reason, if the engine cannot read it as audio or it changed while it was read',
);

export const SampleLength = t.object(
  'SampleLength',
  {
    sampleRate: t.number(),
    frames: t.integer("The audio's length in frames, as the engine reads it"),
  },
  "How long a sample's file is, from its format alone: the file is neither hashed nor decoded",
);

export const PeaksRequest = t.object('PeaksRequest', {
  path: t.string("The sample's file on this machine"),
  framesPerPeak: t.integer('Frames per peak, 1 or more'),
});

export const SamplePeaks = t.object(
  'SamplePeaks',
  {
    sampleRate: t.number(),
    frames: t.integer("The audio's length in frames"),
    framesPerPeak: t.integer(),
    peaks: t.string(
      'Base64 of two bytes per peak, the lowest then the highest sample of its frames over every channel, 0 for -1 and 255 for +1, the low rounded down and the high up: the level 0 of a peak pyramid (packages/interface/src/timeline/peaks.ts)',
    ),
  },
  "A sample's waveform at its finest, decoded off the message thread. The page's peak worker builds the levels above",
);

export const AudioFilesDialog = t.object('AudioFilesDialog', {
  title: t.string("The dialog's title"),
});

export const AudioFiles = t.object('AudioFiles', {
  paths: t.array(t.string(), 'The files picked, as this machine spells them; none if the person cancelled'),
});

export const DroppedFiles = t.object(
  'DroppedFiles',
  {
    files: t.array(
      t.string(),
      'Empty from the page. WebView2 fills in the path of each File the page posts with the call (postMessageWithAdditionalObjects, cmake/JucePatches.cmake)',
    ),
  },
  'Files dropped on the page in WebView2, which gives the page File objects but not their paths',
);

export const FilesDropped = t.object(
  'FilesDropped',
  {
    paths: t.array(t.string(), 'The files, as this machine spells them'),
    x: t.number("Where they were dropped, in CSS pixels from the page's left edge"),
    y: t.number("In CSS pixels from the page's top edge"),
  },
  'Files dropped on the window in WKWebView, which the app takes before the page sees them (app/src/WebViewDrop_mac.mm)',
);

// ---------------------------------------------------------------------------- messages

/** What a function takes or returns: an object, or nothing. */
type Shape = ObjectSchema | null;
type Value<S extends Shape> = S extends ObjectSchema ? Infer<S> : undefined;

export interface FunctionDef<P extends Shape = Shape, R extends Shape = Shape> {
  readonly doc: string;
  /**
   * The app answers later, not before its handler returns: a dialog waits for a person, and
   * a file is read or written off the message thread. The page waits for it with no time
   * limit, and the app always answers, with an error if nothing else.
   */
  readonly answersLater?: true;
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

const exampleTransport: Infer<typeof TransportState> = {
  playing: true,
  waiting: false,
  position: 12.5,
  looping: true,
  loopStart: 8,
  loopEnd: 16,
  metronome: false,
  resumes: 0,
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
    example: {
      params: undefined,
      result: { seq: 4211, hostTimeMs: 70183.25, lastProbe: 17, lateCallbacks: 0, transport: exampleTransport },
    },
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
                fadeInCurve: 0,
                fadeOutCurve: -0.5,
                sampleHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
                file: 'C:\\Samples\\kick.wav',
                playable: true,
              },
            ],
          },
          { id: 't2', clips: [] },
        ],
        timeline: { tempo: 120, numerator: 4, denominator: 4 },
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
  chooseProjectFile: fn({
    doc: 'Shows the system file dialog for a project file, and answers when the person has picked one or cancelled',
    answersLater: true,
    params: FileDialog,
    result: ChosenFile,
    example: {
      params: { purpose: 'save', title: 'Save As', name: 'Song.collabgod' },
      result: { chosen: true, path: '/Users/chad/Music/Song.collabgod' },
    },
  }),
  readProjectFile: fn({
    doc: 'Reads a project file off the message thread, and removes temporary files that crashed saves left beside it some minutes ago',
    answersLater: true,
    params: FilePath,
    result: ProjectText,
    example: {
      params: { path: '/Users/chad/Music/Song.collabgod' },
      result: { text: '{"format":"collabgod.project","version":1}\n', backupPath: '' },
    },
  }),
  writeProjectFile: fn({
    doc: 'Saves a project off the message thread: keeps what it replaces as the backup, keeps the original of a migrated file, writes atomically, and removes old temporary files beside it',
    answersLater: true,
    params: ProjectSave,
    result: SavedProject,
    example: {
      params: {
        path: '/Users/chad/Music/Song.collabgod',
        text: '{}\n',
        keepOriginalOfVersion: 0,
        restoresBackup: false,
      },
      result: { backupPath: '/Users/chad/Music/Song.collabgod.backup', originalPath: '' },
    },
  }),
  readAppData: fn({
    doc: "Reads a file in the app's data folder, off the message thread",
    answersLater: true,
    params: AppDataRead,
    result: AppDataText,
    example: {
      params: { name: 'sampleLocations' },
      result: {
        exists: true,
        text: '{\n  "format": "collabgod.sample-locations",\n  "version": 1,\n  "files": []\n}\n',
      },
    },
  }),
  writeAppData: fn({
    doc: "Writes a file in the app's data folder atomically, off the message thread",
    answersLater: true,
    params: AppDataWrite,
    result: null,
    example: {
      params: {
        name: 'sampleLocations',
        text: '{\n  "format": "collabgod.sample-locations",\n  "version": 1,\n  "files": []\n}\n',
      },
      result: undefined,
    },
  }),
  statFiles: fn({
    doc: 'Says what is at each path now, off the message thread, so the page can check its sample locations',
    answersLater: true,
    params: FileStatsRequest,
    result: FileStats,
    example: {
      params: { paths: ['/Users/chad/Samples/kick.wav', '/Volumes/Gone/snare.wav'] },
      result: {
        files: [
          { exists: true, size: 88244, modifiedMs: 1764201600000 },
          { exists: false, size: 0, modifiedMs: 0 },
        ],
      },
    },
  }),
  newProjectId: fn({
    doc: 'A new random project id, for a new project or for saving one as a new project (ADR-0017, decision 8)',
    params: null,
    result: NewProjectId,
    example: { params: undefined, result: { projectId: 'p-0123456789abcdef0123456789abcdef' } },
  }),
  findMembership: fn({
    doc: "Says which of a project's members this install is, from its membership table",
    params: MembershipQuery,
    result: Membership,
    example: {
      params: { projectId: 'p-0123456789abcdef0123456789abcdef', memberIds: ['m-3f2a9c', 'm-77b1e0'] },
      result: { memberId: 'm-3f2a9c' },
    },
  }),
  newMember: fn({
    doc: 'Makes this install a new member of a project: a random member id and secret, kept in its membership table before it answers',
    answersLater: true,
    params: NewMemberRequest,
    result: NewMember,
    example: {
      params: { projectId: 'p-0123456789abcdef0123456789abcdef' },
      result: {
        memberId: 'm-9d4c0b7e5a1f2c3d4e5f60718293a4b5',
        verifier: '5e884898da28047151d0e56f8dc6292773603d0d6aabbdd62a11ef721d1542d8',
        name: 'Chad',
      },
    },
  }),
  shareMembership: fn({
    doc: "Makes this install's members of one project its members of another too, for a project saved as a new one. Nothing if it is not a member",
    answersLater: true,
    params: MembershipShare,
    result: null,
    example: {
      params: { from: 'p-0123456789abcdef0123456789abcdef', to: 'p-fedcba9876543210fedcba9876543210' },
      result: undefined,
    },
  }),
  setProjectState: fn({
    doc: 'The open project changed: its title, or whether it has unsaved changes',
    params: ProjectState,
    result: null,
    example: { params: { title: 'Song - CollabGod', unsaved: true }, result: undefined },
  }),
  analyseSample: fn({
    doc: 'Reads an audio file off the message thread: hashes it and reads its format, so it can become a clip. Fails, with the reason, if it is not audio the engine can play',
    answersLater: true,
    params: SamplePath,
    result: SampleInfo,
    example: {
      params: { path: '/Users/chad/Samples/kick.wav' },
      result: {
        path: '/Users/chad/Samples/kick.wav',
        name: 'kick.wav',
        fileHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
        audioHash: '60303ae22b998861bce3b28f33eec1be758a213c86c93c076dbe9f558c11c752',
        size: 88244,
        modifiedMs: 1764201600000,
        format: 'WAV file',
        sampleRate: 44100,
        channels: 1,
        frames: 44100,
      },
    },
  }),
  sampleLength: fn({
    doc: "Reads only the format of a sample's file, off the message thread, and answers with its length: how far a clip's right edge can be dragged before its waveform has been read (#195). Fails, with the reason, if it is not audio the engine can play",
    answersLater: true,
    params: SamplePath,
    result: SampleLength,
    example: {
      params: { path: '/Users/chad/Samples/kick.wav' },
      result: { sampleRate: 44100, frames: 44100 },
    },
  }),
  samplePeaks: fn({
    doc: "Decodes a sample's file off the message thread and answers with its finest peaks",
    answersLater: true,
    params: PeaksRequest,
    result: SamplePeaks,
    example: {
      params: { path: '/Users/chad/Samples/kick.wav', framesPerPeak: 256 },
      result: { sampleRate: 44100, frames: 512, framesPerPeak: 256, peaks: 'AP9AwA==' },
    },
  }),
  chooseAudioFiles: fn({
    doc: 'Shows the system file dialog for audio files to import, and answers when the person has picked some or cancelled',
    answersLater: true,
    params: AudioFilesDialog,
    result: AudioFiles,
    example: {
      params: { title: 'Import audio' },
      result: { paths: ['/Users/chad/Samples/kick.wav', '/Users/chad/Samples/snare.aif'] },
    },
  }),
  droppedFiles: fn({
    doc: 'Answers with the paths WebView2 found for the File objects posted with the call. Only WebView2 fills them in; elsewhere the answer is empty',
    params: DroppedFiles,
    result: AudioFiles,
    example: {
      params: { files: ['C:\\Samples\\kick.wav'] },
      result: { paths: ['C:\\Samples\\kick.wav'] },
    },
  }),
  quit: fn({
    doc: 'Quits the app, or with ask, does what the close button does',
    params: QuitRequest,
    result: null,
    example: { params: { ask: false }, result: undefined },
  }),
} as const;

export const events = {
  frame: event({
    doc: 'Sent on every display refresh while delivery is push',
    payload: Frame,
    example: {
      seq: 4212,
      hostTimeMs: 70199.9,
      lastProbe: 17,
      lateCallbacks: 0,
      transport: { ...exampleTransport, position: 12.5167 },
    },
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
  closeRequested: event({
    doc: 'The window was closed with unsaved changes. Nothing has closed: the page asks the person, then calls quit',
    payload: CloseRequest,
    example: {},
  }),
  filesDropped: event({
    doc: 'Files were dropped on the window. Sent by WKWebView only; in WebView2 the page asks with droppedFiles',
    payload: FilesDropped,
    example: { paths: ['/Users/chad/Samples/kick.wav'], x: 412, y: 96 },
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
      fadeInCurve: 0,
      fadeOutCurve: -0.5,
      sampleHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
      file: 'C:\\Samples\\kick.wav',
    },
  }),
  clipSet: command({
    doc: 'Gives a clip new values, all at once. A clip sounding now crosses over to them with a short fade',
    args: ClipSetCommand,
    example: {
      id: 'c1',
      trackId: 't2',
      start: 2,
      length: 0.25,
      offset: 0.5,
      gainDb: 0,
      fadeIn: 0.1,
      fadeOut: 0,
      fadeInCurve: 0.25,
      fadeOutCurve: 0,
    },
  }),
  clipRemove: command({
    doc: 'Removes a clip. One sounding now fades out first',
    args: ClipRemoveCommand,
    example: { id: 'c1' },
  }),
  timelineSet: command({
    doc: "Sets the project's tempo and time signature. Moves no clip",
    args: TimelineSetCommand,
    example: { tempo: 96, numerator: 6, denominator: 8 },
  }),
  transportPlay: command({
    doc: 'Plays from the playhead once the engine has settled',
    args: TransportPlayCommand,
    example: {},
  }),
  transportStop: command({
    doc: 'Stops, and forgets a play still waiting',
    args: TransportStopCommand,
    example: {},
  }),
  transportSeek: command({
    doc: 'Moves the playhead',
    args: TransportSeekCommand,
    example: { position: 4.25 },
  }),
  transportLoop: command({
    doc: 'Sets the loop range and whether it loops',
    args: TransportLoopCommand,
    example: { looping: true, start: 8, end: 16 },
  }),
  metronome: command({
    doc: 'Turns the click on or off',
    args: MetronomeCommand,
    example: { on: true },
  }),
  engineReset: command({
    doc: 'Removes everything the page made and puts the tempo and time signature back to 120 and 4/4, so the page can send the whole projection again. The transport is not touched',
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
