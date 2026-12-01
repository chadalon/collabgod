// SPDX-License-Identifier: GPL-3.0-or-later
//
// Made-up audio for the timeline benchmark: the same sounds every run, from a seed, so
// waveforms look like music and a run can be repeated. It never reaches the engine and
// is never saved: the benchmark's session exists only in the page.
//
// Each sample gets a made-up file hash, so it is named the way a real one is (ADR-0008).
// The audio is generated in the peak worker, which builds its peaks from it.

import type { SampleRef } from '@collabgod/session';

export type GeneratedKind = 'drums' | 'bass' | 'pad' | 'percussion' | 'vocal';

export const generatedKinds: readonly GeneratedKind[] = ['drums', 'bass', 'pad', 'percussion', 'vocal'];

export interface GeneratedSpec {
  readonly kind: GeneratedKind;
  readonly seed: number;
  readonly seconds: number;
  readonly sampleRate: number;
  /** Beats per minute the sound is made at. */
  readonly tempo: number;
}

/** A small, fast generator of numbers in [0, 1) from a seed (mulberry32). */
export function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 64 lowercase hex digits from a seed: the shape of a SHA-256, made up. */
export function madeUpHash(seed: number): string {
  const next = random(seed ^ 0x5eed);
  let hex = '';
  while (hex.length < 64)
    hex += Math.floor(next() * 0x100000000)
      .toString(16)
      .padStart(8, '0');
  return hex.slice(0, 64);
}

/** One channel of audio for a spec. */
export function generateAudio(spec: GeneratedSpec): Float32Array {
  const frames = Math.max(1, Math.round(spec.seconds * spec.sampleRate));
  const out = new Float32Array(frames);
  const next = random(spec.seed);
  const beat = (60 / spec.tempo) * spec.sampleRate;
  const rate = spec.sampleRate;
  const tone = 40 + next() * 80;

  for (let i = 0; i < frames; i++) {
    const t = i / rate;
    const inBeat = (i % beat) / beat;
    const noise = next() * 2 - 1;
    let v: number;
    switch (spec.kind) {
      case 'drums': {
        // A kick on every beat and a snare on the off-beats.
        const kick = Math.exp(-inBeat * 18) * Math.sin(2 * Math.PI * tone * t * (1 + Math.exp(-inBeat * 30)));
        const half = ((i + beat / 2) % beat) / beat;
        const snare = Math.floor(i / beat) % 2 === 1 ? Math.exp(-half * 25) * noise * 0.6 : 0;
        v = kick * 0.9 + snare;
        break;
      }
      case 'bass': {
        const note = Math.floor(i / (beat * 2)) % 4;
        const f = tone * ([1, 1.5, 1.25, 0.75][note] ?? 1);
        v = Math.sin(2 * Math.PI * f * t) * (0.5 + 0.3 * Math.exp(-((i % (beat * 2)) / beat) * 3));
        break;
      }
      case 'pad': {
        const swell = 0.5 - 0.5 * Math.cos((2 * Math.PI * t) / Math.max(1, spec.seconds));
        v = swell * (0.4 * Math.sin(2 * Math.PI * tone * 2 * t) + 0.25 * noise);
        break;
      }
      case 'percussion': {
        const sixteenth = (i % (beat / 4)) / (beat / 4);
        v = Math.exp(-sixteenth * 40) * noise * (Math.floor(i / (beat / 4)) % 3 === 0 ? 0.8 : 0.35);
        break;
      }
      case 'vocal': {
        const phrase = Math.max(0, Math.sin((2 * Math.PI * t) / (spec.seconds / 3)));
        const syllable = 0.5 + 0.5 * Math.sin(2 * Math.PI * 4 * t);
        v = phrase * syllable * (0.5 * Math.sin(2 * Math.PI * tone * 4 * t) + 0.3 * noise);
        break;
      }
    }
    out[i] = Math.max(-1, Math.min(1, v));
  }
  return out;
}

const names: Record<GeneratedKind, readonly string[]> = {
  drums: ['Drum loop', 'Break', 'Kit groove'],
  bass: ['Bass line', 'Sub bass', 'Bass riff'],
  pad: ['Pad', 'Strings', 'Texture'],
  percussion: ['Shaker', 'Hats', 'Perc loop'],
  vocal: ['Vocal chop', 'Vox phrase', 'Ad lib'],
};

/** The benchmark's samples: each one's reference, as a clip names it, and how to make its audio. */
export class GeneratedSamples {
  private readonly specs = new Map<string, GeneratedSpec>();

  /** Makes a sample. The same spec always gives the same reference. */
  add(spec: GeneratedSpec): SampleRef {
    const fileHash = madeUpHash(spec.seed);
    this.specs.set(fileHash, spec);
    const list = names[spec.kind];
    const name = `${list[spec.seed % list.length] ?? spec.kind} ${String((spec.seed % 97) + 1).padStart(2, '0')}.wav`;
    return { fileHash, name };
  }

  /** The spec for a reference made here, or undefined for any other. */
  spec(sample: SampleRef): GeneratedSpec | undefined {
    return this.specs.get(sample.fileHash);
  }

  get size(): number {
    return this.specs.size;
  }
}
