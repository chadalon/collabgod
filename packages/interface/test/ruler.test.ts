// SPDX-License-Identifier: GPL-3.0-or-later
//
// What the mouse does on the ruler (#30, #187): a click seeks, on the grid unless Shift is
// held; a drag holds the moment pressed under the pointer, zooming (up and down) and
// panning (sideways) at once, and never seeks; and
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
  rulerPart,
  rulerZoomFactor,
  ZOOM_DEAD_ZONE_PX,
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

  // Away from the start, which the view cannot scroll before.
  const mid = { ...camera, originTick: 20_000 };

  it('zooms time about the moment pressed when the drag goes down or up, and never seeks', () => {
    const g = RulerGesture.begin(context({ camera: mid }), at(100, RULER))!;
    const zoomedIn = cameraOf(g.move(at(100, RULER + 100 + ZOOM_DEAD_ZONE_PX)));
    expect(g.dragging).toBe(true);
    expect(zoomedIn.ticksPerPx).toBeCloseTo(10 / Math.E, 9);
    expect(xToTick(zoomedIn, 100)).toBeCloseTo(21_000, 6);
    const zoomedOut = cameraOf(g.move(at(100, RULER - 50 - ZOOM_DEAD_ZONE_PX)));
    expect(zoomedOut.ticksPerPx).toBeCloseTo(10 * Math.exp(0.5), 9);
    expect(xToTick(zoomedOut, 100)).toBeCloseTo(21_000, 6);
    expect(g.end(at(100, RULER - 50 - ZOOM_DEAD_ZONE_PX))).toBeUndefined();
  });

  it('pans sideways without zooming while the drag stays within a few pixels up or down', () => {
    const g = RulerGesture.begin(context({ camera: { ...camera, originTick: 5000 } }), at(100, RULER))!;
    const panned = cameraOf(g.move(at(150, RULER + ZOOM_DEAD_ZONE_PX)));
    expect(panned.ticksPerPx).toBe(10);
    expect(panned.originTick).toBe(4500);
    expect(panned.scrollY).toBe(0);
    expect(cameraOf(g.move(at(80, RULER - ZOOM_DEAD_ZONE_PX))).originTick).toBe(5200);
    expect(g.end(at(80, RULER))).toBeUndefined();
  });

  it('zooms and pans at once, keeping the moment pressed under the pointer', () => {
    const g = RulerGesture.begin(context({ camera: mid }), at(100, RULER))!;
    for (const [x, y] of [
      [300, RULER + 110],
      [40, RULER + 30],
      [500, RULER - 80],
    ] as const) {
      const view = cameraOf(g.move(at(x, y)));
      expect(view.ticksPerPx).toBeCloseTo(10 / rulerZoomFactor(y - RULER), 9);
      expect(xToTick(view, x)).toBeCloseTo(21_000, 6);
    }
    // Back where it began: the view it began with.
    const back = cameraOf(g.move(at(100, RULER)));
    expect(back.ticksPerPx).toBeCloseTo(10, 9);
    expect(back.originTick).toBeCloseTo(20_000, 6);
  });

  it('cannot scroll the view before the start', () => {
    const g = RulerGesture.begin(context(), at(100, RULER))!;
    expect(cameraOf(g.move(at(400, RULER))).originTick).toBe(0);
  });

  it('counts a few pixels up or down as no zoom, and the rest from there', () => {
    expect(rulerZoomFactor(0)).toBe(1);
    expect(rulerZoomFactor(ZOOM_DEAD_ZONE_PX)).toBe(1);
    expect(rulerZoomFactor(-ZOOM_DEAD_ZONE_PX)).toBe(1);
    expect(rulerZoomFactor(ZOOM_DEAD_ZONE_PX + 100)).toBeCloseTo(Math.E, 9);
    expect(rulerZoomFactor(-ZOOM_DEAD_ZONE_PX - 100)).toBeCloseTo(1 / Math.E, 9);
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
