// SPDX-License-Identifier: GPL-3.0-or-later
//
// Clip gestures (#32): what part of a clip the pointer is on, the one operation each
// gesture makes, and the preview a drag shows.

import { type Change, type Clip, canonical, fileTimeAt, Session } from '@collabgod/session';
import { describe, expect, it } from 'vitest';
import {
  asOneChange,
  clipBox,
  clipsEditedBy,
  describeCurve,
  describeGesture,
  describeRejection,
  duplicateChange,
  fadeCurveAfter,
  type Gesture,
  type GestureContext,
  gestureChange,
  hitClip,
  partAt,
  Preview,
  splitChange,
  straightenFade,
  trackNameFor,
} from '../src/editing';
import type { Camera } from '../src/timeline/camera';
import { sample } from './engineHelpers';

/** Ten ticks a pixel, tracks 72 pixels tall, at the start. At 120 BPM, 960 ticks are half a second. */
const camera: Camera = { originTick: 0, ticksPerPx: 10, scrollY: 0, trackHeight: 72 };

let opCount = 0;
function apply(session: Session, change: Change): void {
  opCount += 1;
  const result = session.apply({ id: `t:${opCount}`, author: 'm1', change });
  if (!result.applied) throw new Error(`${change.type}: ${result.reason}`);
}

/** Two tracks; on the first, clip `a` from tick 9600 for 9600 ticks (5 s), 1 s into its file. */
function session(): Session {
  const s = Session.empty('p');
  apply(s, { type: 'track.add', track: { id: 't1', name: 'One', position: 'i' } });
  apply(s, { type: 'track.add', track: { id: 't2', name: 'Two', position: 'r' } });
  apply(s, {
    type: 'clip.add',
    clip: {
      id: 'a',
      trackId: 't1',
      start: 9600,
      length: 9600,
      offset: 1,
      gain: 0,
      fadeIn: 0,
      fadeOut: 0,
      fadeInCurve: 0,
      fadeOutCurve: 0,
      sample: sample(1),
    },
  });
  return s;
}

const clipA = (s: Session): Clip => {
  const clip = s.clips.get('a');
  if (clip === undefined) throw new Error('no clip a');
  return clip;
};

/** Snaps to a quarter note unless free. */
const context = (s: Session, extra: Partial<GestureContext> = {}): GestureContext => ({
  view: s,
  snap: (tick, free) => (free ? Math.round(tick) : Math.round(tick / 960) * 960),
  ...extra,
});

/** The pointer at `tick`, on the camera's pixels. */
const at = (tick: number, row = 0, y = 36, fine = false) => ({ tick, row, x: tick / camera.ticksPerPx, y, fine });

/** A fade's length, by its handle. */
const fade = (kind: 'fadeIn' | 'fadeOut', clip: Clip): Gesture => ({ kind, clip });

/** A fade's curve, grabbed at `y` 36. */
const curve = (kind: 'fadeInCurve' | 'fadeOutCurve', clip: Clip): Gesture => ({ kind, clip, downY: 36 });

describe('what is under the pointer', () => {
  it('finds handles at the top of the selected clip, edges at the sides, and the body between', () => {
    const s = session();
    const box = clipBox(clipA(s), 0, camera);
    // Signal's clip: 3 px in from the lane's top, 65 px tall above a 3 px inset and the seam.
    expect(box).toMatchObject({ x: 960, width: 960, y: 3, height: 65 });
    expect(partAt(box, 1440, 40, true)).toBe('body');
    expect(partAt(box, 1440, 2, true)).toBeUndefined();
    expect(partAt(box, 1440, 69, true)).toBeUndefined();
    expect(partAt(box, 962, 40, true)).toBe('left');
    expect(partAt(box, 1918, 40, true)).toBe('right');
    expect(partAt(box, 961, 4, true)).toBe('fadeIn');
    expect(partAt(box, 1918, 4, true)).toBe('fadeOut');
    expect(partAt(box, 1440, 4, true)).toBe('gain');
    expect(partAt(box, 900, 40, true)).toBeUndefined();
    expect(partAt(box, 1440, 80, true)).toBeUndefined();
  });

  it('gives a clip that is not selected no fade or gain handles, since none are drawn', () => {
    const box = clipBox(clipA(session()), 0, camera);
    expect(partAt(box, 961, 4, false)).toBe('left');
    expect(partAt(box, 1918, 4, false)).toBe('right');
    expect(partAt(box, 1440, 4, false)).toBe('body');
  });

  it('gives a narrow clip only a body to move, even selected and at its top', () => {
    const box = {
      x: 0,
      y: 0,
      width: 12,
      height: 70,
      fadeInX: 6,
      fadeOutX: 6,
      bodyTop: 14,
      bodyBottom: 70,
      fadeInExponent: 1,
      fadeOutExponent: 1,
    };
    for (const selected of [false, true]) {
      for (const x of [0, 3, 6, 9, 12]) {
        expect(partAt(box, x, 40, selected)).toBe('body');
        expect(partAt(box, x, 4, selected)).toBe('body');
      }
    }
  });

  it('puts fade handles where the fades end', () => {
    const s = session();
    apply(s, { type: 'clip.fade', clipId: 'a', fadeIn: 1920, fadeOut: 960 });
    const box = clipBox(clipA(s), 0, camera);
    expect(box.fadeInX).toBe(192);
    expect(box.fadeOutX).toBe(960 - 96);
    expect(partAt(box, 960 + 192, 3, true)).toBe('fadeIn');
    expect(partAt(box, 960 + 864, 3, true)).toBe('fadeOut');
  });

  it("finds each fade's curve, as it is drawn, on the selected clip only (#198)", () => {
    const s = session();
    apply(s, { type: 'clip.fade', clipId: 'a', fadeIn: 1920, fadeOut: 960 });
    const box = clipBox(clipA(s), 0, camera);
    // Under the clip's 16-pixel name strip and a 2-pixel gap, the waveform's area runs from
    // y 21 to 65, 3 pixels above the clip's bottom: a straight fade is halfway up it halfway
    // through, at y 43.
    expect(box).toMatchObject({ bodyTop: 18, bodyBottom: 62 });
    expect(partAt(box, 960 + 96, 43, true)).toBe('fadeInCurve');
    expect(partAt(box, 960 + 96, 47, true)).toBe('fadeInCurve');
    expect(partAt(box, 960 + 96, 52, true)).toBe('body');
    expect(partAt(box, 960 + 912, 43, true)).toBe('fadeOutCurve');
    expect(partAt(box, 960 + 96, 43, false)).toBe('body');
    // Where it is drawn: bowed up, the fade in is near the top halfway through, not halfway up.
    apply(s, { type: 'clip.fade', clipId: 'a', fadeInCurve: 1 });
    const bowed = clipBox(clipA(s), 0, camera);
    expect(partAt(bowed, 960 + 96, 43, true)).toBe('body');
    // 0.5^(1/8) is 0.917 of the way up: y 21 + 44 × 0.083.
    expect(partAt(bowed, 960 + 96, 25, true)).toBe('fadeInCurve');
    // The handles and the edges come first, and a fade too short to grab has no curve.
    expect(partAt(bowed, 960 + 192, 3, true)).toBe('fadeIn');
    expect(partAt(bowed, 962, 66, true)).toBe('left');
    apply(s, { type: 'clip.fade', clipId: 'a', fadeOut: 60 });
    expect(partAt(clipBox(clipA(s), 0, camera), 960 + 957, 40, true)).toBe('right');
    expect(partAt(clipBox(clipA(s), 0, camera), 960 + 950, 30, true)).toBe('body');
  });

  it("grabs a fade's curve all along its drawn line however far it is zoomed in, steep ends included (#198, Chad's review)", () => {
    // A fade in 8,000 pixels wide: a one-bar fade at the closest zoom. The body runs from y 14 to 70.
    const top = 14;
    const height = 56;
    const wide = 8000;
    for (const curve of [0, 1, -1, 0.5, -0.5]) {
      const exponent = 2 ** (-3 * curve);
      const box = {
        x: 0,
        y: 0,
        width: 10_000,
        height: 70,
        fadeInX: wide,
        fadeOutX: 10_000,
        bodyTop: top,
        bodyBottom: top + height,
        fadeInExponent: exponent,
        fadeOutExponent: 1,
      };
      const missed: string[] = [];
      const check = (x: number, y: number): void => {
        // Clear of the left edge, the fade's handle and the gain handle, which come first.
        if (x < 8 || x > wide - 8 || (y < 12 && Math.abs(x - 5000) < 12)) return;
        if (partAt(box, x, y, true) !== 'fadeInCurve') missed.push(`${x.toFixed(1)},${y.toFixed(1)}`);
      };
      // Along the line by x, every 7 pixels, and by y for its steep parts, every pixel.
      for (let x = 0; x <= wide; x += 7) check(x, top + (1 - (x / wide) ** exponent) * height);
      for (let y = top + 0.5; y < top + height; y += 1) check(wide * (1 - (y - top) / height) ** (1 / exponent), y);
      expect(missed, `curve ${curve}`).toEqual([]);
      // And not 12 pixels off the line, halfway along: below it, or above where it is at the bottom.
      const line = top + (1 - 0.5 ** exponent) * height;
      expect(partAt(box, wide / 2, line + 12 < 70 ? line + 12 : line - 12, true), `curve ${curve}`).toBe('body');
    }
  });

  it('finds the clip on the track under the pointer, the later of two that overlap', () => {
    const s = session();
    apply(s, { type: 'clip.add', clip: { ...clipA(s), id: 'b', start: 14_400 } });
    expect(hitClip(s, camera, 1200, 36, undefined)).toEqual({ clipId: 'a', part: 'body' });
    expect(hitClip(s, camera, 1700, 36, undefined)).toEqual({ clipId: 'b', part: 'body' });
    expect(hitClip(s, camera, 1200, 72 + 36, undefined)).toBeUndefined();
    expect(hitClip(s, camera, 1200, 400, undefined)).toBeUndefined();
    // Only the selected one has handles.
    const one = session();
    expect(hitClip(one, camera, 1440, 4, undefined)).toEqual({ clipId: 'a', part: 'body' });
    expect(hitClip(one, camera, 1440, 4, 'a')).toEqual({ clipId: 'a', part: 'gain' });
  });
});

describe('gestures', () => {
  it('moves a clip to the grid, along its track or to another, and only if it moved', () => {
    const s = session();
    const move: Gesture = { kind: 'move', clip: clipA(s), grab: 100 };
    expect(gestureChange(move, at(20_000, 1), context(s))).toEqual({
      type: 'clip.move',
      clipId: 'a',
      trackId: 't2',
      start: 20_160,
    });
    // Shift: off the grid.
    expect(gestureChange(move, at(20_000, 0, 36, true), context(s))).toMatchObject({ start: 19_900, trackId: 't1' });
    // Above the first track or below the last: kept to the tracks there are.
    expect(gestureChange(move, at(20_000, -3), context(s))).toMatchObject({ trackId: 't1' });
    expect(gestureChange(move, at(20_000, 9), context(s))).toMatchObject({ trackId: 't2' });
    // Never before the start of the timeline.
    expect(gestureChange(move, at(-5000), context(s))).toMatchObject({ start: 0 });
    expect(gestureChange(move, at(9700), context(s))).toBeUndefined();
  });

  it('copies a clip with Alt, as a new clip with every value but where it is', () => {
    const s = session();
    apply(s, { type: 'clip.fade', clipId: 'a', fadeIn: 960, fadeOut: 0, fadeInCurve: 0.5, fadeOutCurve: -1 });
    const change = gestureChange({ kind: 'move', clip: clipA(s), grab: 0, copyId: 'copy' }, at(9600, 1), context(s));
    expect(change).toEqual({
      type: 'clip.add',
      clip: {
        id: 'copy',
        trackId: 't2',
        start: 9600,
        length: 9600,
        offset: 1,
        gain: 0,
        fadeIn: 960,
        fadeOut: 0,
        fadeInCurve: 0.5,
        fadeOutCurve: -1,
        sample: sample(1),
      },
    });
  });

  it('trims from the left by changing the offset, so the audio that remains stays where it was', () => {
    const s = session();
    const before = clipA(s);
    const tempo = s.timeline.tempo;
    const change = gestureChange({ kind: 'left', clip: before }, at(10_500), context(s));
    expect(change).toEqual({ type: 'clip.trim', clipId: 'a', from: 1.5 });
    apply(s, change as Change);
    const after = clipA(s);
    expect(after).toMatchObject({ start: 10_560, length: 8640, offset: 1.5 });
    // The same file time at the same tick, before and after: nothing that stays has moved.
    for (const tick of [10_560, 12_000, 19_199])
      expect(fileTimeAt(after, tick, tempo)).toBe(fileTimeAt(before, tick, tempo));
  });

  it('trims from the left no further than the start of the file, and leaves at least a tick', () => {
    const s = session();
    const clip = clipA(s);
    expect(gestureChange({ kind: 'left', clip }, at(0), context(s))).toEqual({
      type: 'clip.trim',
      clipId: 'a',
      from: 0,
    });
    const last = gestureChange({ kind: 'left', clip }, at(50_000), context(s));
    apply(s, last as Change);
    expect(clipA(s)).toMatchObject({ start: 19_199, length: 1 });
  });

  it('trims from the right no further than the end of the audio, when it is known', () => {
    const s = session();
    const clip = clipA(s);
    // The file is 6 s: the clip already ends where it does.
    expect(gestureChange({ kind: 'right', clip }, at(30_000), context(s, { fileSeconds: 6 }))).toBeUndefined();
    const change = gestureChange({ kind: 'right', clip }, at(30_000), context(s, { fileSeconds: 10 }));
    expect(change).toEqual({ type: 'clip.trim', clipId: 'a', to: 10 });
    apply(s, change as Change);
    expect(clipA(s)).toMatchObject({ start: 9600, length: 17_280, offset: 1 });
    // Shorter, to the grid, and at least a tick long.
    expect(gestureChange({ kind: 'right', clip }, at(14_000), context(s))).toEqual({
      type: 'clip.trim',
      clipId: 'a',
      to: 3.5,
    });
    const shortest = gestureChange({ kind: 'right', clip }, at(0), context(s));
    apply(s, shortest as Change);
    expect(clipA(s).length).toBe(1);
  });

  it('trims from the right no further than where the clip ends while the length of its file is not known (#195)', () => {
    const s = session();
    const clip = clipA(s);
    expect(gestureChange({ kind: 'right', clip }, at(30_000), context(s))).toBeUndefined();
    expect(gestureChange({ kind: 'right', clip }, at(clip.start + clip.length + 960), context(s))).toBeUndefined();
    expect(gestureChange({ kind: 'right', clip }, at(14_000), context(s))).toEqual({
      type: 'clip.trim',
      clipId: 'a',
      to: 3.5,
    });
  });

  it('never lets fades overlap, and mends fades that overlapped before', () => {
    const s = session();
    apply(s, { type: 'clip.fade', clipId: 'a', fadeIn: 4800, fadeOut: 0 });
    const clip = clipA(s);
    // The fade out dragged all the way to the clip's start stops where the fade in ends.
    expect(gestureChange(fade('fadeOut', clip), at(0), context(s))).toEqual({
      type: 'clip.fade',
      clipId: 'a',
      fadeOut: 4800,
    });
    // Fades stored overlapping, as they could be before: the other is kept as it is heard.
    apply(s, { type: 'clip.fade', clipId: 'a', fadeIn: 4800, fadeOut: 9600 });
    const overlapping = clipA(s);
    expect(gestureChange(fade('fadeIn', overlapping), at(9600 + 960), context(s))).toEqual({
      type: 'clip.fade',
      clipId: 'a',
      fadeIn: 960,
      fadeOut: 6400,
    });
  });

  it('fades in and out, keeping the other fade and staying inside the clip', () => {
    const s = session();
    apply(s, { type: 'clip.fade', clipId: 'a', fadeIn: 0, fadeOut: 480 });
    const clip = clipA(s);
    // The other fade, unchanged, is not in the operation.
    expect(gestureChange(fade('fadeIn', clip), at(10_500), context(s))).toEqual({
      type: 'clip.fade',
      clipId: 'a',
      fadeIn: 960,
    });
    // Up to where the fade out begins, never past it.
    expect(gestureChange(fade('fadeIn', clip), at(90_000), context(s))).toEqual({
      type: 'clip.fade',
      clipId: 'a',
      fadeIn: 9120,
    });
    expect(gestureChange(fade('fadeIn', clip), at(0), context(s))).toBeUndefined();
    expect(gestureChange(fade('fadeOut', clip), at(17_300), context(s))).toEqual({
      type: 'clip.fade',
      clipId: 'a',
      fadeOut: 1920,
    });
  });

  it('bends a fade by dragging its curve up and down, finely with Shift, from -1 to 1 (#198)', () => {
    const s = session();
    apply(s, { type: 'clip.fade', clipId: 'a', fadeIn: 1920, fadeOut: 960 });
    const clip = clipA(s);
    const fadeIn = curve('fadeInCurve', clip);
    // Up 20 pixels, at 0.01 a pixel. Only the curve is in the operation, wherever the pointer
    // goes sideways: the lengths stay, and so does anyone's change to them.
    expect(gestureChange(fadeIn, at(0, 0, 16), context(s))).toEqual({
      type: 'clip.fade',
      clipId: 'a',
      fadeInCurve: 0.2,
    });
    expect(gestureChange(fadeIn, at(5000, 0, 16), context(s))).toEqual({
      type: 'clip.fade',
      clipId: 'a',
      fadeInCurve: 0.2,
    });
    // Down bows it the other way; Shift is five times finer.
    expect(gestureChange(fadeIn, at(0, 0, 56), context(s))).toMatchObject({ fadeInCurve: -0.2 });
    expect(gestureChange(fadeIn, at(0, 0, 16, true), context(s))).toMatchObject({ fadeInCurve: 0.04 });
    // Never past either end, and nothing where it began.
    expect(gestureChange(fadeIn, at(0, 0, -10_000), context(s))).toMatchObject({ fadeInCurve: 1 });
    expect(gestureChange(fadeIn, at(0, 0, 10_000), context(s))).toMatchObject({ fadeInCurve: -1 });
    expect(gestureChange(fadeIn, at(0, 0, 36), context(s))).toBeUndefined();
    // The fade out bends the same way: up is bowed up.
    const fadeOut = curve('fadeOutCurve', clip);
    expect(gestureChange(fadeOut, at(0, 0, 4), context(s))).toEqual({
      type: 'clip.fade',
      clipId: 'a',
      fadeOutCurve: 0.32,
    });
    // A handle sets only the length, however far up or down it goes.
    expect(gestureChange(fade('fadeIn', clip), at(clip.start + 2880, 0, -500), context(s))).toEqual({
      type: 'clip.fade',
      clipId: 'a',
      fadeIn: 2880,
    });
  });

  it("keeps someone else's change to a fade length made while a curve is bent, or straightened (#198)", () => {
    const s = session();
    apply(s, { type: 'clip.fade', clipId: 'a', fadeIn: 240, fadeOut: 480, fadeOutCurve: 0.5 });
    // A grabs the fade in's curve; the gesture keeps the clip as it was then.
    const pressed = clipA(s);
    const bend = curve('fadeInCurve', pressed);
    // Meanwhile B shortens the fade out.
    apply(s, { type: 'clip.fade', clipId: 'a', fadeOut: 120 });
    // A lets go after dragging up, and later straightens the fade out it saw.
    apply(s, gestureChange(bend, at(0, 0, 16), context(s)) as Change);
    apply(s, straightenFade(pressed, 'fadeOut') as Change);
    expect(clipA(s)).toMatchObject({ fadeIn: 240, fadeOut: 120, fadeInCurve: 0.2, fadeOutCurve: 0 });
  });

  it('steps a curve in hundredths from where it was, and never writes -0', () => {
    expect(fadeCurveAfter(0.33, 0, false)).toBe(0.33);
    expect(fadeCurveAfter(0.333, 0, false)).toBe(0.333);
    expect(fadeCurveAfter(0.333, 1, false)).toBe(0.34);
    expect(fadeCurveAfter(0.07, 3, false)).toBe(0.1);
    expect(Object.is(fadeCurveAfter(0.03, -3, false), 0)).toBe(true);
    expect(Object.is(fadeCurveAfter(-0.001, 1, true), 0)).toBe(true);
    for (let up = -300; up <= 300; up += 7) {
      const curve = fadeCurveAfter(0, up, false);
      expect(curve).toBeGreaterThanOrEqual(-1);
      expect(curve).toBeLessThanOrEqual(1);
      expect(Math.round(curve * 100) / 100).toBe(curve);
    }
  });

  it('shows the fade, its length and its curve, on the status line', () => {
    const s = session();
    apply(s, { type: 'clip.fade', clipId: 'a', fadeIn: 960, fadeOut: 960, fadeOutCurve: -0.5 });
    const clip = clipA(s);
    const tempo = s.timeline.tempo;
    const fadeIn = curve('fadeInCurve', clip);
    expect(describeGesture(fadeIn, gestureChange(fadeIn, at(0, 0, 4), context(s)), tempo)).toBe(
      'Fade in 0.50 s, curve +0.32 (bowed up)',
    );
    const length = fade('fadeIn', clip);
    expect(describeGesture(length, gestureChange(length, at(clip.start + 1920, 0, 36), context(s)), tempo)).toBe(
      'Fade in 1.00 s, curve 0 (straight)',
    );
    const fadeOut = fade('fadeOut', clip);
    expect(describeGesture(fadeOut, undefined, tempo)).toBe('Fade out 0.50 s, curve -0.50 (bowed down)');
    expect(describeCurve(0)).toBe('curve 0 (straight)');
  });

  it('straightens a fade on a double click, and nothing straight already', () => {
    const s = session();
    apply(s, { type: 'clip.fade', clipId: 'a', fadeIn: 960, fadeOut: 960, fadeInCurve: 0.5, fadeOutCurve: -1 });
    const clip = clipA(s);
    // Only the curve: the lengths are left to whoever last set them.
    expect(straightenFade(clip, 'fadeIn')).toEqual({ type: 'clip.fade', clipId: 'a', fadeInCurve: 0 });
    expect(straightenFade(clip, 'fadeOut')).toEqual({ type: 'clip.fade', clipId: 'a', fadeOutCurve: 0 });
    apply(s, straightenFade(clip, 'fadeIn') as Change);
    expect(clipA(s)).toMatchObject({ fadeIn: 960, fadeOut: 960, fadeInCurve: 0, fadeOutCurve: -1 });
    expect(straightenFade(clipA(s), 'fadeIn')).toBeUndefined();
  });

  it('changes gain by dragging up and down, finely with Shift, within the limits', () => {
    const s = session();
    const clip = clipA(s);
    const gain: Gesture = { kind: 'gain', clip, downY: 100 };
    expect(gestureChange(gain, at(0, 0, 80), context(s))).toEqual({ type: 'clip.gain', clipId: 'a', gain: 5 });
    expect(gestureChange(gain, at(0, 0, 80, true), context(s))).toEqual({ type: 'clip.gain', clipId: 'a', gain: 1 });
    expect(gestureChange(gain, at(0, 0, 114), context(s))).toEqual({ type: 'clip.gain', clipId: 'a', gain: -3.5 });
    expect(gestureChange(gain, at(0, 0, -10_000), context(s))).toMatchObject({ gain: 24 });
    expect(gestureChange(gain, at(0, 0, 10_000), context(s))).toMatchObject({ gain: -96 });
    expect(gestureChange(gain, at(0, 0, 100), context(s))).toBeUndefined();
  });

  it('makes changes the session takes, each with an exact inverse', () => {
    const base = session();
    const clip = clipA(base);
    const changes = [
      gestureChange({ kind: 'move', clip, grab: 0 }, at(30_000, 1), context(base)),
      gestureChange({ kind: 'move', clip, grab: 0, copyId: 'c' }, at(30_000, 1), context(base)),
      gestureChange({ kind: 'left', clip }, at(12_000), context(base)),
      gestureChange({ kind: 'right', clip }, at(12_000), context(base)),
      gestureChange(fade('fadeIn', clip), at(12_000), context(base)),
      gestureChange(fade('fadeOut', clip), at(12_000), context(base)),
      gestureChange(fade('fadeIn', clip), at(12_000, 0, -100), context(base)),
      gestureChange({ kind: 'gain', clip, downY: 0 }, at(0, 0, -9), context(base)),
      duplicateChange(clip, 'd'),
      splitChange(clip, 12_000, () => 'e'),
      { type: 'clip.remove', clipId: 'a' } as const,
    ];
    for (const change of changes) {
      if (change === undefined || typeof change === 'string') throw new Error('no change');
      const s = Session.fromSnapshot(base.snapshot());
      const result = s.apply({ id: 'x', author: 'm1', change });
      expect(result.applied, change.type).toBe(true);
      if (!result.applied) continue;
      expect(s.apply({ id: 'y', author: 'm1', change: result.inverse }).applied).toBe(true);
      expect(canonical(s)).toBe(canonical(base));
    }
  });
});

describe('keys', () => {
  it('duplicates a clip straight after itself', () => {
    const s = session();
    expect(duplicateChange(clipA(s), 'd')).toMatchObject({ type: 'clip.add', clip: { id: 'd', start: 19_200 } });
  });

  it('makes no copy where the clip already is: Alt-dragged back to where it began, nothing is added', () => {
    const s = session();
    const clip = clipA(s);
    const copy: Gesture = { kind: 'move', clip, grab: 0, copyId: 'n' };
    const context: GestureContext = { view: s, snap: (tick) => Math.round(tick / 960) * 960 };
    const row = s.trackOrder.indexOf(clip.trackId);
    // 40 ticks along, which the grid brings back to the clip's own start.
    expect(gestureChange(copy, { tick: clip.start + 40, row, x: 0, y: 0, fine: false }, context)).toBeUndefined();
    expect(gestureChange(copy, { tick: clip.start + 960, row, x: 0, y: 0, fine: false }, context)).toMatchObject({
      type: 'clip.add',
      clip: { id: 'n', start: clip.start + 960 },
    });
  });

  it('splits at the playhead only when it is inside the clip', () => {
    const s = session();
    expect(splitChange(clipA(s), 12_000.4, () => 'b')).toEqual({
      type: 'clip.split',
      clipId: 'a',
      newClipId: 'b',
      at: 2400,
    });
    expect(splitChange(clipA(s), 9600, () => 'b')).toMatch(/playhead inside/);
    expect(splitChange(clipA(s), 19_200, () => 'b')).toMatch(/playhead inside/);
  });
});

describe('telling the person', () => {
  it('says an edit had no effect because its target is gone, and says nothing when it changed nothing', () => {
    expect(describeRejection({ type: 'clip.move', clipId: 'a', trackId: 't1', start: 0 }, 'target-missing')).toBe(
      'The move had no effect: the clip is no longer there.',
    );
    expect(describeRejection({ type: 'clip.gain', clipId: 'a', gain: 1 }, 'target-missing')).toMatch(/no longer there/);
    expect(describeRejection({ type: 'clip.add', clip: { ...clipA(session()), id: 'n' } }, 'track-missing')).toMatch(
      /track it was going to is no longer there/,
    );
    expect(describeRejection({ type: 'clip.gain', clipId: 'a', gain: 1 }, 'no-change')).toBeUndefined();
  });

  it('names a batch after what it is mostly about', () => {
    const clip = clipA(session());
    const track = { type: 'track.add', track: { id: 't9', name: 'kick', position: 'z' } } as const;
    const moved = { type: 'clip.move', clipId: 'a', trackId: 't9', start: 0 } as const;
    expect(describeRejection({ type: 'batch', changes: [track, moved] }, 'target-missing')).toBe(
      'The move had no effect: the clip is no longer there.',
    );
    const imported: Change = {
      type: 'batch',
      changes: [
        { type: 'clip.add', clip: { ...clip, id: 'n1' } },
        { type: 'clip.add', clip: { ...clip, id: 'n2' } },
      ],
    };
    expect(describeRejection(imported, 'track-missing')).toBe(
      'The new clips had no effect: the track it was going to is no longer there.',
    );
    expect(describeRejection({ type: 'batch', changes: [] }, 'invalid')).toBe(
      'The edit had no effect: it was not a valid edit.',
    );
    // An undo of a batch selects the clips it brought back.
    expect(clipsEditedBy(imported)).toEqual(['n1', 'n2']);
    expect(clipsEditedBy({ type: 'batch', changes: [{ type: 'clip.remove', clipId: 'n1' }, moved] })).toEqual(['a']);
  });

  it('makes one change as itself and several as a batch, and names a track after a file', () => {
    const moved = { type: 'clip.move', clipId: 'a', trackId: 't1', start: 0 } as const;
    expect(asOneChange([])).toBeUndefined();
    expect(asOneChange([moved])).toBe(moved);
    expect(asOneChange([moved, moved])).toEqual({ type: 'batch', changes: [moved, moved] });
    expect(trackNameFor('kick.wav')).toBe('kick');
    expect(trackNameFor('loop.take 2.flac')).toBe('loop.take 2');
    expect(trackNameFor('.hidden')).toBe('.hidden');
    expect(trackNameFor('noext')).toBe('noext');
  });
});

describe('the preview', () => {
  it('shows one change at a time on a copy, and leaves the session alone', () => {
    const base = session();
    const before = canonical(base);
    const preview = new Preview(base);
    expect(preview.show({ type: 'clip.move', clipId: 'a', trackId: 't2', start: 0 })).toBeUndefined();
    expect(preview.session.clips.get('a')).toMatchObject({ trackId: 't2', start: 0 });
    expect(preview.show({ type: 'clip.gain', clipId: 'a', gain: -3 })).toBeUndefined();
    expect(preview.session.clips.get('a')).toMatchObject({ trackId: 't1', start: 9600, gain: -3 });
    preview.show(undefined);
    expect(canonical(preview.session)).toBe(before);
    expect(canonical(base)).toBe(before);
  });

  it('says why a change cannot be shown, and shows nothing for it', () => {
    const preview = new Preview(session());
    expect(preview.show({ type: 'clip.gain', clipId: 'gone', gain: -3 })).toBe('target-missing');
    expect(preview.show({ type: 'clip.gain', clipId: 'a', gain: -3 })).toBeUndefined();
  });
});
