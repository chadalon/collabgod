// SPDX-License-Identifier: GPL-3.0-or-later
//
// Where the timeline gets waveform peaks, and the cache that keeps them. A sample is
// known by its file hash (ADR-0008), so two clips of one sample, or one sample in two
// projects, share one entry and are built once.
//
// A `PeakSource` answers for one sample: its peaks, or null when the sample is not on
// this machine. The app's source (`appSource`, #32) finds the file through the open
// project's sample locations and has the app read its finest peaks; the coarser levels
// are built in the peak worker. The benchmark adds made-up audio (`generatedSource`).
// A clip whose sample is missing is drawn as a placeholder, never left out
// (engine-projection finding 9).

import type { SampleRef } from '@collabgod/session';
import type { GeneratedSamples } from './generated';
import type { PeakComputer } from './peakWorker';
import { FRAMES_PER_PEAK, type PeakPyramid } from './peaks';

export interface PeakSource {
  /** The sample's peaks, or null if the sample is not on this machine. May reject when it is but cannot be read. */
  load(sample: SampleRef): Promise<PeakPyramid | null>;
}

/** Finds no sample: for a page with no app behind it, such as the tests'. */
export const noLocalSamples: PeakSource = { load: () => Promise.resolve(null) };

/** A sample's finest peaks as the app reads them from its file (the bridge's `samplePeaks`). */
export interface Level0Peaks {
  readonly sampleRate: number;
  readonly frames: number;
  readonly framesPerPeak: number;
  /** Low and high byte of each peak, base64. */
  readonly peaks: string;
}

/**
 * Samples on this machine: `find` gives the file behind a sample, or undefined if it is not
 * here; `read` has the app decode it into its finest peaks, and `computer` builds the rest of
 * the pyramid from them, in the peak worker.
 */
export function appSource(
  find: (sample: SampleRef) => string | undefined,
  read: (path: string, framesPerPeak: number) => Promise<Level0Peaks>,
  computer: PeakComputer,
): PeakSource {
  return {
    load: async (sample) => {
      const path = find(sample);
      if (path === undefined) return null;
      const level0 = await read(path, FRAMES_PER_PEAK);
      return computer.compute({
        kind: 'level0',
        base64: level0.peaks,
        sampleRate: level0.sampleRate,
        frames: level0.frames,
        framesPerPeak: level0.framesPerPeak,
      });
    },
  };
}

/** Made-up samples from `samples`, built by `computer`; anything else goes to `otherwise`. */
export function generatedSource(samples: GeneratedSamples, computer: PeakComputer, otherwise: PeakSource): PeakSource {
  return {
    load: (sample) => {
      const spec = samples.spec(sample);
      return spec === undefined ? otherwise.load(sample) : computer.compute({ kind: 'generated', spec });
    },
  };
}

export type PeakState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready'; readonly pyramid: PeakPyramid }
  /** Not on this machine: drawn as a placeholder. */
  | { readonly kind: 'missing' }
  /** On this machine but could not be read; drawn without a waveform. */
  | { readonly kind: 'unavailable'; readonly reason: string };

interface Entry {
  state: PeakState;
  /** The use this entry was last asked for in; see `beginUse`. */
  lastUse: number;
}

export interface PeakCacheOptions {
  /** Peaks kept for samples no clip on screen uses, at most this many bytes. 64 MB by default. */
  readonly budgetBytes?: number;
  /** A load finished, so what is drawn may change. */
  readonly onChange?: () => void;
  readonly onError?: (message: string) => void;
}

const LOADING: PeakState = Object.freeze({ kind: 'loading' });
const MISSING: PeakState = Object.freeze({ kind: 'missing' });

export class PeakCache {
  private readonly entries = new Map<string, Entry>();
  private use = 0;
  private bytesHeld = 0;
  private readonly budget: number;

  constructor(
    private source: PeakSource,
    private readonly options: PeakCacheOptions = {},
  ) {
    this.budget = options.budgetBytes ?? 64 * 1024 * 1024;
  }

  /** Bytes of peaks held now. */
  get bytes(): number {
    return this.bytesHeld;
  }

  get size(): number {
    return this.entries.size;
  }

  /**
   * Starts a new use: whoever reads the cache (the timeline, laying out its clips) calls
   * this first, then `get` for every sample it draws, then `endUse`. Entries not asked
   * for in the latest use are the ones that may be dropped to stay within the budget.
   */
  beginUse(): void {
    this.use += 1;
  }

  /** Ends a use: drops what it did not ask for, if the cache is over its budget. */
  endUse(): void {
    this.trim();
  }

  /** What is known about a sample's peaks now. Starts loading them the first time it is asked. */
  get(sample: SampleRef): PeakState {
    const key = sample.fileHash;
    const known = this.entries.get(key);
    if (known !== undefined) {
      known.lastUse = this.use;
      return known.state;
    }
    const entry: Entry = { state: LOADING, lastUse: this.use };
    this.entries.set(key, entry);
    this.source.load(sample).then(
      (pyramid) => this.settle(key, entry, pyramid === null ? MISSING : { kind: 'ready', pyramid }),
      (e: unknown) => {
        const reason = e instanceof Error ? e.message : String(e);
        this.options.onError?.(`Peaks for ${sample.name}: ${reason}`);
        this.settle(key, entry, { kind: 'unavailable', reason });
      },
    );
    return entry.state;
  }

  /** Forgets a sample, so the next `get` asks the source again: for when a missing sample arrives. */
  forget(fileHash: string): void {
    const entry = this.entries.get(fileHash);
    if (entry === undefined) return;
    this.bytesHeld -= bytesOf(entry.state);
    this.entries.delete(fileHash);
    this.options.onChange?.();
  }

  /**
   * Uses another source from now on, and forgets every sample it was missing, could not
   * read, or is still loading: an answer from the old source arriving later is ignored.
   */
  setSource(source: PeakSource): void {
    this.source = source;
    for (const [key, entry] of this.entries) {
      if (entry.state.kind !== 'ready') this.entries.delete(key);
    }
    this.options.onChange?.();
  }

  private settle(key: string, entry: Entry, state: PeakState): void {
    // Forgotten while it loaded: the answer belongs to nobody.
    if (this.entries.get(key) !== entry) return;
    entry.state = state;
    this.bytesHeld += bytesOf(state);
    this.trim();
    this.options.onChange?.();
  }

  /** Drops the peaks used longest ago, never any asked for in the current use, until within the budget. */
  private trim(): void {
    if (this.bytesHeld <= this.budget) return;
    const idle = [...this.entries].filter(([, e]) => e.lastUse < this.use && e.state.kind === 'ready');
    idle.sort((a, b) => a[1].lastUse - b[1].lastUse);
    for (const [key, entry] of idle) {
      if (this.bytesHeld <= this.budget) break;
      this.bytesHeld -= bytesOf(entry.state);
      this.entries.delete(key);
    }
  }
}

function bytesOf(state: PeakState): number {
  return state.kind === 'ready' ? state.pyramid.data.byteLength : 0;
}
