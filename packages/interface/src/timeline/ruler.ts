// SPDX-License-Identifier: GPL-3.0-or-later
//
// What the mouse does on the ruler (#30, #187): pure, so its rules are tested without a
// browser. `Timeline` hands it the pointer and carries out what it returns. The ruler has
// two parts:
//
// - The ruler itself, with the bar numbers. A click moves the playhead there. A drag takes
//   hold of the moment pressed, as Ableton Live's and Bitwig's rulers do: it stays under the
//   pointer, so sideways pans, and up or down zooms time about it (down zooms in), both at
//   once. A few pixels up or down count for nothing, so a sideways pan does not zoom.
//   The ruler is near the top of the screen, so a drag would soon run out of room to zoom
//   out: `Timeline` locks the pointer while it drags where the web view lets it, and the
//   drag follows the mouse's own movement with no edge (`DragPointer`). Where it does not,
//   the drag follows the pointer, and the mouse's movement where the pointer is stopped at
//   the edge of the screen, if the web view reports it there.
//   The playhead is drawn on the ruler only as its tab, on the ruler's bottom edge, over
//   the loop band, so only a press on the tab takes hold of it (`playheadTop` down, within
//   `PLAYHEAD_GRAB_PX` either side): dragging moves the playhead with the pointer, playing
//   or not, seeking as it goes. Above the tab the ruler is the ruler's, so a pan or zoom
//   that starts over the playhead does not take it, and a click there still moves it
//   there. What is drawn on top is what is taken. An end of the loop nearer the press, or
//   as near, wins: a new loop starts at the playhead's bar, so its start is often under
//   the playhead, and must still be draggable.
// - The loop band, along the bottom of the ruler, from the palette's `loopBandTop` down,
//   its bottom line included. Drag an end of the loop to move that end,
//   or anywhere else in the band to draw a new loop, over the old one too; Alt-drag the
//   middle to slide the whole loop. A click on the loop turns it on or off. Everything
//   lands on the grid unless Shift is held, as the playhead does.

import { type Bounds, type Camera, clampCamera, tickToX, xToTick, zoomTime } from './camera';

/** How far the pointer moves before a press is a drag, not a click. */
export const DRAG_THRESHOLD_PX = 4;
/** How near an end of the loop, in pixels, grabs that end. */
export const EDGE_GRAB_PX = 5;
/** How near the playhead, in pixels either side, a press on its tab takes hold of it. */
export const PLAYHEAD_GRAB_PX = 5;
/** A drag of this many pixels down, past the dead zone, zooms in by a factor of e; up zooms out. */
export const ZOOM_PX_PER_E = 100;
/** How far up or down a drag on the ruler goes before it zooms, so a sideways pan does not. */
export const ZOOM_DEAD_ZONE_PX = 6;

/**
 * Which part of the ruler is at `y`, or none below the ruler. The loop band runs from
 * `loopBandTop`, where it is drawn (the palette's `metrics.loopBandTop`), to the ruler's
 * bottom, the line under it included.
 */
export function rulerPart(y: number, rulerHeight: number, loopBandTop: number): 'ruler' | 'loopBand' | undefined {
  if (y < 0 || y >= rulerHeight) return undefined;
  return y >= loopBandTop ? 'loopBand' : 'ruler';
}

/** What a press in the loop band takes hold of. */
export type LoopGrab = 'start' | 'end' | 'move' | 'new';

/**
 * What a press at `x` in the loop band takes: an end of the loop if within
 * `EDGE_GRAB_PX` of it (the nearer, for a loop too narrow to tell), the loop itself
 * between its ends with Alt held, or a new loop anywhere else, over the old one too
 * (#187). `loop` is in pixels.
 */
export function loopGrab(
  x: number,
  loop: { readonly startX: number; readonly endX: number } | undefined,
  alt = false,
): LoopGrab {
  if (loop === undefined || !(loop.endX > loop.startX)) return 'new';
  const toStart = Math.abs(x - loop.startX);
  const toEnd = Math.abs(x - loop.endX);
  if (Math.min(toStart, toEnd) <= EDGE_GRAB_PX) return toStart < toEnd ? 'start' : 'end';
  return alt && x > loop.startX && x < loop.endX ? 'move' : 'new';
}

/** Whether a press at `x` in the loop band is on the loop, its ends included: a click there turns it on or off. */
function onLoop(x: number, loop: { readonly startX: number; readonly endX: number } | undefined): boolean {
  return loop !== undefined && x >= loop.startX - EDGE_GRAB_PX && x <= loop.endX + EDGE_GRAB_PX;
}

/**
 * The loop while a drag in the band goes on. `from` is the loop when the press began,
 * `anchor` the tick pressed and `tick` the tick under the pointer now, both off the grid;
 * `snap` puts a tick on the grid, or leaves it with Shift held. An end moves by as much as
 * the pointer has, so pressing near an end and letting go changes nothing; dragged past the
 * other end, the two swap. The whole loop keeps its length. Returns undefined for a loop
 * with no length, which is not sent.
 */
export function draggedLoop(
  grab: LoopGrab,
  from: { readonly start: number; readonly end: number } | undefined,
  anchor: number,
  tick: number,
  snap: (tick: number) => number,
): { start: number; end: number } | undefined {
  const range = (a: number, b: number): { start: number; end: number } | undefined => {
    const start = Math.max(0, Math.min(a, b));
    const end = Math.max(a, b);
    return end > start ? { start, end } : undefined;
  };
  const moved = tick - anchor;
  if (grab === 'new' || from === undefined) return range(snap(anchor), snap(tick));
  if (grab === 'start') return range(moved === 0 ? from.start : snap(from.start + moved), from.end);
  if (grab === 'end') return range(from.start, moved === 0 ? from.end : snap(from.end + moved));
  if (moved === 0) return range(from.start, from.end);
  const start = Math.max(0, snap(from.start + moved));
  return range(start, start + (from.end - from.start));
}

/** How much a drag `dy` pixels down zooms time: above 1 zooms in, 1 within the dead zone. */
export function rulerZoomFactor(dy: number): number {
  return Math.exp((Math.sign(dy) * Math.max(0, Math.abs(dy) - ZOOM_DEAD_ZONE_PX)) / ZOOM_PX_PER_E);
}

/**
 * The view while a drag on the ruler goes on: `from` zoomed by the drag's height, with the
 * moment that was under `startX` now under `x`. Always from the view as the press found it,
 * so moving the pointer back puts the view back.
 */
export function grabbedView(from: Camera, startX: number, x: number, dy: number, bounds: Bounds): Camera {
  const held = xToTick(from, startX);
  const { ticksPerPx } = zoomTime(from, rulerZoomFactor(dy), startX, bounds);
  return clampCamera({ ...from, ticksPerPx, originTick: held - x * ticksPerPx }, bounds);
}

/** The pointer's look over the ruler, so each part says what a drag there does. */
export function rulerCursor(part: RulerPart | undefined, grab: LoopGrab | undefined): string {
  if (part === 'loopBand') return grab === 'start' || grab === 'end' ? 'ew-resize' : grab === 'move' ? 'grab' : 'text';
  if (part === 'playhead') return 'ew-resize';
  return part === 'ruler' ? 'pointer' : '';
}

/** What a press on the ruler takes hold of: the ruler, the playhead on it, or the loop band. */
export type RulerPart = 'ruler' | 'playhead' | 'loopBand';

/**
 * What a press at `p` takes hold of, or undefined off the ruler: on the playhead's tab, the
 * playhead, unless an end of the loop there is as near or nearer.
 */
function partAt(context: RulerContext, p: RulerPointer): RulerPart | undefined {
  const part = rulerPart(p.y, context.rulerHeight, context.loopBandTop);
  if (part === undefined || context.playhead === undefined || p.y < context.playheadTop) return part;
  const toPlayhead = Math.abs(p.x - tickToX(context.camera, context.playhead));
  if (toPlayhead > PLAYHEAD_GRAB_PX) return part;
  if (part === 'loopBand' && context.canLoop) {
    const loop = loopPixels(context.camera, context.loop);
    if (loop !== undefined && loop.endX > loop.startX) {
      const toEnd = Math.min(Math.abs(p.x - loop.startX), Math.abs(p.x - loop.endX));
      if (toEnd <= EDGE_GRAB_PX && toEnd <= toPlayhead) return part;
    }
  }
  return 'playhead';
}

/** Where the pointer is: `x` from the arrangement's left edge, `y` from the canvas's top. */
export interface RulerPointer {
  readonly x: number;
  readonly y: number;
  /** Shift held: off the grid. */
  readonly shift: boolean;
  /** Alt held: in the loop band, between the loop's ends, moves the loop instead of drawing a new one. */
  readonly alt?: boolean;
}

/** What a ruler gesture reads from the timeline when it begins. */
export interface RulerContext {
  readonly rulerHeight: number;
  /** Where the loop band begins, from the canvas's top: the palette's `metrics.loopBandTop`. */
  readonly loopBandTop: number;
  readonly camera: Camera;
  readonly bounds: Bounds;
  /** `tick` on the grid on screen, or as it is when `on` is false. */
  readonly snap: (tick: number, on: boolean) => number;
  /** Whether the grid is on at all; Shift turns it off for one gesture's moves. */
  readonly snapping: boolean;
  /** The loop range, in ticks, if there is one, on or off. */
  readonly loop: { readonly start: number; readonly end: number } | undefined;
  /** Whether a loop can be edited here at all. */
  readonly canLoop: boolean;
  /** Where the playhead is drawn, in ticks, for a press on it to take hold of it. */
  readonly playhead?: number;
  /**
   * Where the playhead's tab begins, from the canvas's top: the ruler's height less the
   * theme's `playheadTabH`. Only a press from here down takes the playhead.
   */
  readonly playheadTop: number;
}

/** What the timeline does with a gesture's move or end. */
export type RulerEffect =
  | { readonly type: 'camera'; readonly camera: Camera }
  | { readonly type: 'seek'; readonly tick: number }
  | { readonly type: 'loop'; readonly range: { readonly start: number; readonly end: number } }
  | { readonly type: 'loopToggle' };

/**
 * One press on the ruler, from the button going down to its coming up. A press on the
 * ruler is a click (a seek, sent when the button comes up, so a drag never seeks) until
 * it moves `DRAG_THRESHOLD_PX`, and then zooms and pans for the rest of it. A press on the
 * playhead moves it with the pointer, sending each new place once. A press in the loop
 * band edits the loop as it moves, sending each new range once.
 */
export class RulerGesture {
  private moved = false;
  private sent: { start: number; end: number } | undefined;
  /** The playhead's last place sent, while dragging it. */
  private sentTick: number | undefined;

  private constructor(
    private readonly context: RulerContext,
    private readonly part: RulerPart,
    private readonly start: RulerPointer,
    private readonly grab: LoopGrab,
    /** Pressed on the loop: a click turns it on or off. */
    private readonly onTheLoop: boolean,
  ) {
    this.sent = context.loop === undefined ? undefined : { ...context.loop };
  }

  /** The gesture a press at `p` begins, or undefined if it is not on the ruler. */
  static begin(context: RulerContext, p: RulerPointer): RulerGesture | undefined {
    const part = partAt(context, p);
    if (part === undefined || p.x < 0 || p.x > context.bounds.width) return undefined;
    if (part === 'loopBand' && !context.canLoop) return undefined;
    const loop = loopPixels(context.camera, context.loop);
    const grab = part === 'loopBand' ? loopGrab(p.x, loop, p.alt === true) : 'new';
    return new RulerGesture(context, part, p, grab, part === 'loopBand' && onLoop(p.x, loop));
  }

  /** What a press at `p` would take hold of, for the pointer's look before any press. */
  static hover(context: RulerContext, p: RulerPointer): string {
    const part = p.x < 0 ? undefined : partAt(context, p);
    if (part === 'loopBand' && !context.canLoop) return '';
    return rulerCursor(
      part,
      part === 'loopBand' ? loopGrab(p.x, loopPixels(context.camera, context.loop), p.alt === true) : undefined,
    );
  }

  get kind(): RulerPart {
    return this.part;
  }

  /** Whether a press on the ruler has moved far enough to be a drag, not a click. */
  get dragging(): boolean {
    return this.moved;
  }

  move(p: RulerPointer): RulerEffect | undefined {
    if (this.part === 'playhead') {
      this.moved ||= p.x !== this.start.x;
      return this.moved ? this.seekTo(p) : undefined;
    }
    if (this.part === 'loopBand') {
      // A drag from a few pixels on, so a click on the loop is a click, not a loop drawn.
      this.moved ||= Math.abs(p.x - this.start.x) >= DRAG_THRESHOLD_PX;
      return this.moved ? this.loopTo(p) : undefined;
    }
    const dy = p.y - this.start.y;
    this.moved ||= Math.max(Math.abs(p.x - this.start.x), Math.abs(dy)) >= DRAG_THRESHOLD_PX;
    if (!this.moved) return undefined;
    const { camera, bounds } = this.context;
    return { type: 'camera', camera: grabbedView(camera, this.start.x, p.x, dy, bounds) };
  }

  /** The button came up at `p`. */
  end(p: RulerPointer): RulerEffect | undefined {
    // A click on the playhead puts it where it was pressed, as a click elsewhere does.
    if (this.part === 'playhead') return this.seekTo(this.moved ? p : this.start);
    if (this.part === 'loopBand') {
      this.moved ||= Math.abs(p.x - this.start.x) >= DRAG_THRESHOLD_PX;
      if (this.moved) return this.loopTo(p);
      return this.onTheLoop ? { type: 'loopToggle' } : undefined;
    }
    if (this.moved) return undefined;
    const tick = xToTick(this.context.camera, this.start.x);
    return { type: 'seek', tick: Math.max(0, this.context.snap(tick, this.context.snapping && !p.shift)) };
  }

  /** The playhead under the pointer, on the grid unless Shift is held; nothing if it is there already. */
  private seekTo(p: RulerPointer): RulerEffect | undefined {
    const { camera, snapping } = this.context;
    const tick = Math.max(0, this.context.snap(xToTick(camera, p.x), snapping && !p.shift));
    if (tick === this.sentTick) return undefined;
    this.sentTick = tick;
    return { type: 'seek', tick };
  }

  private loopTo(p: RulerPointer): RulerEffect | undefined {
    const { camera, snapping } = this.context;
    const snap = (tick: number): number => this.context.snap(tick, snapping && !p.shift);
    const range = draggedLoop(this.grab, this.context.loop, xToTick(camera, this.start.x), xToTick(camera, p.x), snap);
    if (range === undefined || (range.start === this.sent?.start && range.end === this.sent.end)) return undefined;
    this.sent = range;
    return { type: 'loop', range };
  }
}

function loopPixels(
  camera: Camera,
  loop: { readonly start: number; readonly end: number } | undefined,
): { startX: number; endX: number } | undefined {
  if (loop === undefined) return undefined;
  return { startX: tickToX(camera, loop.start), endX: tickToX(camera, loop.end) };
}

/** A mouse movement larger than this in one event is a glitch, not a movement. */
export const MOVE_LIMIT_PX = 250;

/**
 * Where a drag's pointer would be with no edge to the screen, in the canvas's pixels. While
 * the pointer is locked it stays still on screen and only its movement is reported, which
 * this adds up. Otherwise it follows the pointer by how far it moved, so a lock that starts
 * or ends during the drag makes no jump; where the pointer has not moved on an axis but the
 * mouse has, the pointer is stopped at the edge of the screen, and the mouse's movement
 * counts instead. Nothing goes on by itself while the mouse is still.
 */
export class DragPointer {
  private at: { x: number; y: number };
  private last: { x: number; y: number } | undefined;

  constructor(start: { readonly x: number; readonly y: number }) {
    this.at = { x: start.x, y: start.y };
    this.last = { x: start.x, y: start.y };
  }

  get position(): { readonly x: number; readonly y: number } {
    return this.at;
  }

  /** A pointer event: where it is on the canvas, how far it moved, and whether it is locked. */
  moved(
    e: { readonly offsetX: number; readonly offsetY: number; readonly movementX: number; readonly movementY: number },
    locked: boolean,
  ): { readonly x: number; readonly y: number } {
    // Chromium has been known to report one huge movement as a lock begins.
    const sane = Math.abs(e.movementX) <= MOVE_LIMIT_PX && Math.abs(e.movementY) <= MOVE_LIMIT_PX;
    const mx = sane ? e.movementX : 0;
    const my = sane ? e.movementY : 0;
    if (locked) {
      this.at = { x: this.at.x + mx, y: this.at.y + my };
      this.last = undefined;
    } else {
      if (this.last !== undefined) {
        const dx = e.offsetX - this.last.x;
        const dy = e.offsetY - this.last.y;
        this.at = { x: this.at.x + (dx !== 0 ? dx : mx), y: this.at.y + (dy !== 0 ? dy : my) };
      }
      this.last = { x: e.offsetX, y: e.offsetY };
    }
    return this.at;
  }
}
