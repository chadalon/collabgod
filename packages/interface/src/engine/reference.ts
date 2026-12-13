// SPDX-License-Identifier: GPL-3.0-or-later
//
// What the engine commands mean, written as a pure function on documents. The app's
// C++ carries the same commands out on Tracktion's edit (app/src/EngineProjection.cpp);
// both are run against the examples in app/test/projection, which is how we know they
// agree. The page's tests use this as a fake engine.
//
// A batch is carried out in order and stops at the first command that cannot be
// carried out; the ones before it stay done.
//
// Pure.

import type { Command } from '@collabgod/bridge';
import { fadeGain, MAX_FADE_CURVE, MIN_FADE_CURVE } from '@collabgod/session';
import {
  defaultTimeline,
  type EngineClip,
  type EngineDocument,
  type EngineTimeline,
  type EngineTrack,
} from './document';

/** Clip gain the engine takes, as the session allows it. */
export const MIN_GAIN_DB = -96;
export const MAX_GAIN_DB = 24;

export interface ApplyOutcome {
  readonly document: EngineDocument;
  /** How many commands were carried out. */
  readonly applied: number;
  /** The index of the command that was refused, and why; undefined if none was. */
  readonly failedAt?: number;
  readonly error?: string;
}

class Refused extends Error {}

const finite = (v: number): boolean => Number.isFinite(v);

/**
 * Whether a path is absolute, on any platform, as the app requires of a sample's file.
 * The shared examples write `${samples}` for the absolute folder the app puts their files in.
 */
export const isAbsolute = (file: string): boolean =>
  file.startsWith('${samples}') || file.startsWith('/') || file.startsWith('\\\\') || /^[A-Za-z]:[\\/]/.test(file);

/** The checks the engine makes on a clip's values, in the order it makes them. */
export function clipProblem(clip: Omit<EngineClip, 'sampleHash' | 'file'>): string | undefined {
  if (clip.id === '') return 'a clip needs an id';
  if (!finite(clip.start) || clip.start < 0) return `clip ${clip.id}: start must be 0 or more`;
  if (!finite(clip.length) || clip.length <= 0) return `clip ${clip.id}: length must be more than 0`;
  if (!finite(clip.offset) || clip.offset < 0) return `clip ${clip.id}: offset must be 0 or more`;
  if (!finite(clip.gainDb) || clip.gainDb < MIN_GAIN_DB || clip.gainDb > MAX_GAIN_DB)
    return `clip ${clip.id}: gain must be ${MIN_GAIN_DB} to ${MAX_GAIN_DB} dB`;
  if (!finite(clip.fadeIn) || !finite(clip.fadeOut) || clip.fadeIn < 0 || clip.fadeOut < 0)
    return `clip ${clip.id}: fades must be 0 or more`;
  if (clip.fadeIn + clip.fadeOut > clip.length + 1e-9) return `clip ${clip.id}: fades are longer than the clip`;
  const curve = (c: number): boolean => finite(c) && c >= MIN_FADE_CURVE && c <= MAX_FADE_CURVE;
  if (!curve(clip.fadeInCurve) || !curve(clip.fadeOutCurve)) return `clip ${clip.id}: fade curves must be -1 to 1`;
  return undefined;
}

/**
 * How far a clip's fades let it through at `seconds` on the timeline, from 0 to 1: its fade in's
 * level times its fade out's, each `fadeGain` of its curve (#198), and 0 outside the clip. What
 * the engine plays is the clip's audio times this times its gain; the app's `--projection-test`
 * renders the clips of `app/test/projection/09-fade-curves.json` and holds Tracktion to it.
 */
export function fadeLevel(
  clip: Pick<EngineClip, 'start' | 'length' | 'fadeIn' | 'fadeOut' | 'fadeInCurve' | 'fadeOutCurve'>,
  seconds: number,
): number {
  const end = clip.start + clip.length;
  if (seconds < clip.start || seconds >= end) return 0;
  let level = 1;
  if (clip.fadeIn > 0 && seconds < clip.start + clip.fadeIn) {
    level *= fadeGain(clip.fadeInCurve, (seconds - clip.start) / clip.fadeIn);
  }
  if (clip.fadeOut > 0 && seconds > end - clip.fadeOut)
    level *= fadeGain(clip.fadeOutCurve, (end - seconds) / clip.fadeOut);
  return level;
}

/** The checks the engine makes on a tempo and time signature, in the order it makes them. */
export function timelineProblem(timeline: EngineTimeline): string | undefined {
  if (!finite(timeline.tempo) || timeline.tempo < 20 || timeline.tempo > 999)
    return 'the tempo must be 20 to 999 quarter notes a minute';
  if (timeline.numerator < 1 || timeline.numerator > 32) return 'a time signature needs 1 to 32 beats in a bar';
  if (![1, 2, 4, 8, 16, 32].includes(timeline.denominator))
    return "a time signature's beat must be a 1, 2, 4, 8, 16 or 32 note";
  return undefined;
}

/**
 * Carries out a batch on a document. Never changes `document`; returns the new one.
 *
 * The transport's commands change nothing a document holds: the transport is personal and
 * is no part of what the engine is a projection of (ADR-0005). The engine refuses the same
 * ones the app does, so a batch stops in the same place.
 */
export function applyCommands(document: EngineDocument, commands: readonly Command[]): ApplyOutcome {
  // Mutable copies: tracks in order, each with its clips.
  const tracks: { id: string; clips: EngineClip[] }[] = document.tracks.map((t) => ({
    id: t.id,
    clips: [...t.clips],
  }));
  const trackIndex = (id: string): number => tracks.findIndex((t) => t.id === id);
  const findClip = (id: string): { track: { id: string; clips: EngineClip[] }; index: number } | undefined => {
    for (const track of tracks) {
      const index = track.clips.findIndex((c) => c.id === id);
      if (index >= 0) return { track, index };
    }
    return undefined;
  };
  const insertAt = (after: string, self?: string): number => {
    if (after === '') return 0;
    if (after === self) throw new Refused(`track ${after} cannot go after itself`);
    const i = trackIndex(after);
    if (i < 0) throw new Refused(`no track ${after} to go after`);
    return i + 1;
  };
  const trackOf = (id: string): { id: string; clips: EngineClip[] } => {
    const track = tracks[trackIndex(id)];
    if (track === undefined) throw new Refused(`no track ${id}`);
    return track;
  };

  let timeline = document.timeline;
  let applied = 0;
  for (const [i, command] of commands.entries()) {
    try {
      switch (command.type) {
        case 'probe':
          break;
        case 'trackAdd': {
          const { id, after } = command.args;
          if (id === '') throw new Refused('a track needs an id');
          if (trackIndex(id) >= 0) throw new Refused(`track ${id} already exists`);
          tracks.splice(insertAt(after), 0, { id, clips: [] });
          break;
        }
        case 'trackMove': {
          const { id, after } = command.args;
          const track = trackOf(id);
          const at = insertAt(after, id);
          const from = trackIndex(id);
          tracks.splice(from, 1);
          tracks.splice(at > from ? at - 1 : at, 0, track);
          break;
        }
        case 'trackRemove':
          tracks.splice(tracks.indexOf(trackOf(command.args.id)), 1);
          break;
        case 'clipAdd': {
          const clip = command.args;
          const problem = clipProblem(clip);
          if (problem !== undefined) throw new Refused(problem);
          if (clip.sampleHash === '' || clip.file === '')
            throw new Refused(`clip ${clip.id}: needs a sample and a file`);
          if (findClip(clip.id) !== undefined) throw new Refused(`clip ${clip.id} already exists`);
          const track = trackOf(clip.trackId);
          if (!isAbsolute(clip.file)) throw new Refused(`clip ${clip.id}: the file must be an absolute path`);
          track.clips.push({ ...clip });
          break;
        }
        case 'clipSet': {
          const values = command.args;
          const found = findClip(values.id);
          if (found === undefined) throw new Refused(`no clip ${values.id}`);
          const problem = clipProblem(values);
          if (problem !== undefined) throw new Refused(problem);
          const destination = trackOf(values.trackId);
          const before = found.track.clips[found.index] as EngineClip;
          found.track.clips.splice(found.index, 1);
          destination.clips.push({ ...before, ...values });
          break;
        }
        case 'clipRemove': {
          const found = findClip(command.args.id);
          if (found === undefined) throw new Refused(`no clip ${command.args.id}`);
          found.track.clips.splice(found.index, 1);
          break;
        }
        case 'engineReset':
          tracks.length = 0;
          timeline = defaultTimeline;
          break;
        case 'timelineSet': {
          const problem = timelineProblem(command.args);
          if (problem !== undefined) throw new Refused(problem);
          timeline = { ...command.args };
          break;
        }
        case 'transportSeek':
          if (!finite(command.args.position) || command.args.position < 0)
            throw new Refused('the playhead must be at 0 seconds or more');
          break;
        case 'transportLoop': {
          const { start, end } = command.args;
          if (!finite(start) || !finite(end) || start < 0 || end <= start)
            throw new Refused('a loop must start at 0 seconds or more and end after it starts');
          break;
        }
        case 'transportPlay':
        case 'transportStop':
        case 'metronome':
          break;
      }
      applied += 1;
    } catch (e) {
      if (!(e instanceof Refused)) throw e;
      return { document: freeze(tracks, timeline), applied, failedAt: i, error: e.message };
    }
  }
  return { document: freeze(tracks, timeline), applied };
}

function freeze(tracks: readonly { id: string; clips: EngineClip[] }[], timeline: EngineTimeline): EngineDocument {
  return {
    timeline,
    tracks: tracks.map((t): EngineTrack => ({
      id: t.id,
      clips: [...t.clips].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    })),
  };
}
