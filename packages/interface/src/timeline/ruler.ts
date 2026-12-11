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
//   drag follows the mouse's own movement with no edge; where it does not, holding the
//   pointer at an edge of the screen keeps the drag going that way (`push`).
// - The loop band, along the bottom of the ruler. Drag an end of the loop to move that end,
//   or anywhere else in the band to draw a new loop, over the old one too; Alt-drag the
//   middle to slide the whole loop. A click on the loop turns it on or off. Everything
//   lands on the grid unless Shift is held, as the playhead does.

import { type Bounds, type Camera, clampCamera, tickToX, xToTick, zoomTime } from './camera';

/** The loop band's height, in CSS pixels, at the bottom of the ruler. */
export const LOOP_BAND_HEIGHT = 8;
/** How far the pointer moves before a press is a drag, not a click. */
export const DRAG_THRESHOLD_PX = 4;
/** How near an end of the loop, in pixels, grabs that end. */
export const EDGE_GRAB_PX = 5;
/** A drag of this many pixels down, past the dead zone, zooms in by a factor of e; up zooms out. */
export const ZOOM_PX_PER_E = 100;
/** How far up or down a drag on the ruler goes before it zooms, so a sideways pan does not. */
export const ZOOM_DEAD_ZONE_PX = 6;
/** How fast a drag held at an edge of the screen goes on, in pixels a second. */
export const EDGE_PUSH_PX_PER_S = 300;

/** Which part of the ruler is at `y`, or none below the ruler. */
export function rulerPart(y: number, rulerHeight: number): 'ruler' | 'loopBand' | undefined {
  if (y < 0 || y >= rulerHeight) return undefined;
  return y >= rulerHeight - LOOP_BAND_HEIGHT ? 'loopBand' : 'ruler';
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
export function rulerCursor(part: 'ruler' | 'loopBand' | undefined, grab: LoopGrab | undefined): string {
  if (part === 'loopBand') return grab === 'start' || grab === 'end' ? 'ew-resize' : grab === 'move' ? 'grab' : 'text';
  return part === 'ruler' ? 'pointer' : '';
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
 * it moves `DRAG_THRESHOLD_PX`, and then zooms and pans for the rest of it. A press in
 * the loop band edits the loop as it moves, sending each new range once.
 */
export class RulerGesture {
  private moved = false;
  private last: RulerPointer;
  /** How far holding the pointer at an edge has carried the drag past where the pointer is. */
  private pushedX = 0;
  private pushedY = 0;
  private sent: { start: number; end: number } | undefined;

  private constructor(
    private readonly context: RulerContext,
    private readonly part: 'ruler' | 'loopBand',
    private readonly start: RulerPointer,
    private readonly grab: LoopGrab,
    /** Pressed on the loop: a click turns it on or off. */
    private readonly onTheLoop: boolean,
  ) {
    this.sent = context.loop === undefined ? undefined : { ...context.loop };
    this.last = start;
  }

  /** The gesture a press at `p` begins, or undefined if it is not on the ruler. */
  static begin(context: RulerContext, p: RulerPointer): RulerGesture | undefined {
    const part = rulerPart(p.y, context.rulerHeight);
    if (part === undefined || p.x < 0 || p.x > context.bounds.width) return undefined;
    if (part === 'loopBand' && !context.canLoop) return undefined;
    const loop = loopPixels(context.camera, context.loop);
    const grab = part === 'loopBand' ? loopGrab(p.x, loop, p.alt === true) : 'new';
    return new RulerGesture(context, part, p, grab, part === 'loopBand' && onLoop(p.x, loop));
  }

  /** What a press at `p` would take hold of, for the pointer's look before any press. */
  static hover(context: RulerContext, p: RulerPointer): string {
    const part = p.x < 0 ? undefined : rulerPart(p.y, context.rulerHeight);
    if (part === 'loopBand' && !context.canLoop) return '';
    return rulerCursor(
      part,
      part === 'loopBand' ? loopGrab(p.x, loopPixels(context.camera, context.loop), p.alt === true) : undefined,
    );
  }

  get kind(): 'ruler' | 'loopBand' {
    return this.part;
  }

  /** Whether a press on the ruler has moved far enough to be a drag, not a click. */
  get dragging(): boolean {
    return this.moved;
  }

  move(p: RulerPointer): RulerEffect | undefined {
    this.last = p;
    if (this.part === 'loopBand') {
      // A drag from a few pixels on, so a click on the loop is a click, not a loop drawn.
      this.moved ||= Math.abs(p.x - this.start.x) >= DRAG_THRESHOLD_PX;
      return this.moved ? this.loopTo(p) : undefined;
    }
    const x = p.x + this.pushedX;
    const dy = p.y + this.pushedY - this.start.y;
    this.moved ||= Math.max(Math.abs(x - this.start.x), Math.abs(dy)) >= DRAG_THRESHOLD_PX;
    if (!this.moved) return undefined;
    const { camera, bounds } = this.context;
    return { type: 'camera', camera: grabbedView(camera, this.start.x, x, dy, bounds) };
  }

  /**
   * The pointer is held at an edge of the screen, which it cannot pass, for `ms`: the drag
   * goes on that way as if it had, `edgeX` and `edgeY` each -1 (left, top), 1 or 0. Only a
   * drag on the ruler that has begun, never a click or a loop edit.
   */
  push(edgeX: -1 | 0 | 1, edgeY: -1 | 0 | 1, ms: number): RulerEffect | undefined {
    if (this.part !== 'ruler' || !this.moved || (edgeX === 0 && edgeY === 0) || !(ms > 0)) return undefined;
    // A long gap between frames, as when the window was hidden, is not a long hold.
    const px = (EDGE_PUSH_PX_PER_S * Math.min(ms, 100)) / 1000;
    this.pushedX += edgeX * px;
    this.pushedY += edgeY * px;
    return this.move(this.last);
  }

  /** The button came up at `p`. */
  end(p: RulerPointer): RulerEffect | undefined {
    if (this.part === 'loopBand') {
      this.moved ||= Math.abs(p.x - this.start.x) >= DRAG_THRESHOLD_PX;
      if (this.moved) return this.loopTo(p);
      return this.onTheLoop ? { type: 'loopToggle' } : undefined;
    }
    if (this.moved) return undefined;
    const tick = xToTick(this.context.camera, this.start.x);
    return { type: 'seek', tick: Math.max(0, this.context.snap(tick, this.context.snapping && !p.shift)) };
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

/**
 * Which edge of the screen the pointer is held at, if any, from its place on the screen and
 * the screen's area that windows can use (`screen.availLeft` and so on). The pointer can
 * reach past that area, onto a menu bar or task bar at the edge, so anything past it, or
 * within `EDGE_SLACK_PX` of its edge, counts as at that edge.
 */
export function screenEdge(
  at: { readonly x: number; readonly y: number },
  area: { readonly left: number; readonly top: number; readonly width: number; readonly height: number },
): { x: -1 | 0 | 1; y: -1 | 0 | 1 } {
  const side = (v: number, low: number, size: number): -1 | 0 | 1 =>
    v <= low + EDGE_SLACK_PX ? -1 : v >= low + size - 1 - EDGE_SLACK_PX ? 1 : 0;
  if (!(area.width > 0 && area.height > 0)) return { x: 0, y: 0 };
  return { x: side(at.x, area.left, area.width), y: side(at.y, area.top, area.height) };
}

/** How near the edge of the screen's area the pointer must be to count as held there. */
export const EDGE_SLACK_PX = 1;

/** A mouse movement larger than this in one event while locked is a glitch, not a movement. */
export const LOCKED_MOVE_LIMIT_PX = 250;

/**
 * Where a drag's pointer would be with no edge to the screen, in the canvas's pixels. While
 * the pointer is locked it stays still on screen and only its movement is reported, which
 * this adds up; otherwise it follows the pointer by how far it moved, so a lock that starts
 * or ends during the drag makes no jump.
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
    if (locked) {
      // Chromium has been known to report one huge movement as a lock begins.
      if (Math.abs(e.movementX) <= LOCKED_MOVE_LIMIT_PX && Math.abs(e.movementY) <= LOCKED_MOVE_LIMIT_PX) {
        this.at = { x: this.at.x + e.movementX, y: this.at.y + e.movementY };
      }
      this.last = undefined;
    } else {
      if (this.last !== undefined)
        this.at = { x: this.at.x + e.offsetX - this.last.x, y: this.at.y + e.offsetY - this.last.y };
      this.last = { x: e.offsetX, y: e.offsetY };
    }
    return this.at;
  }
}
