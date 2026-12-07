// SPDX-License-Identifier: GPL-3.0-or-later
//
// What the mouse does on the ruler (#30, #187): a click seeks, on the grid unless Shift is
// held; a drag zooms (up and down) or pans (sideways), never both and never seeking; and
// the loop band along the bottom resizes, moves or draws the loop.

import { describe, expect, it } from 'vitest';
import { type Camera, xToTick } from '../src/timeline/camera';
import {
  DRAG_THRESHOLD_PX,
  draggedLoop,
  LOOP_BAND_HEIGHT,
  loopGrab,
  type RulerContext,
  type RulerEffect,
  RulerGesture,
  rulerAxis,
  rulerPart,
  rulerZoomFactor,
} from '../src/timeline/ruler';

const GRID = 960;
const camera: Camera = { originTick: 0, ticksPerPx: 10, scrollY: 0, trackHeight: 72 };
const context = (extra: Partial<RulerContext> = {}): RulerContext => ({
  rulerHeight: 28,
  camera,
  bounds: { endTick: 1_000_000, tracks: 4, width: 1000, height: 400 },
  snap: (tick, on) => (on ? Math.round(tick / GRID) * GRID : Math.round(tick)),
  snapping: true,
  loop: undefined,
  canLoop: true,
  ...extra,
});
const RULER = 10;
const BAND = 28 - LOOP_BAND_HEIGHT / 2;
const at = (x: number, y: number, shift = false) => ({ x, y, shift });

function cameraOf(effect: RulerEffect | undefined): Camera {
  if (effect?.type !== 'camera') throw new Error(`expected a camera move, got ${JSON.stringify(effect)}`);
  return effect.camera;
}

describe('the ruler', () => {
  it('has the loop band along its bottom, and nothing below it', () => {
    expect(rulerPart(0, 28)).toBe('ruler');
    expect(rulerPart(28 - LOOP_BAND_HEIGHT - 1, 28)).toBe('ruler');
    expect(rulerPart(28 - LOOP_BAND_HEIGHT, 28)).toBe('loopBand');
    expect(rulerPart(27, 28)).toBe('loopBand');
    expect(rulerPart(28, 28)).toBeUndefined();
    expect(rulerPart(-1, 28)).toBeUndefined();
  });

  it('takes no press below it or over the track headers', () => {
    expect(RulerGesture.begin(context(), at(100, 30))).toBeUndefined();
    expect(RulerGesture.begin(context(), at(-5, RULER))).toBeUndefined();
  });

  it('seeks when a click comes up, not when it goes down, on the grid', () => {
    const g = RulerGesture.begin(context(), at(100, RULER))!;
    expect(g.kind).toBe('ruler');
    // A wobble smaller than the threshold is still a click.
    expect(g.move(at(100 + DRAG_THRESHOLD_PX - 1, RULER + 1))).toBeUndefined();
    expect(g.end(at(100 + DRAG_THRESHOLD_PX - 1, RULER + 1))).toEqual({ type: 'seek', tick: GRID });
  });

  it('seeks off the grid with Shift held, or with snapping off', () => {
    expect(RulerGesture.begin(context(), at(100, RULER))!.end(at(100, RULER, true))).toEqual({
      type: 'seek',
      tick: 1000,
    });
    expect(RulerGesture.begin(context({ snapping: false }), at(123, RULER))!.end(at(123, RULER))).toEqual({
      type: 'seek',
      tick: 1230,
    });
  });

  it('zooms time about where the drag began when it moves down or up, and never seeks', () => {
    // Away from the start, which the view cannot scroll before.
    const g = RulerGesture.begin(context({ camera: { ...camera, originTick: 20_000 } }), at(100, RULER))!;
    const zoomedIn = cameraOf(g.move(at(103, RULER + 100)));
    expect(g.dragAxis).toBe('zoom');
    expect(zoomedIn.ticksPerPx).toBeCloseTo(10 / Math.E, 9);
    expect(xToTick(zoomedIn, 100)).toBeCloseTo(21_000, 6);
    const zoomedOut = cameraOf(g.move(at(100, RULER - 50)));
    expect(zoomedOut.ticksPerPx).toBeCloseTo(10 * Math.exp(0.5), 9);
    expect(xToTick(zoomedOut, 100)).toBeCloseTo(21_000, 6);
    // Back where it began: the camera it began with.
    expect(cameraOf(g.move(at(100, RULER))).ticksPerPx).toBeCloseTo(10, 9);
    expect(g.end(at(100, RULER))).toBeUndefined();
  });

  it('pans when it moves sideways, and goes on panning whatever the pointer does next', () => {
    const from = { ...camera, originTick: 5000 };
    const g = RulerGesture.begin(context({ camera: from }), at(100, RULER))!;
    expect(cameraOf(g.move(at(150, RULER + 2))).originTick).toBe(4500);
    expect(g.dragAxis).toBe('pan');
    const later = cameraOf(g.move(at(80, RULER + 300)));
    expect(later.ticksPerPx).toBe(10);
    expect(later.originTick).toBe(5200);
    expect(later.scrollY).toBe(0);
    expect(g.end(at(80, RULER + 300))).toBeUndefined();
  });

  it('chooses zoom or pan from the first few pixels, and keeps it', () => {
    expect(rulerAxis('undecided', 1, 2)).toBe('undecided');
    expect(rulerAxis('undecided', 1, DRAG_THRESHOLD_PX)).toBe('zoom');
    expect(rulerAxis('undecided', -DRAG_THRESHOLD_PX, 1)).toBe('pan');
    expect(rulerAxis('zoom', 100, 0)).toBe('zoom');
    expect(rulerAxis('pan', 0, 100)).toBe('pan');
    expect(rulerZoomFactor(0)).toBe(1);
    expect(rulerZoomFactor(10)).toBeGreaterThan(1);
  });
});

describe('the loop band', () => {
  // 960 to 1920 ticks: 96 to 192 px.
  const loop = { start: 960, end: 1920 };

  it('takes an end near it, the loop between its ends, and a new loop elsewhere', () => {
    const px = { startX: 96, endX: 192 };
    expect(loopGrab(93, px)).toBe('start');
    expect(loopGrab(100, px)).toBe('start');
    expect(loopGrab(190, px)).toBe('end');
    expect(loopGrab(196, px)).toBe('end');
    expect(loopGrab(140, px)).toBe('move');
    expect(loopGrab(50, px)).toBe('new');
    expect(loopGrab(300, px)).toBe('new');
    expect(loopGrab(140, undefined)).toBe('new');
    // Too narrow to tell: the nearer end.
    expect(loopGrab(101, { startX: 100, endX: 104 })).toBe('start');
    expect(loopGrab(103, { startX: 100, endX: 104 })).toBe('end');
  });

  it('resizes from an end, on the grid, sending each new range once', () => {
    const g = RulerGesture.begin(context({ loop }), at(190, BAND))!;
    expect(g.kind).toBe('loopBand');
    expect(g.move(at(290, BAND))).toEqual({ type: 'loop', range: { start: 960, end: 2880 } });
    expect(g.move(at(292, BAND))).toBeUndefined();
    expect(g.end(at(292, BAND))).toBeUndefined();
  });

  it('changes nothing when an end is pressed and let go, even off the grid', () => {
    const offGrid = { start: 1000, end: 1900 };
    const g = RulerGesture.begin(context({ loop: offGrid }), at(188, BAND))!;
    expect(g.move(at(188, BAND))).toBeUndefined();
    expect(g.end(at(188, BAND))).toBeUndefined();
  });

  it('swaps the ends when one is dragged past the other', () => {
    const g = RulerGesture.begin(context({ loop }), at(96, BAND))!;
    expect(g.move(at(400, BAND))).toEqual({ type: 'loop', range: { start: 1920, end: 3840 } });
  });

  it('moves the whole loop from its middle, keeping its length, on the grid and never before 0', () => {
    const g = RulerGesture.begin(context({ loop }), at(150, BAND))!;
    expect(g.move(at(260, BAND))).toEqual({ type: 'loop', range: { start: 1920, end: 2880 } });
    expect(g.move(at(-400, BAND))).toEqual({ type: 'loop', range: { start: 0, end: 960 } });
    // With Shift: by exactly as far as the pointer moved.
    expect(g.move(at(155, BAND, true))).toEqual({ type: 'loop', range: { start: 1010, end: 1970 } });
  });

  it('draws a new loop either way across empty band', () => {
    const g = RulerGesture.begin(context({ loop }), at(400, BAND))!;
    expect(g.move(at(401, BAND))).toBeUndefined(); // no length yet on the grid
    expect(g.move(at(600, BAND))).toEqual({ type: 'loop', range: { start: 3840, end: 5760 } });
    const back = RulerGesture.begin(context(), at(400, BAND))!;
    expect(back.move(at(200, BAND))).toEqual({ type: 'loop', range: { start: 1920, end: 3840 } });
  });

  it('does nothing for a click on empty band', () => {
    const g = RulerGesture.begin(context({ loop }), at(400, BAND))!;
    expect(g.end(at(400, BAND))).toBeUndefined();
  });

  it('is not there when the loop cannot be edited, and the ruler still is', () => {
    expect(RulerGesture.begin(context({ canLoop: false }), at(100, BAND))).toBeUndefined();
    expect(RulerGesture.begin(context({ canLoop: false }), at(100, RULER))).toBeDefined();
  });

  it('shows what a press would take hold of', () => {
    const c = context({ loop });
    expect(RulerGesture.hover(c, at(96, BAND))).toBe('ew-resize');
    expect(RulerGesture.hover(c, at(140, BAND))).toBe('grab');
    expect(RulerGesture.hover(c, at(400, BAND))).toBe('text');
    expect(RulerGesture.hover(c, at(400, RULER))).toBe('pointer');
    expect(RulerGesture.hover(c, at(400, 100))).toBe('');
    expect(RulerGesture.hover(c, at(-10, RULER))).toBe('');
  });

  it('snaps through the function it is given', () => {
    const tenth = (t: number): number => Math.round(t / 10) * 10;
    expect(draggedLoop('end', loop, 1000, 1234, tenth)).toEqual({ start: 960, end: 2150 });
    expect(draggedLoop('new', undefined, 1234, 1234, tenth)).toBeUndefined();
  });
});
