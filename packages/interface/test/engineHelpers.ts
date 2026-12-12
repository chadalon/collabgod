// SPDX-License-Identifier: GPL-3.0-or-later
//
// Random sessions and a fake engine for the engine projection's tests.

import { type Command, CommandBatchError } from '@collabgod/bridge';
import { type Change, type SampleRef, Session, type SessionView, trackPositionAt } from '@collabgod/session';
import { diff as diffFor, rebuildCommands } from '../src/engine/diff';
import { type EngineDocument, emptyDocument, project, type SampleResolver } from '../src/engine/document';
import type { EngineLink, Readback } from '../src/engine/projector';
import { applyCommands } from '../src/engine/reference';

/** A well-formed hash for sample `n`. */
export const hash = (n: number): string => n.toString(16).padStart(64, '0');
export const sample = (n: number): SampleRef => ({ fileHash: hash(n), name: `sample-${n}.wav` });

/** Samples 1 to 3 are on this machine, in a folder the examples call `${samples}`; the rest are not. */
export const SAMPLES = '${samples}/';
export const resolver: SampleResolver = (s) => {
  const n = parseInt(s.fileHash, 16);
  return n >= 1 && n <= 3 ? `${SAMPLES}${'abc'.charAt(n - 1)}.wav` : undefined;
};

/** A small deterministic random number generator, so generated examples stay the same. */
export class Random {
  private state: number;
  constructor(seed: number) {
    this.state = seed >>> 0 || 1;
  }
  next(): number {
    // xorshift32
    let x = this.state;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.state = x >>> 0;
    return this.state / 0x1_0000_0000;
  }
  int(n: number): number {
    return Math.floor(this.next() * n);
  }
  pick<T>(items: readonly T[]): T | undefined {
    return items.length === 0 ? undefined : items[this.int(items.length)];
  }
}

/**
 * One random edit of the kinds a person makes to tracks and audio clips, as a change.
 * Most apply; some are refused by the model, which is fine: the projection only sees
 * what applied.
 */
export function randomChange(view: SessionView, random: Random, n: number): Change {
  const tracks = view.trackOrder;
  const clips = [...view.clips.values()];
  const track = random.pick(tracks);
  const clip = random.pick(clips);
  const tick = (max: number): number => random.int(max);
  switch (tracks.length === 0 ? 0 : random.int(14)) {
    case 0:
    case 1:
      return {
        type: 'track.add',
        track: { id: `t${n}`, name: `Track ${n}`, position: trackPositionAt(view, random.int(tracks.length + 1)) },
      };
    case 2:
      return track === undefined
        ? { type: 'tempo.set', tempo: 100 }
        : { type: 'track.move', trackId: track, position: trackPositionAt(view, random.int(tracks.length), track) };
    case 3:
      return track === undefined || tracks.length < 3
        ? { type: 'tempo.set', tempo: 90 + random.int(60) }
        : { type: 'track.remove', trackId: track };
    case 4:
    case 5:
    case 6:
      return {
        type: 'clip.add',
        clip: {
          id: `c${n}`,
          trackId: track ?? 't',
          start: tick(20_000),
          length: 240 + tick(4000),
          offset: random.int(4) * 0.125,
          gain: 0,
          fadeIn: 0,
          fadeOut: 0,
          fadeInCurve: 0,
          fadeOutCurve: 0,
          // Samples 1 to 3 are here, 4 is missing.
          sample: sample(1 + random.int(4)),
        },
      };
    case 7:
      return clip === undefined
        ? { type: 'tempo.set', tempo: 120 }
        : { type: 'clip.move', clipId: clip.id, trackId: random.pick(tracks) ?? clip.trackId, start: tick(20_000) };
    case 8:
      return clip === undefined
        ? { type: 'tempo.set', tempo: 120 }
        : { type: 'clip.trim', clipId: clip.id, to: clip.offset + 0.05 + random.int(20) * 0.05 };
    case 9:
      return clip === undefined
        ? { type: 'tempo.set', tempo: 120 }
        : { type: 'clip.split', clipId: clip.id, newClipId: `c${n}`, at: 1 + tick(Math.max(1, clip.length - 1)) };
    case 10:
      return clip === undefined
        ? { type: 'tempo.set', tempo: 120 }
        : { type: 'clip.gain', clipId: clip.id, gain: -24 + random.int(30) };
    case 11:
      return clip === undefined
        ? { type: 'tempo.set', tempo: 120 }
        : {
            type: 'clip.fade',
            clipId: clip.id,
            fadeIn: tick(800),
            fadeOut: tick(800),
            fadeInCurve: random.int(9) / 4 - 1,
            fadeOutCurve: random.int(9) / 4 - 1,
          };
    case 12:
      return clip === undefined ? { type: 'tempo.set', tempo: 120 } : { type: 'clip.remove', clipId: clip.id };
    default:
      return { type: 'tempo.set', tempo: 60 + random.int(120) };
  }
}

/** Applies `count` random edits to `session`, calling `after` after each one that applied. */
export function randomEdits(
  session: Session,
  random: Random,
  count: number,
  after: (session: Session) => void = () => undefined,
  firstId = 1,
): void {
  for (let n = firstId; n < firstId + count; n += 1) {
    const result = session.apply({ id: `op${n}`, author: 'm1', change: randomChange(session, random, n) });
    if (result.applied) after(session);
  }
}

/** An engine that exists only in memory and follows the reference semantics. */
export class FakeEngine {
  document: EngineDocument = emptyDocument;
  /** Batches it received. */
  readonly batches: Command[][] = [];
  /** Set to lose the next batch's first command without saying so: drift. */
  loseNext = false;
  /** Whether a file can be read; one that cannot gives a silent clip, as in the app. */
  readable: (file: string) => boolean = () => true;

  /** Refuses a command the reference would carry out, with this reason; undefined lets it through. */
  refuse: (command: Command) => string | undefined = () => undefined;

  /**
   * Carries out a batch. Throws, as the bridge does, if a command is refused: a
   * CommandBatchError whose failedAt is that command's index in the batch.
   */
  apply(batch: readonly Command[]): void {
    this.batches.push([...batch]);
    const skipped = this.loseNext ? 1 : 0;
    const run = batch.slice(skipped);
    this.loseNext = false;
    const refusedAt = run.findIndex((c) => this.refuse(c) !== undefined);
    const outcome = applyCommands(this.document, refusedAt < 0 ? run : run.slice(0, refusedAt));
    this.document = outcome.document;
    if (outcome.error !== undefined)
      throw new CommandBatchError('commandBatch', outcome.error, skipped + (outcome.failedAt ?? 0));
    if (refusedAt >= 0) {
      const refused = run[refusedAt] as Command;
      throw new CommandBatchError('commandBatch', this.refuse(refused) ?? '', skipped + refusedAt);
    }
  }

  readback(): Readback {
    return {
      tracks: this.document.tracks.map((t) => ({
        id: t.id,
        clips: t.clips.map((c) => ({ ...c, playable: this.readable(c.file) })),
      })),
      timeline: { ...this.document.timeline },
      stats: {
        batches: this.batches.length,
        commands: this.batches.reduce((n, b) => n + b.length, 0),
        refused: 0,
        lastRefusal: '',
        apply: { samples: 0, medianMs: 0, p95Ms: 0, maxMs: 0 },
        rebuild: { samples: 0, medianMs: 0, p95Ms: 0, maxMs: 0 },
        fades: 0,
        fading: 0,
      },
    };
  }
}

/**
 * A link to a fake engine through a queue like the page's: commands wait for `frame`,
 * which calls the producer and sends one batch, as CommandQueue does on an animation frame.
 */
export class FakeLink implements EngineLink {
  readonly engine = new FakeEngine();
  produce: () => void = () => undefined;
  onRefused: (error: unknown, batch: readonly Command[]) => void = () => undefined;
  private queued: Command[] = [];
  requested = false;

  push(command: Command): void {
    this.queued.push(command);
    this.requested = true;
  }
  request(): void {
    this.requested = true;
  }
  flush(): void {
    this.requested = false;
    this.produce();
    this.requested = false;
    if (this.queued.length === 0) return;
    const batch = this.queued;
    this.queued = [];
    try {
      this.engine.apply(batch);
    } catch (e) {
      this.onRefused(e, batch);
    }
  }
  /** A display frame: sends the batch if one was asked for. */
  frame(): void {
    if (this.requested) this.flush();
  }
  readback(): Promise<Readback> {
    return Promise.resolve(this.engine.readback());
  }
}

// ---------------------------------------------------------------------------- examples

/** The environment, without Node's types: the page's tests are type-checked as a browser's. */
export const env: Record<string, string | undefined> =
  (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};

/** Multiplies the property tests' random cases, as in the session model's tests. */
export const FC_SCALE = Number(env['FC_SCALE'] ?? 1);

/** The examples both sides run: the reference here, Tracktion in the app (`--projection-test`). */
const exampleFiles = import.meta.glob('../../../app/test/projection/*.json', {
  query: '?raw',
  import: 'default',
  eager: true,
});

/** Each example's text, by file name. */
export const exampleTexts = new Map(
  Object.entries(exampleFiles).map(([path, text]) => [path.slice(path.lastIndexOf('/') + 1), text]),
);

export interface Example {
  readonly name: string;
  readonly description: string;
  readonly commands?: Command[];
  readonly failedAt?: number;
  readonly setup?: Command[];
  readonly refusals?: { readonly what: string; readonly commands: Command[] }[];
  readonly batches?: Command[][];
  readonly rebuild?: Command[];
  readonly readback: EngineDocument;
  /** How far a clip's fades let it through at a time on the timeline: `fadeLevel` in the reference. */
  readonly levels?: { readonly clip: string; readonly at: number; readonly level: number }[];
}

export function readExamples(): Example[] {
  return [...exampleTexts.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([name, text]) => ({ name, ...(JSON.parse(text) as Omit<Example, 'name'>) }));
}

/** Writes an example file, for UPDATE_EXAMPLES=1. Node only. */
export async function writeExample(name: string, text: string): Promise<void> {
  // A name the type checker cannot resolve, since the page's tests are checked without Node's types.
  const module = 'node:fs';
  const fs = (await import(/* @vite-ignore */ module)) as {
    writeFileSync: (file: URL, text: string) => void;
  };
  fs.writeFileSync(new URL(`../../../app/test/projection/${name}`, import.meta.url), text);
}

/** The seed and size of the generated example, `07-random-edits.json`. */
export const RANDOM_EXAMPLE = { file: '07-random-edits.json', seed: 2911, edits: 150 } as const;

/** Builds the generated example: random edits sent batch by batch, and the same end state rebuilt. */
export function randomExample(): Omit<Example, 'name'> {
  const random = new Random(RANDOM_EXAMPLE.seed);
  const session = Session.empty('example');
  const batches: Command[][] = [];
  let sent = emptyDocument;
  randomEdits(session, random, RANDOM_EXAMPLE.edits, (s) => {
    const { document } = projectFor(s);
    const batch = diffFor(sent, document);
    if (batch.length > 0) batches.push(batch);
    sent = document;
  });
  return {
    description: `Generated by packages/interface/test/engine.test.ts (seed ${RANDOM_EXAMPLE.seed}): ${RANDOM_EXAMPLE.edits} random edits to tracks and clips, each sent as the batch the projector would send, then the same session rebuilt from nothing. Both must read back the same. Regenerate with UPDATE_EXAMPLES=1 npm test -w @collabgod/interface`,
    batches,
    rebuild: rebuildFor(sent),
    readback: sent,
  };
}

const projectFor = (view: SessionView) => project(view, resolver);
const rebuildFor = (document: EngineDocument) => rebuildCommands(document, 'rebuild from the session');
