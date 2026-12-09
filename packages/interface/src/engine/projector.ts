// SPDX-License-Identifier: GPL-3.0-or-later
//
// Keeps the engine a projection of the session (#29, ADR-0023). One way only: the
// session is never read from the engine, and nothing the engine does changes it.
//
// - `sessionChanged` marks the projection out of date and asks for a batch. When the
//   batch goes (CommandQueue calls `produce` as it flushes, at most once per display
//   frame), the session is projected once and only the difference from what was last
//   sent is pushed. However many edits a frame holds, the engine gets one batch and
//   rebuilds its playback graph once (engine-projection finding 6).
// - `reconcile` reads back what the engine holds and sends whatever makes it match the
//   session. It runs at start (the engine may hold a previous page's session), on a
//   timer, and after the engine refuses a batch. A command lost without an error is
//   invisible to the diff, which compares with what was sent, so only this finds it
//   (engine-projection finding 2).
// - `rebuild` empties the engine and sends the whole projection: the engine can be
//   rebuilt from the session at any time.
//
// Pure apart from the link it is given: no browser or bridge calls of its own.

import { type Command, CommandBatchError, type CommandName, type EngineReadback, type Infer } from '@collabgod/bridge';
import type { ClipId, SessionView } from '@collabgod/session';
import { diff, rebuildCommands } from './diff';
import {
  clipCount,
  type EngineClip,
  type EngineDocument,
  emptyDocument,
  firstDifference,
  fromReadback,
  project,
  type SampleResolver,
  sameClip,
} from './document';

export type Readback = Infer<typeof EngineReadback>;
export type EngineStats = Readback['stats'];

/** What the projector needs from the page: the command queue and the readback function. */
export interface EngineLink {
  /** Queues a command for this frame's batch. */
  push(command: Command): void;
  /** Asks for a batch to go on the next frame; `produce` is called as it goes. */
  request(): void;
  /** Sends this frame's batch now, calling `produce` first. */
  flush(): void;
  /** Reads back what the engine holds, after every batch sent before it. */
  readback(): Promise<Readback>;
}

export type ReconcileReason = 'start' | 'check' | 'refused' | 'rebuild';

export interface ReconcileResult {
  readonly reason: ReconcileReason;
  /** How the engine differed from what it was last sent, or undefined if it did not. */
  readonly drift: string | undefined;
  /** Commands sent to make it match the session. */
  readonly commands: number;
}

export interface ProjectorStatus {
  readonly tracks: number;
  readonly clips: number;
  /** Clips whose sample is not on this machine, or whose file the engine could not read. */
  readonly missing: readonly ClipId[];
  readonly batches: number;
  readonly commands: number;
  /** Checks against a readback, and how many found the engine had drifted. */
  readonly checks: number;
  readonly drifts: number;
  readonly lastDrift: string | undefined;
  /** The engine's own account, from the latest readback. */
  readonly engine: EngineStats | undefined;
}

/** After this many refused batches in a row, the projector stops resending until the next check. */
export const MAX_REFUSALS_IN_A_ROW = 3;

export class EngineProjector {
  private view: SessionView | undefined;
  private dirty = false;
  /** What the engine was last told to hold. */
  private sent: EngineDocument = emptyDocument;
  /** While a readback is on its way, nothing is sent: what to send depends on its answer. */
  private reconciling: Promise<ReconcileResult> | undefined;
  private refusalsInARow = 0;
  /**
   * Clips whose command the engine refused (it says which, `CommandBatchError.failedAt`), as
   * the projection had them: left out of the engine and listed as missing until the session
   * changes them or the next check tries them again, so one command the engine always
   * refuses cannot hold back the rest (Chad's review of #29). A refusal that was not the
   * clip's fault, such as its track missing, is over by the next check.
   */
  private readonly refusedClips = new Map<ClipId, EngineClip>();
  /**
   * Clips already reported as refused, so a check that is refused again does not say so again.
   * A clip is forgotten once the engine holds it, and every clip when the session is another
   * one, so a clip refused, put right and refused again later is reported again.
   */
  private readonly reportedRefusals = new Set<ClipId>();
  /** The clip whose command was refused last: refused again straight after, it is left out. */
  private lastRefusedClip: ClipId | undefined;
  private projectionMissing: readonly ClipId[] = [];
  private unplayable: readonly ClipId[] = [];
  private counts = { batches: 0, commands: 0, checks: 0, drifts: 0 };
  private lastDrift: string | undefined;
  private engineStats: EngineStats | undefined;
  /** Every kind of command this projector has sent, for the bridge self-check. */
  readonly sentTypes = new Set<CommandName>();

  constructor(
    private readonly link: EngineLink,
    private resolve: SampleResolver,
    private readonly report: (level: 'info' | 'warning' | 'error', text: string) => void = () => undefined,
  ) {}

  /** Where it finds samples on this machine. */
  get resolver(): SampleResolver {
    return this.resolve;
  }

  /** The session it projects, if any. */
  get session(): SessionView | undefined {
    return this.view;
  }

  /**
   * The session to project from now on. Call `sessionChanged` after each change to it.
   * `sameProject`: another view of the same project, such as a drag's preview (#32), so what
   * the engine refused in it still holds.
   */
  setSession(view: SessionView | undefined, sameProject = false): void {
    if (view !== this.view && !sameProject) {
      // Another project's clips: what was refused or reported in the last one says nothing here.
      this.refusedClips.clear();
      this.reportedRefusals.clear();
      this.lastRefusedClip = undefined;
    }
    this.view = view;
    this.sessionChanged();
  }

  /** The session changed: project it again with the next batch. */
  sessionChanged(): void {
    this.dirty = true;
    this.link.request();
  }

  /** Where samples are on this machine changed: project again. */
  setResolver(resolve: SampleResolver): void {
    this.resolve = resolve;
    this.sessionChanged();
  }

  /** What the engine should hold now, and the clips left out of it. */
  projection(): { document: EngineDocument; missing: readonly ClipId[] } {
    if (this.view === undefined) return { document: emptyDocument, missing: [] };
    const projected = project(this.view, this.resolve);
    if (this.refusedClips.size === 0) return projected;
    // A refused clip stays out until the session changes it; changed, it is tried again.
    const leftOut: ClipId[] = [];
    const tracks = projected.document.tracks.map((track) => ({
      id: track.id,
      clips: track.clips.filter((clip) => {
        const refused = this.refusedClips.get(clip.id);
        if (refused === undefined) return true;
        if (!sameClip(refused, clip)) {
          this.refusedClips.delete(clip.id);
          return true;
        }
        leftOut.push(clip.id);
        return false;
      }),
    }));
    return {
      document: { tracks, timeline: projected.document.timeline },
      missing: [...projected.missing, ...leftOut].sort(),
    };
  }

  /** The command queue's producer: pushes the difference since the last batch, if anything changed. */
  produce(): void {
    if (!this.dirty || this.reconciling !== undefined) return;
    this.dirty = false;
    const { document, missing } = this.projection();
    this.projectionMissing = missing;
    this.send(diff(this.sent, document), document);
  }

  /**
   * Reads back what the engine holds and sends whatever makes it match the session.
   * Says whether the engine had drifted from what it was last sent. With `rebuild`, it
   * empties the engine and sends everything instead.
   */
  reconcile(reason: ReconcileReason): Promise<ReconcileResult> {
    if (this.reconciling !== undefined) {
      // One at a time; a rebuild asked for meanwhile goes after it.
      return reason === 'rebuild' ? this.reconciling.then(() => this.reconcile(reason)) : this.reconciling;
    }
    // Anything changed goes first, so the readback is compared with all that was sent. Not
    // at start: nothing has been sent, and the engine may hold an earlier page's tracks,
    // which would refuse them; the readback's difference sends everything instead.
    if (reason !== 'start') this.produce();
    this.link.flush();
    const expected = this.sent;
    const run = async (): Promise<ReconcileResult> => {
      try {
        const readback = await this.link.readback();
        const actual = fromReadback(readback);
        this.engineStats = readback.stats;
        this.unplayable = actual.unplayable;
        this.counts.checks += 1;
        if (this.reportedRefusals.size > 0)
          for (const track of actual.document.tracks)
            for (const clip of track.clips) this.reportedRefusals.delete(clip.id);
        const drift = firstDifference(actual.document, expected);
        if (drift !== undefined && reason !== 'refused') {
          this.counts.drifts += 1;
          this.lastDrift = drift;
          if (reason === 'check') this.report('warning', `The engine had drifted from the session: ${drift}`);
        }
        // Each check tries refused clips again: a refusal may not have been the clip's fault.
        if (reason === 'check') {
          this.refusedClips.clear();
          this.lastRefusedClip = undefined;
        }
        const { document, missing } = this.projection();
        this.projectionMissing = missing;
        this.dirty = false;
        const commands =
          reason === 'rebuild'
            ? rebuildCommands(document, 'rebuild from the session')
            : diff(actual.document, document);
        this.send(commands, document);
        if (reason !== 'refused') this.refusalsInARow = 0;
        return { reason, drift, commands: commands.length };
      } finally {
        this.reconciling = undefined;
        if (this.dirty) this.link.request();
      }
    };
    this.reconciling = run();
    return this.reconciling;
  }

  /** Checks the engine against what it was sent, and puts right any difference. For a timer. */
  check(): Promise<ReconcileResult> {
    return this.reconcile('check');
  }

  /** Empties the engine and sends the whole projection. */
  rebuild(): Promise<ReconcileResult> {
    return this.reconcile('rebuild');
  }

  /**
   * The engine refused a batch: it stopped at the refused command, so what it holds is
   * not what was sent. Reads back and puts it right, unless that keeps being refused.
   */
  batchRefused(error: unknown, batch: readonly Command[] = []): void {
    const text = error instanceof Error ? error.message : String(error);
    // The app says which command it refused. A clip's the first time: the readback's
    // difference sends everything again, in one batch, since the refusal may not have been
    // the clip's fault (its track missing, say). The same clip refused again straight after:
    // leave it out, so the rest goes through, until the session changes it or the next check.
    const refused = error instanceof CommandBatchError ? batch[error.failedAt] : undefined;
    if (refused !== undefined && (refused.type === 'clipAdd' || refused.type === 'clipSet')) {
      const id = refused.args.id;
      if (this.lastRefusedClip === id) {
        const clip = this.projectedClip(id);
        if (clip !== undefined) this.refusedClips.set(id, clip);
        if (!this.reportedRefusals.has(id)) {
          this.reportedRefusals.add(id);
          this.report('warning', `The engine refused clip ${id}, which is left out and listed as missing: ${text}`);
        }
      }
      this.lastRefusedClip = id;
      this.reconcile('refused').catch((e: unknown) =>
        this.report('error', `Reading the engine back failed: ${e instanceof Error ? e.message : String(e)}`),
      );
      return;
    }
    this.refusalsInARow += 1;
    if (this.refusalsInARow > MAX_REFUSALS_IN_A_ROW) {
      this.report(
        'error',
        `The engine refused ${this.refusalsInARow} batches in a row; waiting for the next check: ${text}`,
      );
      return;
    }
    this.report('warning', `The engine refused a batch, so the projector reads it back: ${text}`);
    this.reconcile('refused').catch((e: unknown) =>
      this.report('error', `Reading the engine back failed: ${e instanceof Error ? e.message : String(e)}`),
    );
  }

  status(): ProjectorStatus {
    const missing = [...new Set([...this.projectionMissing, ...this.unplayable])].sort();
    return {
      tracks: this.sent.tracks.length,
      clips: clipCount(this.sent),
      missing,
      batches: this.counts.batches,
      commands: this.counts.commands,
      checks: this.counts.checks,
      drifts: this.counts.drifts,
      lastDrift: this.lastDrift,
      engine: this.engineStats,
    };
  }

  /** What the engine was last told to hold. */
  get lastSent(): EngineDocument {
    return this.sent;
  }

  /** A clip as the session projects now, before any is left out. */
  private projectedClip(id: ClipId): EngineClip | undefined {
    if (this.view === undefined) return undefined;
    for (const track of project(this.view, this.resolve).document.tracks)
      for (const clip of track.clips) if (clip.id === id) return clip;
    return undefined;
  }

  private send(commands: readonly Command[], document: EngineDocument): void {
    this.sent = document;
    if (commands.length === 0) return;
    for (const command of commands) {
      this.link.push(command);
      this.sentTypes.add(command.type);
    }
    this.counts.batches += 1;
    this.counts.commands += commands.length;
  }
}

/** Whether a batch holds engine commands, as opposed to only probes. */
export const holdsEngineCommands = (batch: readonly Command[]): boolean => batch.some((c) => c.type !== 'probe');
