// SPDX-License-Identifier: GPL-3.0-or-later
//
// What the mouse does on the ruler (#30, #187): a click seeks, on the grid unless Shift is
// held; a drag holds the moment pressed under the pointer, zooming (up and down) and
// panning (sideways) at once, and never seeks; and
// the loop band along the bottom resizes, moves or draws the loop.

import { describe, expect, it } from 'vitest';
import { type Camera, xToTick } from '../src/timeline/camera';
import { defaultPalette } from '../src/timeline/palette';
import {
  DRAG_THRESHOLD_PX,
  DragPointer,
  draggedLoop,
  EDGE_GRAB_PX,
  loopGrab,
  PLAYHEAD_GRAB_PX,
  type RulerContext,
  type RulerEffect,
  RulerGesture,
  rulerPart,
  rulerZoomFactor,
  ZOOM_DEAD_ZONE_PX,
} from '../src/timeline/ruler';

const GRID = 960;
const camera: Camera = { originTick: 0, ticksPerPx: 10, scrollY: 0, trackHeight: 72 };
// Ink's ruler: 28 px, the loop band from y 19 (28 - its 1 px bottom line - the band's 8).
const BAND_TOP = 19;
// The playhead's tab: Ink's 10 px, flush with the ruler's bottom.
const TAB_TOP = 18;
const context = (extra: Partial<RulerContext> = {}): RulerContext => ({
  rulerHeight: 28,
  loopBandTop: BAND_TOP,
  camera,
  bounds: { endTick: 1_000_000, tracks: 4, width: 1000, height: 400 },
  snap: (tick, on) => (on ? Math.round(tick / GRID) * GRID : Math.round(tick)),
  snapping: true,
  loop: undefined,
  canLoop: true,
  playheadTop: TAB_TOP,
  ...extra,
});
const RULER = 10;
const BAND = 23;
const at = (x: number, y: number, shift = false, alt = false) => ({ x, y, shift, alt });

function cameraOf(effect: RulerEffect | undefined): Camera {
  if (effect?.type !== 'camera') throw new Error(`expected a camera move, got ${JSON.stringify(effect)}`);
  return effect.camera;
}

describe('the ruler', () => {
  it('has the loop band along its bottom, where it is drawn, and nothing below it', () => {
    // The palette says where the band is drawn (layout.test.ts checks the drawing follows it).
    expect(defaultPalette.metrics.rulerHeight).toBe(28);
    expect(defaultPalette.metrics.loopBandTop).toBe(BAND_TOP);
    expect(rulerPart(0, 28, BAND_TOP)).toBe('ruler');
    expect(rulerPart(BAND_TOP - 1, 28, BAND_TOP)).toBe('ruler');
    // The band's top drawn row, and the ruler's bottom line under it.
    expect(rulerPart(BAND_TOP, 28, BAND_TOP)).toBe('loopBand');
    expect(rulerPart(27, 28, BAND_TOP)).toBe('loopBand');
    expect(rulerPart(28, 28, BAND_TOP)).toBeUndefined();
    expect(defaultPalette.metrics.rulerHeight - defaultPalette.theme.size.playheadTabH).toBe(TAB_TOP);
    expect(rulerPart(-1, 28, BAND_TOP)).toBeUndefined();
    expect(RulerGesture.begin(context(), at(100, BAND_TOP))?.kind).toBe('loopBand');
    expect(RulerGesture.begin(context(), at(100, BAND_TOP - 1))?.kind).toBe('ruler');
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

describe('the playhead on the ruler', () => {
  // The playhead at tick 2,000: 200 px in. Its tab is drawn from y 18 to the ruler's bottom.
  const withPlayhead = context({ playhead: 2000 });

  it('is taken hold of by a press on its tab or a few pixels either side, and nowhere else', () => {
    for (const y of [TAB_TOP, BAND, 27]) {
      expect(RulerGesture.begin(withPlayhead, at(200, y))?.kind).toBe('playhead');
      expect(RulerGesture.begin(withPlayhead, at(200 + PLAYHEAD_GRAB_PX, y))?.kind).toBe('playhead');
      expect(RulerGesture.begin(withPlayhead, at(200 - PLAYHEAD_GRAB_PX, y))?.kind).toBe('playhead');
    }
    // Beside the tab, the band is the loop's.
    expect(RulerGesture.begin(withPlayhead, at(200 + PLAYHEAD_GRAB_PX + 1, BAND))?.kind).toBe('loopBand');
    expect(RulerGesture.hover(withPlayhead, at(201, BAND))).toBe('ew-resize');
    expect(RulerGesture.hover(withPlayhead, at(202, TAB_TOP))).toBe('ew-resize');
  });

  it('is not taken above its tab, where it is not drawn: the ruler pans, zooms and seeks there', () => {
    for (const y of [0, RULER, TAB_TOP - 1]) {
      expect(RulerGesture.begin(withPlayhead, at(200, y))?.kind).toBe('ruler');
      expect(RulerGesture.hover(withPlayhead, at(200, y))).toBe('pointer');
    }
    // A drag that starts over the playhead pans the view, and never seeks.
    const pan = RulerGesture.begin(withPlayhead, at(200, RULER))!;
    expect(pan.move(at(260, RULER))?.type).toBe('camera');
    expect(pan.end(at(260, RULER))).toBeUndefined();
    // A click there still moves the playhead there, on the grid.
    expect(RulerGesture.begin(withPlayhead, at(203, RULER))!.end(at(203, RULER))).toEqual({ type: 'seek', tick: 1920 });
  });

  it('leaves an end of the loop under it to the loop in the band', () => {
    // Loop pressed with the playhead on a bar line: the loop starts under the playhead.
    const onStart = context({ playhead: 1920, loop: { start: 1920, end: 5760 } });
    for (const x of [192 - EDGE_GRAB_PX, 192, 192 + EDGE_GRAB_PX]) {
      const g = RulerGesture.begin(onStart, at(x, BAND))!;
      expect(g.kind).toBe('loopBand');
      expect(RulerGesture.hover(onStart, at(x, BAND))).toBe('ew-resize');
    }
    // Dragging it moves the loop's start, not the playhead.
    const g = RulerGesture.begin(onStart, at(192, BAND))!;
    expect(g.move(at(96, BAND))).toEqual({ type: 'loop', range: { start: 960, end: 5760 } });
    // A click there turns the loop on or off.
    expect(RulerGesture.begin(onStart, at(192, BAND))!.end(at(192, BAND))).toEqual({ type: 'loopToggle' });
    // The row of the tab above the band is the playhead's.
    expect(RulerGesture.begin(onStart, at(192, TAB_TOP))?.kind).toBe('playhead');
    // The same for the loop's end.
    const onEnd = context({ playhead: 5760, loop: { start: 1920, end: 5760 } });
    expect(RulerGesture.begin(onEnd, at(576, BAND))?.kind).toBe('loopBand');
    // The nearer of the two wins: here the playhead, 4 px right of the loop's start.
    const near = context({ playhead: 1960, loop: { start: 1920, end: 5760 } });
    expect(RulerGesture.begin(near, at(196, BAND))?.kind).toBe('playhead');
    expect(RulerGesture.begin(near, at(193, BAND))?.kind).toBe('loopBand');
    // With no loop to edit here, the band is the playhead's near it.
    expect(RulerGesture.begin({ ...onStart, canLoop: false }, at(192, BAND))?.kind).toBe('playhead');
  });

  it('moves with the pointer on the grid, sending each new place once, and never zooms', () => {
    const g = RulerGesture.begin(withPlayhead, at(200, BAND))!;
    // Up and to the right: still the playhead, never the view.
    expect(g.move(at(290, BAND - 40))).toEqual({ type: 'seek', tick: 2880 });
    expect(g.move(at(291, BAND - 60))).toBeUndefined();
    // Still nearest the same grid line.
    expect(g.move(at(300, BAND))).toBeUndefined();
    expect(g.move(at(340, BAND))).toEqual({ type: 'seek', tick: 3840 });
    // Shift: between grid lines.
    expect(g.move(at(345, BAND, true))).toEqual({ type: 'seek', tick: 3450 });
    // Never before the start.
    expect(g.move(at(0, BAND))).toEqual({ type: 'seek', tick: 0 });
    // Where it already is when the button comes up: nothing more.
    expect(g.end(at(0, BAND))).toBeUndefined();
  });

  it('is put where it was pressed by a click on its tab, as a click anywhere on the ruler does', () => {
    const g = RulerGesture.begin(withPlayhead, at(203, BAND))!;
    expect(g.end(at(203, BAND))).toEqual({ type: 'seek', tick: 1920 });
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
  const ev = (offsetX: number, offsetY: number, movementX = 0, movementY = 0) => ({
    offsetX,
    offsetY,
    movementX,
    movementY,
  });

  it('follows the pointer, adds up its movement while locked, and makes no jump as the lock comes and goes', () => {
    const p = new DragPointer({ x: 300, y: 10 });
    expect(p.moved(ev(310, 4, 10, -6), false)).toEqual({ x: 310, y: 4 });
    // Locked: the pointer stays where it was on screen, and only its movement counts.
    expect(p.moved(ev(310, 4, 0, -30), true)).toEqual({ x: 310, y: -26 });
    expect(p.moved(ev(310, 4, 5, -40), true)).toEqual({ x: 315, y: -66 });
    // A glitch as a lock begins is left out.
    expect(p.moved(ev(310, 4, 4000, -9000), true)).toEqual({ x: 315, y: -66 });
    // The lock let go (Escape): the next place on the canvas is a new base, not a jump.
    expect(p.moved(ev(200, 150), false)).toEqual({ x: 315, y: -66 });
    expect(p.moved(ev(210, 140, 10, -10), false)).toEqual({ x: 325, y: -76 });
  });

  it('follows the pointer past the window, and goes no further while the mouse is still', () => {
    const p = new DragPointer({ x: 300, y: 10 });
    // Up out of the window, over a menu bar: the pointer goes on reporting where it is.
    expect(p.moved(ev(300, -20, 0, -30), false)).toEqual({ x: 300, y: -20 });
    expect(p.moved(ev(300, -45, 0, -25), false)).toEqual({ x: 300, y: -45 });
    // Held there with the mouse still: nothing more.
    expect(p.moved(ev(300, -45), false)).toEqual({ x: 300, y: -45 });
    expect(p.moved(ev(300, -45), false)).toEqual({ x: 300, y: -45 });
    // Back down, by the pointer.
    expect(p.moved(ev(300, -5, 0, 40), false)).toEqual({ x: 300, y: -5 });
  });

  it('stopped at the edge of the screen, follows the mouse on that axis only', () => {
    const p = new DragPointer({ x: 300, y: 10 });
    expect(p.moved(ev(300, -50, 0, -60), false)).toEqual({ x: 300, y: -50 });
    // At the top of the screen the pointer stays put, but the mouse goes on up.
    expect(p.moved(ev(300, -50, 0, -20), false)).toEqual({ x: 300, y: -70 });
    // Sideways as well: x follows the pointer, y the mouse.
    expect(p.moved(ev(312, -50, 12, -15), false)).toEqual({ x: 312, y: -85 });
    // A glitch is left out here too.
    expect(p.moved(ev(312, -50, 0, -5000), false)).toEqual({ x: 312, y: -85 });
    // Down again: the pointer leaves the edge and is followed as before.
    expect(p.moved(ev(312, -30, 0, 20), false)).toEqual({ x: 312, y: -65 });
  });

  it('zooms out by how far the mouse moved, wherever the pointer stopped', () => {
    const mid = { ...camera, originTick: 20_000 };
    const g = RulerGesture.begin(context({ camera: mid }), at(100, RULER))!;
    const p = new DragPointer({ x: 100, y: RULER });
    const pointer = (e: ReturnType<typeof ev>) => {
      const q = p.moved(e, false);
      return at(q.x, q.y);
    };
    g.move(pointer(ev(100, RULER - 20, 0, -20)));
    const pinned = cameraOf(g.move(pointer(ev(100, RULER - 20, 0, -80))));
    expect(pinned.ticksPerPx).toBeCloseTo(10 / rulerZoomFactor(-100), 9);
    // About the moment pressed, still under the pointer.
    expect(xToTick(pinned, 100)).toBeCloseTo(21_000, 6);
  });
});
