// SPDX-License-Identifier: GPL-3.0-or-later
//
// The engine document: what the engine should hold, in the engine's own terms (#29,
// ADR-0023).
//
// `project` is a pure function from the session to this document, and the only code
// that knows how the model maps onto the engine: ticks become seconds at the project's
// tempo, fades become what `effectiveFades` says should sound, each with its curve
// (#198), and each sample becomes
// a file on this machine. A clip whose sample is not on this machine is left out and
// listed as missing (engine-projection finding 9). Everything after it, the diff, the
// commands and the readback, works on documents and knows nothing of the model.
//
// The engine reports what it holds in the same shape (`engineReadback`), so "has the
// engine drifted from the model?" is a comparison of two documents. Nothing flows from
// the engine into the model: a readback is only ever used to find out what to send.
//
// Pure: no browser, bridge or engine calls, so it runs in a test as it runs in the page.

import type { ClipAddCommand, EngineReadback, Infer, TimelineSetCommand } from '@collabgod/bridge';
import {
  type ClipId,
  DEFAULT_TEMPO,
  DEFAULT_TIME_SIGNATURE,
  effectiveFades,
  type SampleRef,
  type SessionView,
  ticksToSeconds,
  type TrackId,
} from '@collabgod/session';

/** A clip as the engine should hold it: seconds, decibels and a file on this machine. */
export type EngineClip = Infer<typeof ClipAddCommand>;

export interface EngineTrack {
  readonly id: TrackId;
  /** Sorted by id, as the engine reports them. */
  readonly clips: readonly EngineClip[];
}

/** The project's one tempo and time signature (DAW-5), which the metronome follows. */
export type EngineTimeline = Infer<typeof TimelineSetCommand>;

export interface EngineDocument {
  /** In the order the engine holds them. */
  readonly tracks: readonly EngineTrack[];
  readonly timeline: EngineTimeline;
}

/** What the engine holds when it starts and after `engineReset`: 120 quarter notes a minute in 4/4. */
export const defaultTimeline: EngineTimeline = Object.freeze({
  tempo: DEFAULT_TEMPO,
  numerator: DEFAULT_TIME_SIGNATURE.numerator,
  denominator: DEFAULT_TIME_SIGNATURE.denominator,
});

export const emptyDocument: EngineDocument = Object.freeze({ tracks: Object.freeze([]), timeline: defaultTimeline });

/**
 * Finds a sample's file on this machine: an absolute path in the platform's own form,
 * or undefined if this machine does not have it. The path goes to the app on this
 * machine and nowhere else (AGENTS.md).
 */
export type SampleResolver = (sample: SampleRef) => string | undefined;

/**
 * No sample is on this machine. What the engine is given until clips are playable (#32):
 * the open project finds its samples (`ProjectController.sampleResolutions`, #161), but
 * the engine does not play them yet.
 */
export const noSamples: SampleResolver = () => undefined;

export interface Projection {
  readonly document: EngineDocument;
  /** Clips left out because their sample is not on this machine, sorted. */
  readonly missing: readonly ClipId[];
}

const byId = (a: { readonly id: string }, b: { readonly id: string }): number =>
  a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

/** The session as the engine should hold it. Pure and deterministic. */
export function project(view: SessionView, resolve: SampleResolver): Projection {
  const tempo = view.timeline.tempo;
  const seconds = (ticks: number): number => ticksToSeconds(ticks, tempo);
  const missing: ClipId[] = [];
  const tracks: EngineTrack[] = [];

  for (const trackId of view.trackOrder) {
    const clips: EngineClip[] = [];
    for (const clip of view.clipsOnTrack(trackId)) {
      const file = resolve(clip.sample);
      if (file === undefined) {
        missing.push(clip.id);
        continue;
      }
      const fades = effectiveFades(clip);
      clips.push({
        id: clip.id,
        trackId,
        start: seconds(clip.start),
        length: seconds(clip.length),
        offset: clip.offset,
        gainDb: clip.gain,
        fadeIn: seconds(fades.fadeIn),
        fadeOut: seconds(fades.fadeOut),
        fadeInCurve: clip.fadeInCurve,
        fadeOutCurve: clip.fadeOutCurve,
        sampleHash: clip.sample.fileHash,
        file,
      });
    }
    tracks.push({ id: trackId, clips: clips.sort(byId) });
  }

  const timeline: EngineTimeline = {
    tempo,
    numerator: view.timeline.timeSignature.numerator,
    denominator: view.timeline.timeSignature.denominator,
  };
  return { document: { tracks, timeline }, missing: missing.sort() };
}

/** What a readback says the engine holds, as a document, and the clips whose files it could not read. */
export function fromReadback(readback: Infer<typeof EngineReadback>): {
  readonly document: EngineDocument;
  readonly unplayable: readonly ClipId[];
} {
  const unplayable: ClipId[] = [];
  const tracks = readback.tracks.map((track) => ({
    id: track.id,
    clips: track.clips.map(({ playable, ...clip }) => {
      if (!playable) unplayable.push(clip.id);
      return clip;
    }),
  }));
  return { document: { tracks, timeline: { ...readback.timeline } }, unplayable: unplayable.sort() };
}

/**
 * Times within a microsecond are the same time, and gains within a ten-thousandth of
 * a decibel the same gain: the engine stores times as doubles and gains as floats.
 */
export const sameTime = (a: number, b: number): boolean => Math.abs(a - b) <= 1e-6;
export const sameGain = (a: number, b: number): boolean => Math.abs(a - b) <= 1e-4;
/** Curves within a millionth are the same curve: the app reads a curve back from the exponent it plays. */
export const sameCurve = (a: number, b: number): boolean => Math.abs(a - b) <= 1e-6;

/** The values `clipSet` writes: where the clip is and how it sounds, not which file it plays. */
export const sameValues = (a: EngineClip, b: EngineClip): boolean =>
  a.trackId === b.trackId &&
  sameTime(a.start, b.start) &&
  sameTime(a.length, b.length) &&
  sameTime(a.offset, b.offset) &&
  sameGain(a.gainDb, b.gainDb) &&
  sameTime(a.fadeIn, b.fadeIn) &&
  sameTime(a.fadeOut, b.fadeOut) &&
  sameCurve(a.fadeInCurve, b.fadeInCurve) &&
  sameCurve(a.fadeOutCurve, b.fadeOutCurve);

/** Whether two clips play the same file: if not, one is removed and the other added. */
export const sameSource = (a: EngineClip, b: EngineClip): boolean => a.sampleHash === b.sampleHash && a.file === b.file;

export const sameClip = (a: EngineClip, b: EngineClip): boolean =>
  a.id === b.id && sameSource(a, b) && sameValues(a, b);

/** Tempos within a millionth of a beat a minute are the same tempo. */
export const sameTimeline = (a: EngineTimeline, b: EngineTimeline): boolean =>
  Math.abs(a.tempo - b.tempo) <= 1e-6 && a.numerator === b.numerator && a.denominator === b.denominator;

/** The first way `actual` differs from `expected`, in words, or undefined if they are the same. */
export function firstDifference(actual: EngineDocument, expected: EngineDocument): string | undefined {
  if (!sameTimeline(actual.timeline, expected.timeline))
    return `the timeline is ${JSON.stringify(actual.timeline)}, expected ${JSON.stringify(expected.timeline)}`;
  const actualIds = actual.tracks.map((t) => t.id).join(', ');
  const expectedIds = expected.tracks.map((t) => t.id).join(', ');
  if (actualIds !== expectedIds) return `tracks are [${actualIds}], expected [${expectedIds}]`;

  for (const [i, track] of actual.tracks.entries()) {
    const other = expected.tracks[i];
    if (other === undefined) return `track ${track.id} is extra`;
    const ids = track.clips.map((c) => c.id).join(', ');
    const otherIds = other.clips.map((c) => c.id).join(', ');
    if (ids !== otherIds) return `track ${track.id} has clips [${ids}], expected [${otherIds}]`;
    for (const [j, clip] of track.clips.entries()) {
      const want = other.clips[j];
      if (want === undefined || !sameClip(clip, want)) {
        return `clip ${clip.id} is ${JSON.stringify(clip)}, expected ${JSON.stringify(want)}`;
      }
    }
  }
  return undefined;
}

/** How many clips a document holds. */
export const clipCount = (document: EngineDocument): number =>
  document.tracks.reduce((n, track) => n + track.clips.length, 0);
