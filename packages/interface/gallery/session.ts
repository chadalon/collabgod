// SPDX-License-Identifier: GPL-3.0-or-later
//
// The gallery's sample session: six tracks whose clips show every state the timeline
// draws (normal, selected with its handles, fades, a gain below 0 dB, a clip too narrow
// for its name strip, back to back, missing, loading and unreadable), and a peak source
// that makes up their audio. It is the same every time, so screenshots can be compared.
// Pure: no DOM, so `test/gallery.test.ts` checks it covers every state.

import { type Change, type Clip, Session, trackPositionAt } from '@collabgod/session';
import { random } from '../src/timeline/generated';
import type { PeakSource } from '../src/timeline/peakCache';
import { buildPeaks } from '../src/timeline/peaks';

/** What a clip's sample does when its peaks are asked for. */
export type SampleState = 'ready' | 'missing' | 'loading' | 'unreadable';

type Sound = 'drums' | 'bass' | 'keys' | 'vox' | 'pad' | 'riser' | 'down';

interface SampleSpec {
  readonly name: string;
  readonly sound: Sound;
  readonly beats: number;
  readonly state: SampleState;
}

interface ClipSpec {
  readonly id: string;
  readonly row: number;
  readonly sample: string;
  /** Bars from 1, as the ruler counts them. */
  readonly bar: number;
  readonly bars: number;
  readonly fadeIn?: number;
  readonly fadeOut?: number;
  readonly fadeInCurve?: number;
  readonly fadeOutCurve?: number;
  readonly gain?: number;
}

const TEMPO = 124;
const BEAT = 960;
const BAR = 4 * BEAT;
const RATE = 22050;

const tracks = ['Drums', 'Bass', 'Keys', 'Vox chop', 'Pad', 'FX'] as const;

const samples: Readonly<Record<string, SampleSpec>> = {
  drumsA: { name: 'Drums loop A.wav', sound: 'drums', beats: 16, state: 'ready' },
  fill: { name: 'Fill.wav', sound: 'drums', beats: 4, state: 'ready' },
  drumsB: { name: 'Drums loop B.wav', sound: 'drums', beats: 16, state: 'ready' },
  rimshot: { name: 'Rimshot fill.wav', sound: 'drums', beats: 8, state: 'missing' },
  bass: { name: 'Sub bass.wav', sound: 'bass', beats: 32, state: 'ready' },
  keys: { name: 'Rhodes chords.wav', sound: 'keys', beats: 24, state: 'ready' },
  vox1: { name: 'Vox chop 01.wav', sound: 'vox', beats: 8, state: 'ready' },
  vox2: { name: 'Vox chop 02.wav', sound: 'vox', beats: 8, state: 'ready' },
  pad: { name: 'Warm pad.wav', sound: 'pad', beats: 32, state: 'ready' },
  down: { name: 'Downlifter.wav', sound: 'down', beats: 8, state: 'ready' },
  riser: { name: 'Riser 8 bar.wav', sound: 'riser', beats: 16, state: 'ready' },
  impact: { name: 'Impact.wav', sound: 'down', beats: 6, state: 'loading' },
  broken: { name: 'Unreadable.wav', sound: 'down', beats: 6, state: 'unreadable' },
};

const clips: readonly ClipSpec[] = [
  { id: 'drums-1', row: 0, sample: 'drumsA', bar: 1, bars: 4 },
  { id: 'drums-2', row: 0, sample: 'drumsA', bar: 5, bars: 4 },
  { id: 'fill', row: 0, sample: 'fill', bar: 9, bars: 1 },
  { id: 'drums-3', row: 0, sample: 'drumsB', bar: 10, bars: 4 },
  { id: 'missing', row: 0, sample: 'rimshot', bar: 14, bars: 2 },
  { id: 'bass-1', row: 1, sample: 'bass', bar: 1, bars: 8 },
  { id: 'bass-2', row: 1, sample: 'bass', bar: 9, bars: 4 },
  { id: 'narrow', row: 1, sample: 'bass', bar: 13.25, bars: 0.125 },
  { id: 'bass-3', row: 1, sample: 'bass', bar: 13.75, bars: 3 },
  {
    id: 'selected',
    row: 2,
    sample: 'keys',
    bar: 3,
    bars: 6,
    fadeIn: 1.5 * BAR,
    fadeOut: BAR,
    fadeInCurve: 0.5,
    gain: -1.5,
  },
  { id: 'keys-2', row: 2, sample: 'keys', bar: 11, bars: 4, fadeOut: 2 * BEAT, fadeOutCurve: -0.6 },
  { id: 'vox-1', row: 3, sample: 'vox1', bar: 5, bars: 2 },
  { id: 'vox-2', row: 3, sample: 'vox2', bar: 10.5, bars: 2 },
  { id: 'vox-3', row: 3, sample: 'vox1', bar: 12.5, bars: 2, gain: -9 },
  { id: 'pad-1', row: 4, sample: 'pad', bar: 1, bars: 8, fadeIn: 2 * BAR },
  { id: 'pad-2', row: 4, sample: 'pad', bar: 9, bars: 8, fadeOut: 3 * BAR, fadeOutCurve: 0.7 },
  { id: 'down', row: 5, sample: 'down', bar: 1, bars: 2 },
  { id: 'riser', row: 5, sample: 'riser', bar: 9, bars: 4 },
  { id: 'loading', row: 5, sample: 'impact', bar: 13, bars: 1.5 },
  { id: 'unreadable', row: 5, sample: 'broken', bar: 14.75, bars: 1.5 },
];

/** The ids of the clips that show a state, for the gallery to point at. */
export const galleryClips = {
  selected: 'selected',
  missing: 'missing',
  loading: 'loading',
  unreadable: 'unreadable',
  narrow: 'narrow',
} as const;

/** Where the gallery puts the loop and the playhead, in ticks. */
export const galleryLoop = { start: 4 * BAR, end: 8 * BAR } as const;
export const galleryPlayhead = 6.3 * BAR;
export const galleryBar = BAR;

export interface GallerySession {
  readonly session: Session;
  /** Peaks for each sample by its state: made-up audio, nothing, never, or a failure. */
  readonly peaks: PeakSource;
  /** How long each clip's file is, for the clip editor's trims. */
  readonly seconds: (clip: Clip) => number | undefined;
  /** What each sample does when asked for, by file hash. */
  readonly states: ReadonlyMap<string, SampleState>;
}

/** A made-up file hash for a sample's key: the shape of a SHA-256. */
function hashOf(key: string): string {
  let h = 0;
  for (const c of key) h = (Math.imul(h, 31) + c.charCodeAt(0)) >>> 0;
  const next = random(h);
  let hex = '';
  while (hex.length < 64)
    hex += Math.floor(next() * 0x100000000)
      .toString(16)
      .padStart(8, '0');
  return hex.slice(0, 64);
}

/** One channel of made-up audio that looks like its sound. */
export function synth(sound: Sound, beats: number, seed: number): Float32Array {
  const beatSeconds = 60 / TEMPO;
  const frames = Math.round(beats * beatSeconds * RATE);
  const out = new Float32Array(frames);
  const next = random(seed);
  for (let i = 0; i < frames; i++) {
    const t = i / RATE;
    const b = t / beatSeconds;
    const k = b % 1;
    let a: number;
    switch (sound) {
      case 'drums':
        a = Math.max(
          0.95 * Math.exp(-k * 8),
          Math.floor(b) % 2 === 1 ? 0.7 * Math.exp(-k * 5) : 0,
          0.25 * Math.exp(-((b * 2) % 1) * 12),
        );
        break;
      case 'bass':
        a = 0.4 + 0.3 * Math.exp(-((b * 2) % 1) * 3.5);
        break;
      case 'keys': {
        const c = b % 4;
        a = Math.min(1, 0.16 + 0.58 * Math.exp(-c * 0.6) + (c >= 2 ? 0.28 * Math.exp(-(c - 2) * 1.1) : 0));
        break;
      }
      case 'vox':
        a =
          Math.floor(b * 2) % 3 === 2
            ? 0.03
            : 0.85 * Math.pow(Math.sin(Math.PI * Math.min(1, ((b * 2) % 1) * 1.25)), 0.6);
        break;
      case 'pad':
        a = 0.36 + 0.14 * Math.sin(b * 0.45) + 0.08 * Math.sin(b * 1.7);
        break;
      case 'riser':
        a = 0.06 + 0.88 * Math.pow(b / beats, 2.1);
        break;
      case 'down':
        a = Math.max(0.04, 0.92 * Math.exp(-(b / beats) * 3.2));
        break;
    }
    out[i] = a * (0.6 * Math.sin(2 * Math.PI * 110 * t) + 0.4 * (next() * 2 - 1));
  }
  return out;
}

/** The gallery's session and where its peaks come from. */
export function gallerySession(): GallerySession {
  const session = Session.empty('gallery');
  let n = 0;
  const apply = (change: Change): void => {
    const result = session.apply({ id: `gallery:${n++}`, author: 'gallery', change });
    if (!result.applied) throw new Error(`the gallery's session refused ${change.type}: ${result.reason}`);
  };
  apply({ type: 'tempo.set', tempo: TEMPO });
  tracks.forEach((name, i) => {
    apply({ type: 'track.add', track: { id: `track-${i}`, name, position: trackPositionAt(session, i) } });
  });

  const states = new Map<string, SampleState>();
  const specs = new Map<string, { spec: SampleSpec; seed: number }>();
  let seed = 1;
  for (const [key, spec] of Object.entries(samples)) {
    const hash = hashOf(key);
    states.set(hash, spec.state);
    specs.set(hash, { spec, seed: seed++ });
  }
  for (const c of clips) {
    const spec = samples[c.sample];
    if (spec === undefined) throw new Error(`no sample ${c.sample}`);
    apply({
      type: 'clip.add',
      clip: {
        id: c.id,
        trackId: `track-${c.row}`,
        start: Math.round((c.bar - 1) * BAR),
        length: Math.round(c.bars * BAR),
        offset: 0,
        gain: c.gain ?? 0,
        fadeIn: c.fadeIn ?? 0,
        fadeOut: c.fadeOut ?? 0,
        fadeInCurve: c.fadeInCurve ?? 0,
        fadeOutCurve: c.fadeOutCurve ?? 0,
        sample: { fileHash: hashOf(c.sample), name: spec.name },
      },
    });
  }

  const peaks: PeakSource = {
    load: (sample) => {
      const entry = specs.get(sample.fileHash);
      if (entry === undefined) return Promise.resolve(null);
      switch (entry.spec.state) {
        case 'missing':
          return Promise.resolve(null);
        case 'loading':
          return new Promise(() => undefined);
        case 'unreadable':
          return Promise.reject(new Error(`${entry.spec.name} could not be read (the gallery's made-up failure)`));
        case 'ready':
          // After the current task, as peaks from the worker arrive after the first frame.
          return new Promise((resolve) =>
            setTimeout(() => resolve(buildPeaks([synth(entry.spec.sound, entry.spec.beats, entry.seed)], RATE)), 0),
          );
      }
    },
  };
  const seconds = (clip: Clip): number | undefined => {
    const entry = specs.get(clip.sample.fileHash);
    return entry === undefined ? undefined : (entry.spec.beats * 60) / TEMPO;
  };
  return { session, peaks, seconds, states };
}
