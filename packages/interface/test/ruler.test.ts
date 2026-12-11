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
  DragPointer,
  EDGE_PUSH_PX_PER_S,
  draggedLoop,
  LOOP_BAND_HEIGHT,
  loopGrab,
  type RulerContext,
  type RulerEffect,
  RulerGesture,
  rulerPart,
  rulerZoomFactor,
  screenEdge,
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
const at = (x: number, y: number, shift = false, alt = false) => ({ x, y, shift, alt });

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

  it('zooms in on a short project from far out, taking bar 1 off the left and holding the moment pressed (#187)', () => {
    // 20 bars of content, and a view of 100 bars: half the screen is more than all of it.
    const bar = 3840;
    const short = { endTick: 20 * bar, tracks: 4, width: 1000, height: 400 };
    const far: Camera = { ...camera, ticksPerPx: (100 * bar) / 1000 };
    // At bar 16, inside the content.
    const press = at(150, RULER);
    const held = xToTick(far, press.x);
    const gesture = RulerGesture.begin(context({ camera: far, bounds: short }), press)!;
    for (const dy of [20, 60, 120, 200]) {
      const view = cameraOf(gesture.move(at(press.x, RULER + dy)));
      expect(view.ticksPerPx).toBeLessThan(far.ticksPerPx);
      expect(view.originTick).toBeGreaterThan(0);
      expect(xToTick(view, press.x)).toBeCloseTo(held, 6);
    }
  });

  it('zooms out and in about the end of a short project without catching it on the screen (#187)', () => {
    const bar = 3840;
    const short = { endTick: 20 * bar, tracks: 4, width: 1000, height: 400 };
    const near: Camera = { ...camera, originTick: 16 * bar, ticksPerPx: (8 * bar) / 1000 };
    const press = at(600, RULER);
    const held = xToTick(near, press.x);
    const gesture = RulerGesture.begin(context({ camera: near, bounds: short }), press)!;
    for (const dy of [-20, -60, -100, 40, 120]) {
      const view = cameraOf(gesture.move(at(press.x, RULER + dy)));
      expect(xToTick(view, press.x)).toBeCloseTo(held, 6);
    }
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

  it('takes an end near it, the loop between its ends with Alt, and a new loop anywhere else (#187)', () => {
    const px = { startX: 96, endX: 192 };
    expect(loopGrab(93, px)).toBe('start');
    expect(loopGrab(100, px)).toBe('start');
    expect(loopGrab(190, px)).toBe('end');
    expect(loopGrab(196, px)).toBe('end');
    expect(loopGrab(96, px, true)).toBe('start');
    // Between its ends, a new loop is drawn over it; with Alt, it moves.
    expect(loopGrab(140, px)).toBe('new');
    expect(loopGrab(140, px, true)).toBe('move');
    expect(loopGrab(50, px, true)).toBe('new');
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

  it('turns the loop on or off for a click on it, its ends too, and changes no range (#187)', () => {
    const offGrid = { start: 1000, end: 1900 };
    const end = RulerGesture.begin(context({ loop: offGrid }), at(188, BAND))!;
    expect(end.move(at(188, BAND))).toBeUndefined();
    expect(end.end(at(188, BAND))).toEqual({ type: 'loopToggle' });
    // A wobble short of a drag is still a click.
    const middle = RulerGesture.begin(context({ loop }), at(150, BAND))!;
    expect(middle.move(at(150 + DRAG_THRESHOLD_PX - 1, BAND))).toBeUndefined();
    expect(middle.end(at(150 + DRAG_THRESHOLD_PX - 1, BAND))).toEqual({ type: 'loopToggle' });
    const alt = RulerGesture.begin(context({ loop }), at(150, BAND, false, true))!;
    expect(alt.end(at(150, BAND, false, true))).toEqual({ type: 'loopToggle' });
  });

  it('draws a new loop over the old one from between its ends (#187)', () => {
    const g = RulerGesture.begin(context({ loop }), at(120, BAND))!;
    expect(g.move(at(300, BAND))).toEqual({ type: 'loop', range: { start: 960, end: 2880 } });
    expect(g.end(at(300, BAND))).toBeUndefined();
  });

  it('swaps the ends when one is dragged past the other', () => {
    const g = RulerGesture.begin(context({ loop }), at(96, BAND))!;
    expect(g.move(at(400, BAND))).toEqual({ type: 'loop', range: { start: 1920, end: 3840 } });
  });

  it('moves the whole loop from its middle with Alt, keeping its length, on the grid and never before 0', () => {
    const g = RulerGesture.begin(context({ loop }), at(150, BAND, false, true))!;
    expect(g.move(at(260, BAND, false, true))).toEqual({ type: 'loop', range: { start: 1920, end: 2880 } });
    expect(g.move(at(-400, BAND, false, true))).toEqual({ type: 'loop', range: { start: 0, end: 960 } });
    // With Shift: by exactly as far as the pointer moved.
    expect(g.move(at(155, BAND, true, true))).toEqual({ type: 'loop', range: { start: 1010, end: 1970 } });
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
    expect(RulerGesture.hover(c, at(140, BAND))).toBe('text');
    expect(RulerGesture.hover(c, at(140, BAND, false, true))).toBe('grab');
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

describe('a drag with no edge to the screen', () => {
  const mid = { ...camera, originTick: 20_000 };

  it('held at the top of the screen, goes on zooming out at a steady rate', () => {
    const g = RulerGesture.begin(context({ camera: mid }), at(100, RULER))!;
    // Up to the top of the screen, 20 px above where it began.
    const atTop = cameraOf(g.move(at(100, RULER - 20)));
    const held = cameraOf(g.push(0, -1, 100));
    const longer = cameraOf(g.push(0, -1, 100));
    const step = (EDGE_PUSH_PX_PER_S * 100) / 1000;
    expect(held.ticksPerPx / atTop.ticksPerPx).toBeCloseTo(Math.exp(step / 100), 9);
    expect(longer.ticksPerPx / held.ticksPerPx).toBeCloseTo(Math.exp(step / 100), 9);
    // About the moment pressed, still under the pointer.
    expect(xToTick(longer, 100)).toBeCloseTo(21_000, 6);
    // Moving the pointer on from there carries on from how far the hold took it.
    expect(cameraOf(g.move(at(100, RULER - 20))).ticksPerPx).toBeCloseTo(longer.ticksPerPx, 9);
  });

  it('held at the side of the screen, goes on panning', () => {
    const g = RulerGesture.begin(context({ camera: mid }), at(100, RULER))!;
    const before = cameraOf(g.move(at(10, RULER)));
    const after = cameraOf(g.push(-1, 0, 100));
    expect(after.originTick - before.originTick).toBeCloseTo(((EDGE_PUSH_PX_PER_S * 100) / 1000) * 10, 6);
    expect(after.ticksPerPx).toBe(10);
  });

  it('pushes nothing for a click, a loop edit, no edge, or a long gap between frames', () => {
    const click = RulerGesture.begin(context({ camera: mid }), at(100, RULER))!;
    expect(click.push(0, -1, 100)).toBeUndefined();
    expect(click.end(at(100, RULER))).toEqual({ type: 'seek', tick: 21_120 });
    const loop = RulerGesture.begin(context({ camera: mid }), at(100, BAND))!;
    loop.move(at(300, BAND));
    expect(loop.push(1, 0, 100)).toBeUndefined();
    const drag = RulerGesture.begin(context({ camera: mid }), at(100, RULER))!;
    drag.move(at(100, RULER - 20));
    expect(drag.push(0, 0, 100)).toBeUndefined();
    // A frame 2 s after the last, as after the window was hidden, pushes as one of 100 ms.
    const slow = cameraOf(drag.push(0, -1, 2000));
    const step = (EDGE_PUSH_PX_PER_S * 100) / 1000;
    expect(slow.ticksPerPx).toBeCloseTo(10 / rulerZoomFactor(-20 - step), 9);
  });

  it('knows the pointer is at an edge of the screen, past a menu bar or task bar too', () => {
    // A Mac's main screen: a 25 px menu bar above the area windows use.
    const mac = { left: 0, top: 25, width: 1440, height: 875 };
    expect(screenEdge({ x: 700, y: 0 }, mac)).toEqual({ x: 0, y: -1 });
    expect(screenEdge({ x: 700, y: 26 }, mac)).toEqual({ x: 0, y: -1 });
    expect(screenEdge({ x: 700, y: 300 }, mac)).toEqual({ x: 0, y: 0 });
    expect(screenEdge({ x: 0, y: 300 }, mac)).toEqual({ x: -1, y: 0 });
    expect(screenEdge({ x: 1439, y: 899 }, mac)).toEqual({ x: 1, y: 1 });
    // A screen to the left of the main one.
    expect(screenEdge({ x: -1920, y: 500 }, { left: -1920, top: 0, width: 1920, height: 1040 })).toEqual({
      x: -1,
      y: 0,
    });
    expect(screenEdge({ x: 5, y: 5 }, { left: 0, top: 0, width: 0, height: 0 })).toEqual({ x: 0, y: 0 });
  });

  it('follows the pointer, adds up its movement while locked, and makes no jump as the lock comes and goes', () => {
    const p = new DragPointer({ x: 300, y: 10 });
    const ev = (offsetX: number, offsetY: number, movementX = 0, movementY = 0) => ({
      offsetX,
      offsetY,
      movementX,
      movementY,
    });
    expect(p.moved(ev(310, 4), false)).toEqual({ x: 310, y: 4 });
    // Locked: the pointer stays where it was on screen, and only its movement counts.
    expect(p.moved(ev(310, 4, 0, -30), true)).toEqual({ x: 310, y: -26 });
    expect(p.moved(ev(310, 4, 5, -40), true)).toEqual({ x: 315, y: -66 });
    // A glitch as a lock begins is left out.
    expect(p.moved(ev(310, 4, 4000, -9000), true)).toEqual({ x: 315, y: -66 });
    // The lock let go (Escape): the next place on the canvas is a new base, not a jump.
    expect(p.moved(ev(200, 150), false)).toEqual({ x: 315, y: -66 });
    expect(p.moved(ev(210, 140), false)).toEqual({ x: 325, y: -76 });
  });
});
