// SPDX-License-Identifier: GPL-3.0-or-later
//
// The open project (#161): New, Open, Save, Save As and Save as a new project, the session
// they work on, and joining a project by editing it.
//
// The page decides what a file means; the app moves its bytes and keeps this install's
// secrets (`ProjectApp`, which the shell builds on the bridge). Every question to the
// person goes through `ProjectPrompts`, so the tests answer them.
//
// Working alone there is no relay, so the controller orders its own operations with a
// `Sequencer` and confirms each one at once. A lobby (Phase 2) replaces that with the relay.
//
// Its work on the project runs one piece at a time (`serial`). Nothing in it waits for the
// person (#197): the commands that ask something wait for the answer outside it, so an edit
// made while a dialog is open is made at once.
//
// Audio files a person adds (#32) are hashed by the app before their clips are made; each
// clip names its sample by those hashes and the file's name, and the path goes only into
// this install's sample location table (ADR-0008).

import type { BridgeClient } from '@collabgod/bridge';
import {
  asNewProject,
  type LoadError,
  type LoadResult,
  loadProject,
  type Project,
  PROJECT_EXTENSION,
  projectOf,
  replicaFor,
  type Resolution,
  SampleLocations,
  saveProject,
} from '@collabgod/project';
import {
  type BatchPart,
  type Change,
  MAX_BATCH_CHANGES,
  type MemberId,
  MAX_SAMPLE_NAME_LENGTH,
  type Operation,
  opIdSource,
  type RejectReason,
  type ProjectId,
  type Replica,
  type SampleRef,
  secondsToTicks,
  Sequencer,
  Session,
  type SessionView,
  type TrackId,
  trackPositionAt,
} from '@collabgod/session';
import { asOneChange, describeRejection, trackNameFor } from './editing';

/** This install as a new member of a project, as the app made it. */
export interface NewMemberInfo {
  readonly memberId: MemberId;
  /** SHA-256 of the secret, which stays in the app. */
  readonly verifier: string;
  readonly name: string;
}

/** An audio file as the app read it (the bridge's `analyseSample`). */
export interface AnalysedSample {
  readonly path: string;
  /** The file's name without its folder. */
  readonly name: string;
  readonly fileHash: string;
  /** Empty when the app could not read the samples as PCM, as for compressed formats. */
  readonly audioHash: string;
  readonly size: number;
  readonly modifiedMs: number;
  readonly sampleRate: number;
  readonly channels: number;
  readonly frames: number;
}

export interface FileStatus {
  readonly exists: boolean;
  readonly size: number;
  readonly modifiedMs: number;
}

/** What the controller needs from the app. Every method may throw, with a reason in its message. */
export interface ProjectApp {
  /** The system file dialog. Null if the person cancelled. */
  chooseFile(purpose: 'open' | 'save', title: string, name: string): Promise<string | null>;
  read(path: string): Promise<{ readonly text: string; readonly backupPath: string }>;
  /** `restoresBackup`: the project was opened from the backup because the file at `path` is damaged,
   * so the app leaves the backup as it is instead of putting the damaged file over it. */
  write(
    path: string,
    text: string,
    keepOriginalOfVersion: number,
    restoresBackup: boolean,
  ): Promise<{ readonly backupPath: string; readonly originalPath: string }>;
  readSampleLocations(): Promise<string | null>;
  writeSampleLocations(text: string): Promise<void>;
  statFiles(paths: readonly string[]): Promise<readonly FileStatus[]>;
  newProjectId(): Promise<ProjectId>;
  /** Which of `memberIds` this install is in the project, or null. */
  findMembership(projectId: ProjectId, memberIds: readonly MemberId[]): Promise<MemberId | null>;
  newMember(projectId: ProjectId): Promise<NewMemberInfo>;
  shareMembership(from: ProjectId, to: ProjectId): Promise<void>;
  setState(title: string, unsaved: boolean): Promise<void>;
  /** Reads and hashes an audio file. Rejects, with the reason, if it is not audio CollabGod can play. */
  analyseSample(path: string): Promise<AnalysedSample>;
  /** Reads only an audio file's format, for its length. Rejects, with the reason, as `analyseSample` does. */
  sampleLength(path: string): Promise<{ readonly sampleRate: number; readonly frames: number }>;
  /** The system dialog for picking audio files; none if the person cancelled. */
  chooseAudioFiles(title: string): Promise<readonly string[]>;
}

export type UnsavedAnswer = 'save' | 'discard' | 'cancel';

/** The questions the controller asks the person. */
export interface ProjectPrompts {
  /** The project has unsaved changes and is about to be replaced or closed. */
  unsavedChanges(projectName: string, doing: 'new' | 'open' | 'close'): Promise<UnsavedAnswer>;
  /** A file could not be opened. With `offerBackup`, true opens the backup beside it instead. */
  cannotOpen(message: string, offerBackup: boolean): Promise<boolean>;
  /** Something went wrong that the person should know about, such as a failed save. */
  tell(message: string): Promise<void>;
}

/** What the controller reports, for the log. */
export type ProjectReport = (level: 'info' | 'warning' | 'error', text: string) => void;

/** An author for a project this install is not a member of. Never used to make an edit. */
const VIEWER = 'viewer';

/** Colours for new members, until first run lets a person choose (#70). */
export const MEMBER_COLOURS: readonly string[] = [
  '#4f8cff',
  '#ff8a3d',
  '#3ccf91',
  '#e45ccf',
  '#f2c94c',
  '#9b6bff',
  '#2bc4d8',
  '#ff5c6c',
];

/** A colour no member of `view` has: the first free one of `MEMBER_COLOURS`, or one made from `seed`. */
export function freeColour(view: SessionView, seed: string): string {
  const used = new Set([...view.members.values()].map((m) => m.colour));
  const free = MEMBER_COLOURS.find((colour) => !used.has(colour));
  if (free !== undefined) return free;
  // Every colour taken: one from the member id, nudged until it is free.
  let hash = 0;
  for (const c of seed) hash = (hash * 31 + c.charCodeAt(0)) >>> 0;
  for (;;) {
    const colour = `#${(hash & 0xffffff).toString(16).padStart(6, '0')}`;
    if (!used.has(colour)) return colour;
    hash = (hash + 0x9e3779) >>> 0;
  }
}

/** The file's name without its folder or extension, for the title and the prompts. */
export function projectName(path: string): string {
  const file = path.split(/[\\/]/).pop() ?? path;
  return file.toLowerCase().endsWith(PROJECT_EXTENSION) ? file.slice(0, -PROJECT_EXTENSION.length) : file;
}

/** Why a file could not be opened, in words, for each of `loadProject`'s reasons. */
export function describeLoadError(name: string, error: LoadError): string {
  switch (error.kind) {
    case 'not-a-project':
      return `"${name}" is not a CollabGod project, or it is too damaged to read.`;
    case 'newer-version':
      return `"${name}" was saved by a newer version of CollabGod (project format ${String(error.version ?? '?')}). Update CollabGod to open it.`;
    case 'unsupported-version':
      return `"${name}" is in an old project format (${String(error.version ?? '?')}) that this version of CollabGod can no longer open.`;
    case 'damaged':
      return `"${name}" is damaged: part of it is missing or is not as CollabGod wrote it, so nothing of it was opened.`;
  }
}

/** Random hex from the page's crypto, for a run's operation ids. Not a secret. */
function runTag(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** A new id for a clip or a track: random, so two people adding at once never pick the same one. */
export function newId(kind: 'clip' | 'track'): string {
  return `${kind}-${runTag()}`;
}

/** A file's name as a sample's name (`isSampleName`): no folder, not empty, not too long. */
export function sampleName(name: string): string {
  const bare = (name.split(/[\\/]/).pop() ?? '').trim();
  const kept = bare === '' ? 'audio' : bare;
  return kept.length > MAX_SAMPLE_NAME_LENGTH ? kept.slice(0, MAX_SAMPLE_NAME_LENGTH) : kept;
}

/**
 * Why an undo or redo did nothing: this person's newest step on that side is no longer in effect,
 * because someone else changed what it changed since. It is not taken back, in part or at all,
 * and is forgotten, so pressing again goes on to the one before (ADR-0025).
 */
export function stoppedNotice(kind: 'undo' | 'redo'): string {
  return kind === 'undo'
    ? 'Your last edit was not undone: someone else has changed it since. Undo again for the one before.'
    : 'Your last undo was not redone: someone else has changed it since. Redo again for the one before.';
}

/** Where a new clip goes: a track, and a tick on it. */
export interface Placement {
  /** Undefined: on a new track at the end, named after the first file. */
  readonly trackId: TrackId | undefined;
  readonly start: number;
}

/**
 * What a person's answer about unsaved changes allows: replacing the project that was open,
 * with nothing unsaved beyond its first `edits` edits.
 */
interface Consent {
  readonly generation: number;
  readonly edits: number;
}

/** A project file read and loaded, not yet the open project. */
interface ReadProject {
  readonly project: Project;
  readonly path: string;
  readonly migratedFrom: number | undefined;
  readonly fromBackup: boolean;
}

export interface ProjectState {
  /** The file it was opened from or last saved to; null for a new project not saved yet. */
  readonly path: string | null;
  readonly name: string;
  readonly unsaved: boolean;
  /** This install's member in the project, or null if it is not one (yet). */
  readonly member: MemberId | null;
}

export class ProjectController {
  private replica!: Replica;
  private order!: Sequencer;
  private path: string | null = null;
  private name = 'Untitled';
  private member: MemberId | null = null;
  /** A project this install made, which it joins when first edited or saved. */
  private ownProject = false;
  /** The format version the open file was migrated from, until it is saved over. */
  private migratedFrom: number | undefined;
  /** Edits made, and how many there were at the last save, to tell whether anything is unsaved. */
  private edits = 0;
  private savedAt = 0;
  /**
   * Counts the projects opened or made here, so an import knows if its project is still the
   * one open, and the transport when to stop at the start (#187).
   */
  private generation = 0;
  /** Opened from its backup: unsaved until saved to the project's own path. */
  private fromBackup = false;
  /** The work on the project, one piece at a time (`serial`). */
  private queue: Promise<unknown> = Promise.resolve();
  /** What the work under way in `queue` is, when it is more than an edit. */
  private doing: string | undefined;
  /** The commands that ask the person something, one at a time (`command`). */
  private commands: Promise<unknown> = Promise.resolve();
  /** How many saves have succeeded, so that Open knows whether a file it read may have been saved over. */
  private saves = 0;
  private samples = new Map<string, Resolution>();
  /** How long a file is in seconds, by path, for the files this install has read. */
  private readonly lengths = new Map<string, number>();
  /** Lengths being read, by path, so that a file is asked about once at a time. */
  private readonly lengthReads = new Map<string, Promise<number | undefined>>();

  /** Called whenever the session or the project's state changes. */
  onChange: () => void = () => undefined;
  /**
   * Called with a few words for the person when an edit of theirs had no effect: usually
   * because what it edited was removed first (session-model finding 4).
   */
  onNotice: (text: string) => void = () => undefined;
  /** Called when samples are found on this machine: their sound and waveforms can be loaded now. */
  onSamplesFound: (fileHashes: readonly string[]) => void = () => undefined;
  /** Called with what an undo or redo changed, once it is made: the page selects what it brought back. */
  onHistory: (changes: readonly Change[]) => void = () => undefined;

  private readonly report: ProjectReport;
  private readonly load: (text: string) => LoadResult;

  constructor(
    private readonly app: ProjectApp,
    private readonly prompts: ProjectPrompts,
    options: {
      readonly report?: ProjectReport;
      /** Reads a project file's text. Tests pass their own; the app uses `loadProject`. */
      readonly load?: (text: string) => LoadResult;
    } = {},
  ) {
    this.report = options.report ?? (() => undefined);
    this.load = options.load ?? ((text) => loadProject(text));
    this.adopt({ seq: 0, session: Session.empty('unsaved').snapshot() }, null, VIEWER);
  }

  /** What the timeline draws. */
  get view(): SessionView {
    return this.replica.view;
  }

  /** Goes up on every Open and New, never on an edit or a save: tells another project from a change to this one. */
  get projectsOpened(): number {
    return this.generation;
  }

  /**
   * What the project is busy with, such as `Saving "Song"`, while it is something other than an
   * edit: an edit made now waits for it. Undefined otherwise. Never a dialog or a question: the
   * project never waits for the person (#197).
   */
  get busyWith(): string | undefined {
    return this.doing;
  }

  get state(): ProjectState {
    return { path: this.path, name: this.name, unsaved: this.unsaved, member: this.member };
  }

  /** What the window title shows. */
  get title(): string {
    return `${this.unsaved ? '• ' : ''}${this.name} - CollabGod`;
  }

  get unsaved(): boolean {
    return this.edits !== this.savedAt || this.fromBackup;
  }

  /** Where each sample of the open project is on this machine, by file hash, as found when it opened. */
  get sampleResolutions(): ReadonlyMap<string, Resolution> {
    return this.samples;
  }

  /** The file behind a sample on this machine, or undefined if it is not here. */
  samplePath(sample: SampleRef): string | undefined {
    const resolution = this.samples.get(sample.fileHash);
    return resolution?.kind === 'found' ? resolution.path : undefined;
  }

  /** How long the file behind a sample is in seconds, once this install has read it. */
  sampleSeconds(sample: SampleRef): number | undefined {
    const path = this.samplePath(sample);
    return path === undefined ? undefined : this.lengths.get(path);
  }

  /**
   * How long the file behind a sample is in seconds, asking the app to read its format if this
   * install has not read it yet (#195): a project just opened knows no lengths until its
   * waveforms are read, and never for a waveform that failed. Undefined if the file is not on
   * this machine or cannot be read, which is logged. Never rejects.
   */
  readSampleLength(sample: SampleRef): Promise<number | undefined> {
    const path = this.samplePath(sample);
    if (path === undefined) return Promise.resolve(undefined);
    const known = this.lengths.get(path);
    if (known !== undefined) return Promise.resolve(known);
    const reading = this.lengthReads.get(path);
    if (reading !== undefined) return reading;
    const read = this.app
      .sampleLength(path)
      .then(
        ({ sampleRate, frames }) => {
          if (sampleRate > 0) this.noteSampleLength(path, frames / sampleRate);
          return this.lengths.get(path);
        },
        (e: unknown) => {
          this.report(
            'warning',
            `How long ${path} is could not be read: ${e instanceof Error ? e.message : String(e)}`,
          );
          return undefined;
        },
      )
      .finally(() => this.lengthReads.delete(path));
    this.lengthReads.set(path, read);
    return read;
  }

  /** Notes how long a file is, as its peaks or analysis say. */
  noteSampleLength(path: string, seconds: number): void {
    if (Number.isFinite(seconds) && seconds >= 0) this.lengths.set(path, seconds);
  }

  /** The undo history the project would be saved with. */
  get history(): Replica['history'] {
    return this.replica.history;
  }

  // ------------------------------------------------------------------ commands

  /** A new, empty project with a new id. Asks first if the open one has unsaved changes. */
  newProject(): Promise<boolean> {
    return this.command(() =>
      this.whenAllowed('new', 'Starting a new project', async () => {
        await this.startNew();
        return true;
      }),
    );
  }

  /** Shows the open dialog, then opens what was picked. */
  open(): Promise<boolean> {
    return this.command(async () => {
      // Asked before the dialog, so that a cancel shows none; asked again before it opens if
      // anything was edited meanwhile.
      const allowed = await this.askToReplace('open');
      if (allowed === undefined) return false;
      const path = await this.app.chooseFile('open', 'Open a project', '');
      if (path === null) return false;
      let consent: Consent | undefined = allowed;
      for (;;) {
        const savesBefore = this.saves;
        const read = await this.readProject(path);
        if (read === undefined) return false;
        // A save made after the file was read, when the question came again, may have been to
        // this very file: what was read is then out of date, so it is read again.
        const opened = await this.whenAllowed(
          'open',
          `Opening "${projectName(path)}"`,
          async () => (this.saves === savesBefore ? this.opened(read) : undefined),
          consent,
        );
        if (opened !== undefined) return opened;
        this.report('info', `Saved while opening ${path}: reading it again`);
        // Asked again only if something is unsaved since that save.
        consent = undefined;
      }
    });
  }

  /** Opens the project at `path`, as Open does once a file is picked. Does not ask about unsaved changes. */
  openPath(path: string): Promise<boolean> {
    return this.command(async () => {
      const read = await this.readProject(path);
      if (read === undefined) return false;
      return this.serial(() => this.opened(read), `Opening "${projectName(path)}"`);
    });
  }

  /** Saves to the file it came from, or asks where for a new project. */
  save(): Promise<boolean> {
    return this.command(() => this.saveNow());
  }

  /** Another copy of the same project, at a new place. It keeps the project's id. */
  saveAs(): Promise<boolean> {
    return this.command(() => this.saveTo('Save As'));
  }

  /**
   * A copy that becomes a different project, with a new id (`asNewProject`): for a
   * duplicate that starts another song, or a template. The open project becomes the copy.
   */
  saveAsNewProject(): Promise<boolean> {
    return this.command(async () => {
      const path = await this.app.chooseFile('save', 'Save as a new project', `${this.name} copy${PROJECT_EXTENSION}`);
      if (path === null) return false;
      return this.toldIfFailed(
        await this.serial(
          async () => {
            if (this.ownProject) await this.join();
            const before = this.view.projectId;
            const projectId = await this.app.newProjectId();
            const project = asNewProject(this.currentProject(), projectId);
            // Before the file exists, so this install is never a stranger to it.
            await this.app.shareMembership(before, projectId);
            const failed = await this.write(path, project, 0, false);
            if (failed !== undefined) return failed;

            this.adopt(project, path, this.member ?? VIEWER);
            this.report('info', `Saved as a new project, ${projectId}, from ${before}`);
            await this.changed();
            return undefined;
          },
          `Saving "${projectName(path)}"`,
        ),
      );
    });
  }

  /**
   * Makes an edit as this install's member, joining the project first if it is not one.
   * An edit that has no effect is not an undo step, and the person is told why (`onNotice`).
   */
  edit(change: Change): Promise<boolean> {
    return this.serial(() => this.editNow(change));
  }

  /** A new track at the end of the list. One operation. */
  addTrack(name = ''): Promise<TrackId | undefined> {
    return this.serial(async () => {
      const id = newId('track');
      const added = await this.editNow({
        type: 'track.add',
        track: { id, name, position: trackPositionAt(this.view, this.view.trackOrder.length) },
      });
      return added ? id : undefined;
    });
  }

  /** Shows the dialog to pick audio files, and adds what is picked at `at`, as `importFiles` does. */
  async importAudio(at: Placement): Promise<number> {
    const project = this.generation;
    // The dialog waits for the person, so it is not in the queue: edits, undo and saves go on.
    const paths = await this.app.chooseAudioFiles('Import audio');
    return this.importInto(project, paths, at);
  }

  /**
   * Adds audio files as clips on a track, one after another from `at`. Each file is read and
   * hashed by the app first, and recorded in this install's sample location table; its clip
   * names it by its hashes and its name, never its path (ADR-0008). The clips, and the new
   * track when `at` has none, are one operation and one undo step (ADR-0025). Files that
   * cannot be added are listed to the person together. Returns how many clips were added.
   *
   * Only recording and the operations wait their turn with the other commands: hashing a long
   * file, and the list of files not added, never hold up an edit, an undo or a save. If another
   * project is opened or made meanwhile, nothing is added to it, since `at` was a place in the
   * project that was open before, and the files are listed as not added.
   */
  importFiles(paths: readonly string[], at: Placement): Promise<number> {
    return this.importInto(this.generation, paths, at);
  }

  private async importInto(project: number, paths: readonly string[], at: Placement): Promise<number> {
    if (paths.length === 0) return 0;
    const results = await Promise.all(
      paths.map((path) =>
        this.app.analyseSample(path).then(
          (sample) => ({ sample }),
          (e: unknown) => ({ failed: `${sampleName(path)}: ${e instanceof Error ? e.message : String(e)}` }),
        ),
      ),
    );
    const read: AnalysedSample[] = [];
    const failed: string[] = [];
    for (const result of results) {
      if ('sample' in result) read.push(result.sample);
      else failed.push(result.failed);
    }
    const added = read.length === 0 ? 0 : await this.serial(() => this.addSamples(project, read, at, failed));
    if (failed.length > 0) {
      this.report('warning', `Audio not added: ${failed.join('; ')}`);
      await this.prompts.tell(
        `${failed.length === 1 ? 'This file was' : 'These files were'} not added:\n${failed.join('\n')}`,
      );
    }
    return added;
  }

  undo(): Promise<boolean> {
    return this.serial(async () => {
      if (this.member === null) return false;
      const result = this.replica.undo();
      if (!result.applied) {
        if (result.skipped.length > 0) await this.historyStopped('undo');
        return false;
      }
      this.confirm(result.send);
      this.edits += 1;
      await this.changed();
      this.onHistory(result.send.map((op) => op.change));
      return true;
    });
  }

  redo(): Promise<boolean> {
    return this.serial(async () => {
      if (this.member === null) return false;
      const result = this.replica.redo();
      if (!result.applied) {
        if (result.skipped.length > 0) await this.historyStopped('redo');
        return false;
      }
      this.confirm(result.send);
      this.edits += 1;
      await this.changed();
      this.onHistory(result.send.map((op) => op.change));
      return true;
    });
  }

  /** Whether the app may close: true if nothing is unsaved, or the person saved or chose to discard. */
  confirmClose(): Promise<boolean> {
    return this.command(() => this.whenAllowed('close', undefined, () => Promise.resolve(true)));
  }

  /** Starts with a new project, as the app does when it opens. */
  start(): Promise<void> {
    return this.command(() => this.serial(() => this.startNew()));
  }

  // ------------------------------------------------------------------ the work

  /**
   * An undo or redo stopped at a step no longer in effect, which is now gone from the history.
   * The history is saved with the project, so the project has changed: saved, the step stays
   * gone, and the next open does not stop at it again.
   */
  private async historyStopped(kind: 'undo' | 'redo'): Promise<void> {
    this.onNotice(stoppedNotice(kind));
    this.edits += 1;
    await this.changed();
  }

  private async editNow(change: Change): Promise<boolean> {
    await this.join();
    const result = this.replica.submit(change);
    if (!result.applied) {
      this.reportRejection(change, result.reason);
      return false;
    }
    this.confirm(result.send);
    this.edits += 1;
    await this.changed();
    return true;
  }

  private reportRejection(change: Change, reason: RejectReason): void {
    const text = describeRejection(change, reason);
    if (text === undefined) return;
    this.report('info', `${change.type} had no effect: ${reason}`);
    this.onNotice(text);
  }

  /**
   * Records samples just read, and adds them as clips from `at`, with the new track if `at` has
   * none, as one operation: one undo step, all or nothing (ADR-0025). If it has no effect, every
   * file goes on `failed`.
   */
  private async addSamples(
    project: number,
    read: readonly AnalysedSample[],
    at: Placement,
    failed: string[],
  ): Promise<number> {
    if (project !== this.generation) {
      for (const sample of read)
        failed.push(`${sampleName(sample.name)}: not added, since another project was opened while it was read`);
      return 0;
    }
    await this.recordSamples(read);
    const changes: BatchPart[] = [];
    let trackId = at.trackId;
    if (trackId === undefined) {
      trackId = newId('track');
      const name = trackNameFor(sampleName(read[0]?.name ?? ''));
      changes.push({
        type: 'track.add',
        track: { id: trackId, name, position: trackPositionAt(this.view, this.view.trackOrder.length) },
      });
    }
    // One batch holds so many changes; files past that are not added, and listed.
    const room = MAX_BATCH_CHANGES - changes.length;
    for (const sample of read.slice(room)) failed.push(`${sampleName(sample.name)}: too many files at once`);
    const adding = read.slice(0, room);
    let start = Math.max(0, Math.round(at.start));
    for (const sample of adding) {
      const seconds = sample.sampleRate > 0 ? sample.frames / sample.sampleRate : 0;
      const length = Math.max(1, Math.round(secondsToTicks(seconds, this.view.timeline.tempo)));
      const ref: SampleRef = {
        fileHash: sample.fileHash,
        ...(sample.audioHash === '' ? {} : { audioHash: sample.audioHash }),
        name: sampleName(sample.name),
      };
      changes.push({
        type: 'clip.add',
        clip: {
          id: newId('clip'),
          trackId,
          start,
          length,
          offset: 0,
          gain: 0,
          fadeIn: 0,
          fadeOut: 0,
          fadeInCurve: 0,
          fadeOutCurve: 0,
          sample: ref,
        },
      });
      start += length;
    }
    const change = asOneChange(changes);
    if (change === undefined) return 0;
    if (await this.editNow(change)) return adding.length;
    // The notice says why.
    for (const sample of adding) failed.push(`${sampleName(sample.name)}: not added, since the import had no effect`);
    return 0;
  }

  /** Records files just read in this install's sample location table, and finds their samples here. */
  private async recordSamples(read: readonly AnalysedSample[]): Promise<void> {
    const table = await this.readLocations();
    const found: string[] = [];
    for (const sample of read) {
      try {
        table.record({
          path: sample.path,
          size: sample.size,
          modifiedMs: sample.modifiedMs,
          fileHash: sample.fileHash,
          ...(sample.audioHash === '' ? {} : { audioHash: sample.audioHash }),
        });
      } catch (e) {
        this.report('warning', `${sample.path} was not recorded as a sample location: ${String(e)}`);
      }
      this.noteSampleLength(sample.path, sample.sampleRate > 0 ? sample.frames / sample.sampleRate : 0);
      const before = this.samples.get(sample.fileHash);
      this.samples.set(sample.fileHash, { kind: 'found', path: sample.path, match: 'file' });
      if (before?.kind !== 'found' || before.path !== sample.path) found.push(sample.fileHash);
    }
    try {
      await this.app.writeSampleLocations(table.encode());
    } catch (e) {
      this.report('warning', `The sample location table could not be written: ${String(e)}`);
    }
    if (found.length > 0) this.onSamplesFound(found);
  }

  private async readLocations(): Promise<SampleLocations> {
    try {
      const text = await this.app.readSampleLocations();
      return text === null ? SampleLocations.empty() : SampleLocations.decode(text);
    } catch (e) {
      // A cache of what the file system says: unreadable is empty.
      this.report('warning', `The sample location table cannot be read, so it starts empty: ${String(e)}`);
      return SampleLocations.empty();
    }
  }

  /**
   * Runs one piece of work on the project at a time, in order, so a save never overlaps an open
   * or an edit. Nothing in it waits for the person (#197): an edit made while a dialog or a
   * question is open is made at once. `doing` says what it is, for an edit waiting behind it.
   */
  private serial<T>(work: () => Promise<T>, doing?: string): Promise<T> {
    const run = async (): Promise<T> => {
      this.doing = doing;
      try {
        return await work();
      } finally {
        this.doing = undefined;
      }
    };
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }

  /**
   * Runs a command that asks the person something (New, Open, the saves and closing), after the
   * ones before it: one dialog or question at a time. It waits for the person outside `serial`,
   * and does its work on the project in it.
   */
  private command<T>(work: () => Promise<T>): Promise<T> {
    const next = this.commands.then(work, work);
    this.commands = next.catch(() => undefined);
    return next;
  }

  private async startNew(): Promise<void> {
    this.generation += 1;
    const projectId = await this.app.newProjectId();
    this.adopt({ seq: 0, session: Session.empty(projectId).snapshot() }, null, VIEWER);
    // This install made it, so it is a member from the start; the member is added when the
    // project is first edited or saved, so a project nobody touches leaves nothing behind.
    this.ownProject = true;
    await this.changed();
  }

  /**
   * Asks about unsaved changes before `doing`, outside the queue, so the person can go on editing
   * while the question is open. Undefined if the person cancelled or a save failed; otherwise
   * what the answer allows, which `stillAllowed` checks when the work's turn comes.
   */
  private async askToReplace(doing: 'new' | 'open' | 'close'): Promise<Consent | undefined> {
    const asked: Consent = { generation: this.generation, edits: this.edits };
    if (!this.unsaved) return asked;
    const answer = await this.prompts.unsavedChanges(this.name, doing);
    if (answer === 'cancel') return undefined;
    // Do not save: the changes as they were when the question was asked, not any made since.
    if (answer === 'discard') return asked;
    if (!(await this.saveNow())) return undefined;
    return { generation: this.generation, edits: this.savedAt };
  }

  /** Whether nothing would be lost that the person did not agree to lose. Only in the queue. */
  private stillAllowed(allowed: Consent): boolean {
    if (allowed.generation !== this.generation) return false;
    return !this.unsaved || this.edits === allowed.edits;
  }

  /**
   * Runs `work` in the queue once the person has agreed to lose what is unsaved, asking again if
   * anything was edited after they answered (#197): an edit made while the question or a dialog
   * was open is never thrown away without asking. False if the person cancelled.
   */
  private async whenAllowed<T>(
    doing: 'new' | 'open' | 'close',
    label: string | undefined,
    work: () => Promise<T>,
    first?: Consent,
  ): Promise<T | false> {
    let allowed = first ?? (await this.askToReplace(doing));
    while (allowed !== undefined) {
      const answer = allowed;
      const done = await this.serial(
        async () => (this.stillAllowed(answer) ? { value: await work() } : undefined),
        label,
      );
      if (done !== undefined) return done.value;
      this.report('info', `Edited while asked about unsaved changes before ${doing}: asking again`);
      allowed = await this.askToReplace(doing);
    }
    return false;
  }

  /** Saves where it was opened from or last saved, or asks where. Outside the queue: it may ask. */
  private async saveNow(): Promise<boolean> {
    const path = this.path;
    if (path === null) return this.saveTo('Save');
    return this.toldIfFailed(
      await this.serial(
        async () => {
          if (this.ownProject) await this.join();
          return this.write(path, this.currentProject(), ...this.overSamePath());
        },
        `Saving "${projectName(path)}"`,
      ),
    );
  }

  /** What a save over the file this project was opened from keeps beside it. */
  private overSamePath(): [keepOriginalOfVersion: number, restoresBackup: boolean] {
    // Opened from the backup: the file there is damaged, so it is neither the original of a
    // migrated file nor a backup worth keeping, and the good backup stays.
    if (this.fromBackup) return [0, true];
    // A file migrated on open keeps its original, the first time it is saved over.
    return [this.migratedFrom ?? 0, false];
  }

  /**
   * Asks where, then saves there what the project is when the person has chosen, edits made
   * while the dialog was open included. Outside the queue.
   */
  private async saveTo(title: string): Promise<boolean> {
    const path = await this.app.chooseFile('save', title, `${this.name}${PROJECT_EXTENSION}`);
    if (path === null) return false;
    return this.toldIfFailed(
      await this.serial(
        async () => {
          if (this.ownProject) await this.join();
          // A different file: the migrated original and the backup, if any, stay where they were, untouched.
          const [keep, restores] = path === this.path ? this.overSamePath() : [0, false];
          return this.write(path, this.currentProject(), keep, restores);
        },
        `Saving "${projectName(path)}"`,
      ),
    );
  }

  /** Tells the person why a save failed, outside the queue. True if there was no failure. */
  private async toldIfFailed(failure: string | undefined): Promise<boolean> {
    if (failure === undefined) return true;
    await this.prompts.tell(failure);
    return false;
  }

  private currentProject(): Project {
    return projectOf(this.replica);
  }

  /**
   * Writes `project` to `path`. On success the project counts as saved as of when it was taken.
   * Resolves with what to tell the person if it failed, which the caller does outside the queue.
   */
  private async write(
    path: string,
    project: Project,
    keepOriginalOfVersion: number,
    restoresBackup: boolean,
  ): Promise<string | undefined> {
    const editsSaved = this.edits;
    const text = saveProject(project);
    try {
      const saved = await this.app.write(path, text, keepOriginalOfVersion, restoresBackup);
      if (saved.originalPath !== '')
        this.report('info', `Kept the original of a migrated project as ${saved.originalPath}`);
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      this.report('error', `Saving ${path} failed: ${reason}`);
      return `"${projectName(path)}" could not be saved. ${reason}`;
    }
    this.saves += 1;
    this.savedAt = editsSaved;
    this.fromBackup = false;
    this.migratedFrom = undefined;
    this.path = path;
    this.name = projectName(path);
    await this.changed();
    return undefined;
  }

  /**
   * Reads and loads the project at `path`, offering the backup beside it if it is damaged.
   * Outside the queue: it asks the person, and changes nothing until `opened` makes it the open
   * project. Undefined if it did not open; the person has been told why.
   */
  private async readProject(path: string): Promise<ReadProject | undefined> {
    const name = projectName(path);
    let read: { text: string; backupPath: string };
    try {
      read = await this.app.read(path);
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      this.report('warning', `Opening ${path} failed: ${reason}`);
      await this.prompts.cannotOpen(`"${name}" could not be opened. ${reason}`, false);
      return undefined;
    }

    const loaded = this.load(read.text);
    if (loaded.ok) return { project: loaded.project, path, migratedFrom: loaded.migratedFrom, fromBackup: false };

    this.report('warning', `Opening ${path} failed: ${loaded.error.kind}: ${loaded.error.detail}`);
    const backupHelps =
      read.backupPath !== '' && (loaded.error.kind === 'damaged' || loaded.error.kind === 'not-a-project');
    const message = describeLoadError(name, loaded.error);
    if (!backupHelps) {
      await this.prompts.cannotOpen(message, false);
      return undefined;
    }

    // Only when the person says so: never one file for the other without asking.
    if (!(await this.prompts.cannotOpen(`${message} A backup of its last save is beside it.`, true))) return undefined;
    let backup: { text: string };
    try {
      backup = await this.app.read(read.backupPath);
    } catch (e) {
      await this.prompts.tell(`The backup could not be opened either. ${e instanceof Error ? e.message : String(e)}`);
      return undefined;
    }
    const fromBackup = this.load(backup.text);
    if (!fromBackup.ok) {
      this.report('warning', `The backup ${read.backupPath} failed too: ${fromBackup.error.detail}`);
      await this.prompts.tell(`The backup could not be opened either. ${describeLoadError(name, fromBackup.error)}`);
      return undefined;
    }
    // It is shown as the project, unsaved, so saving puts it back in the project's place.
    return { project: fromBackup.project, path, migratedFrom: fromBackup.migratedFrom, fromBackup: true };
  }

  /** Makes a project just read the open one. In the queue. */
  private async opened({ project, path, migratedFrom, fromBackup }: ReadProject): Promise<true> {
    this.generation += 1;
    const session = project.session;
    const member = await this.app.findMembership(
      session.projectId,
      session.members.map((m) => m.id),
    );
    this.adopt(project, path, member ?? VIEWER);
    this.migratedFrom = migratedFrom;
    this.fromBackup = fromBackup;
    if (member === null)
      this.report('info', `Opened ${path}; this install is not one of its members, and joins it on its first edit`);
    if (fromBackup) this.report('info', `Opened ${path} from its backup`);
    await this.findSamples();
    await this.changed();
    return true;
  }

  /** Makes `project` the open one, with `author` as this install's member (or VIEWER). */
  private adopt(project: Project, path: string | null, author: MemberId): void {
    const member = author === VIEWER ? null : author;
    this.replica = replicaFor(project, { author, nextOpId: opIdSource(`${author}:${runTag()}:`) });
    this.order = new Sequencer(project.seq);
    this.path = path;
    this.name = path === null ? 'Untitled' : projectName(path);
    this.member = member;
    this.ownProject = false;
    this.migratedFrom = undefined;
    this.fromBackup = false;
    this.edits = 0;
    this.savedAt = 0;
    this.samples = new Map();
  }

  /**
   * This install becomes a member before its first edit: a new member id and secret from
   * the app, then `member.add` as that member. Nobody else's member, authorship or
   * verifier is touched, and the add is not an undo step (`Replica.submit`).
   */
  private async join(): Promise<void> {
    if (this.member !== null) return;
    const projectId = this.view.projectId;
    const made = await this.app.newMember(projectId);
    // Nothing is unconfirmed: the replica can be rebuilt as the new member with nothing lost.
    const project = projectOf(this.replica);
    this.replica = replicaFor(project, {
      author: made.memberId,
      nextOpId: opIdSource(`${made.memberId}:${runTag()}:`),
    });
    this.order = new Sequencer(project.seq);
    const added = this.replica.submit({
      type: 'member.add',
      member: {
        id: made.memberId,
        name: made.name,
        colour: freeColour(this.view, made.memberId),
        verifier: { scheme: 'sha256', value: made.verifier },
      },
    });
    if (!added.applied) throw new Error(`could not add this install as a member: ${added.reason}`);
    this.confirm(added.send);
    this.member = made.memberId;
    this.ownProject = false;
    this.edits += 1;
    this.report('info', `This install joined ${projectId} as member ${made.memberId}`);
  }

  /** Working alone, every operation is confirmed at once, in the order it was made. */
  private confirm(send: readonly Operation[]): void {
    let next = send;
    while (next.length > 0) {
      const more: Operation[] = [];
      for (const operation of next) {
        const received = this.replica.receive(this.order.next(operation));
        if (received.kind === 'rejected') this.reportRejection(received.operation.change, received.reason);
        more.push(...received.send);
      }
      next = more;
    }
  }

  /**
   * Looks each sample up in this install's sample location table. One not found leaves
   * the clip missing, which the timeline shows; entries the lookup forgot are written back.
   */
  private async findSamples(): Promise<void> {
    const samples = new Map<string, SampleRef>();
    for (const clip of this.view.clips.values()) samples.set(clip.sample.fileHash, clip.sample);
    if (samples.size === 0) return;

    const table = await this.readLocations();

    const stat = async (path: string): Promise<FileStatus | null> => {
      const [status] = await this.app.statFiles([path]);
      return status?.exists === true ? status : null;
    };
    let forgot = false;
    let missing = 0;
    for (const sample of samples.values()) {
      const { resolution, forgotten } = await table.resolve(sample, stat);
      this.samples.set(sample.fileHash, resolution);
      if (resolution.kind === 'missing') missing += 1;
      if (forgotten.length > 0) forgot = true;
    }
    if (missing > 0) this.report('info', `${missing} of ${samples.size} samples are not on this machine`);
    const found = [...this.samples].filter(([, r]) => r.kind === 'found').map(([hash]) => hash);
    if (found.length > 0) this.onSamplesFound(found);
    if (forgot) {
      try {
        await this.app.writeSampleLocations(table.encode());
      } catch (e) {
        this.report('warning', `The sample location table could not be written: ${String(e)}`);
      }
    }
  }

  private async changed(): Promise<void> {
    this.onChange();
    try {
      await this.app.setState(this.title, this.unsaved);
    } catch (e) {
      this.report('warning', `setProjectState: ${String(e)}`);
    }
  }
}

/** The app's side of `ProjectApp`, over the bridge. */
export function bridgeProjectApp(call: BridgeClient['call']): ProjectApp {
  return {
    chooseFile: async (purpose, title, name) => {
      const chosen = await call('chooseProjectFile', { purpose, title, name });
      return chosen.chosen ? chosen.path : null;
    },
    read: (path) => call('readProjectFile', { path }),
    write: (path, text, keepOriginalOfVersion, restoresBackup) =>
      call('writeProjectFile', { path, text, keepOriginalOfVersion, restoresBackup }),
    readSampleLocations: async () => {
      const file = await call('readAppData', { name: 'sampleLocations' });
      return file.exists ? file.text : null;
    },
    writeSampleLocations: (text) => call('writeAppData', { name: 'sampleLocations', text }),
    statFiles: async (paths) => (await call('statFiles', { paths: [...paths] })).files,
    newProjectId: async () => (await call('newProjectId')).projectId,
    findMembership: async (projectId, memberIds) => {
      const found = await call('findMembership', { projectId, memberIds: [...memberIds] });
      return found.memberId === '' ? null : found.memberId;
    },
    newMember: (projectId) => call('newMember', { projectId }),
    shareMembership: (from, to) => call('shareMembership', { from, to }),
    setState: (title, unsaved) => call('setProjectState', { title, unsaved }),
    analyseSample: (path) => call('analyseSample', { path }),
    sampleLength: (path) => call('sampleLength', { path }),
    chooseAudioFiles: async (title) => (await call('chooseAudioFiles', { title })).paths,
  };
}
