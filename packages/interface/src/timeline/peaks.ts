// SPDX-License-Identifier: GPL-3.0-or-later
//
// Waveform peaks with levels of detail. Level 0 holds the lowest and highest sample of
// every `framesPerPeak` frames, over all channels; each level above halves the one
// below, up to a single peak for the whole file. A waveform at any zoom then reads at
// most three peaks per pixel column, so drawing costs the same however long the file is.
//
// Values are kept as bytes, 0 for -1 and 255 for +1, so a pyramid uploads straight into
// an RG8 texture: one texel per peak, the low in red and the high in green. Lows are
// rounded down and highs up, so a quantised peak never looks quieter than the audio.
//
// `peakAt` reads a pyramid exactly as the clip shader does (`shaders.ts`, "timeline:
// clips"), so tests can check what the shader will draw.
//
// Built in a Web Worker (`peakWorker.ts`), never on the page's main thread.

/** Frames per level-0 peak: about 5.8 ms at 44.1 kHz. */
export const FRAMES_PER_PEAK = 256;

export interface PeakPyramid {
  readonly sampleRate: number;
  /** The audio's length in frames. */
  readonly frames: number;
  readonly framesPerPeak: number;
  /** Peaks in each level, level 0 first. The last level has one. */
  readonly counts: readonly number[];
  /** Every level's peaks in order, two bytes each: low, then high. */
  readonly data: Uint8Array;
}

/** A sample value in -1 to 1 as a byte, rounded down. */
export function quantiseLow(v: number): number {
  return Math.min(255, Math.max(0, Math.floor((clampUnit(v) + 1) * 127.5)));
}

/** A sample value in -1 to 1 as a byte, rounded up. */
export function quantiseHigh(v: number): number {
  return Math.min(255, Math.max(0, Math.ceil((clampUnit(v) + 1) * 127.5)));
}

/** A byte back to -1 to 1. */
export function dequantise(q: number): number {
  return q / 127.5 - 1;
}

/** Peaks in the level above one of `count`. */
const half = (count: number): number => Math.ceil(count / 2);

/** How many peaks each level of a file of `frames` frames holds. */
export function levelCounts(frames: number, framesPerPeak = FRAMES_PER_PEAK): number[] {
  const counts = [Math.max(1, Math.ceil(frames / framesPerPeak))];
  while ((counts[counts.length - 1] ?? 1) > 1) counts.push(half(counts[counts.length - 1] ?? 1));
  return counts;
}

/** Builds the pyramid of one file's audio, as planar channels of equal length. */
export function buildPeaks(
  channels: readonly Float32Array[],
  sampleRate: number,
  framesPerPeak = FRAMES_PER_PEAK,
): PeakPyramid {
  if (!(sampleRate > 0) || !Number.isFinite(sampleRate)) throw new Error('the sample rate must be above zero');
  if (!Number.isInteger(framesPerPeak) || framesPerPeak < 1) throw new Error('framesPerPeak must be a whole number');
  const frames = channels.reduce((n, c) => Math.max(n, c.length), 0);
  const counts = levelCounts(frames, framesPerPeak);
  const total = counts.reduce((a, b) => a + b, 0);
  const data = new Uint8Array(total * 2);

  const level0 = counts[0] ?? 1;
  for (let p = 0; p < level0; p++) {
    const from = p * framesPerPeak;
    const to = Math.min(frames, from + framesPerPeak);
    let low = Number.POSITIVE_INFINITY;
    let high = Number.NEGATIVE_INFINITY;
    for (const channel of channels) {
      const end = Math.min(to, channel.length);
      for (let i = from; i < end; i++) {
        const v = channel[i] ?? 0;
        if (v < low) low = v;
        if (v > high) high = v;
      }
    }
    if (low > high) low = high = 0; // silence past the end of a short channel, or no audio at all
    data[p * 2] = quantiseLow(low);
    data[p * 2 + 1] = quantiseHigh(high);
  }

  fillUpperLevels(data, counts);
  return { sampleRate, frames, framesPerPeak, counts, data };
}

/**
 * The pyramid over level-0 peaks someone else worked out: the app, which decodes a sample's
 * file and sends its finest peaks (`samplePeaks`, #32), quantised as `buildPeaks` does.
 */
export function pyramidFromLevel0(
  level0: Uint8Array,
  sampleRate: number,
  frames: number,
  framesPerPeak: number,
): PeakPyramid {
  if (!(sampleRate > 0) || !Number.isFinite(sampleRate)) throw new Error('the sample rate must be above zero');
  if (!Number.isInteger(framesPerPeak) || framesPerPeak < 1) throw new Error('framesPerPeak must be a whole number');
  if (!Number.isInteger(frames) || frames < 0) throw new Error('frames must be a whole number');
  const counts = levelCounts(frames, framesPerPeak);
  const first = counts[0] ?? 1;
  if (level0.length !== first * 2) {
    throw new Error(`level 0 holds ${level0.length / 2} peaks, not the ${first} that ${frames} frames make`);
  }
  const data = new Uint8Array(counts.reduce((a, b) => a + b, 0) * 2);
  data.set(level0);
  fillUpperLevels(data, counts);
  return { sampleRate, frames, framesPerPeak, counts, data };
}

/** Builds each level above 0 from the one below it, in place. */
function fillUpperLevels(data: Uint8Array, counts: readonly number[]): void {
  let below = 0;
  let at = counts[0] ?? 1;
  for (let level = 1; level < counts.length; level++) {
    const count = counts[level] ?? 1;
    const belowCount = counts[level - 1] ?? 1;
    for (let p = 0; p < count; p++) {
      const a = below + p * 2;
      const b = Math.min(below + belowCount - 1, a + 1);
      data[(at + p) * 2] = Math.min(data[a * 2] ?? 0, data[b * 2] ?? 0);
      data[(at + p) * 2 + 1] = Math.max(data[a * 2 + 1] ?? 0, data[b * 2 + 1] ?? 0);
    }
    below = at;
    at += count;
  }
}

/** Where level `level` starts in `data`, in peaks. */
export function levelStart(pyramid: Pick<PeakPyramid, 'counts'>, level: number): number {
  let start = 0;
  for (let l = 0; l < level; l++) start += pyramid.counts[l] ?? 0;
  return start;
}

/** Seconds of audio in one level-0 peak. */
export function secondsPerPeak(pyramid: Pick<PeakPyramid, 'framesPerPeak' | 'sampleRate'>): number {
  return pyramid.framesPerPeak / pyramid.sampleRate;
}

/** The level to read for a pixel `span` level-0 peaks wide: the finest whose peaks are at least that wide. */
export function levelFor(levels: number, span: number): number {
  const level = Math.floor(Math.log2(Math.max(1, span)));
  return Math.min(levels - 1, Math.max(0, level));
}

/**
 * The low and high of the audio a pixel column shows: the column is centred on
 * `centreSec` seconds into the file and `spanSec` wide. Undefined outside the file. The
 * clip shader does the same arithmetic.
 */
export function peakAt(
  pyramid: PeakPyramid,
  centreSec: number,
  spanSec: number,
): { readonly low: number; readonly high: number } | undefined {
  const perPeak = secondsPerPeak(pyramid);
  const centre = centreSec / perPeak;
  const span = Math.max(spanSec / perPeak, 1e-6);
  const level0 = pyramid.counts[0] ?? 0;
  if (centre + span / 2 < 0 || centre - span / 2 >= level0) return undefined;
  const level = levelFor(pyramid.counts.length, span);
  const scale = 2 ** level;
  const count = pyramid.counts[level] ?? 1;
  const start = levelStart(pyramid, level);
  const first = Math.max(0, Math.floor((centre - span / 2) / scale));
  const last = Math.min(count - 1, Math.floor((centre + span / 2) / scale), first + 2);
  let low = 255;
  let high = 0;
  for (let i = first; i <= last; i++) {
    low = Math.min(low, pyramid.data[(start + i) * 2] ?? 255);
    high = Math.max(high, pyramid.data[(start + i) * 2 + 1] ?? 0);
  }
  return { low: dequantise(low), high: dequantise(high) };
}

function clampUnit(v: number): number {
  return Number.isFinite(v) ? Math.min(1, Math.max(-1, v)) : 0;
}
