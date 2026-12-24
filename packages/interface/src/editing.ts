// SPDX-License-Identifier: GPL-3.0-or-later
//
// Editing clips on the timeline (#32, DAW-2): which part of a clip the pointer is on, the one
// operation each gesture makes, and the preview a drag shows while it moves. Pure: no DOM,
// bridge or engine, so the tests run every gesture without a page.
//
// Every gesture is one operation (`gestureChange`), made once, when the pointer is let go: one
// undo step. While it moves, the timeline and the engine show a preview, a copy of the session
// with that operation applied (`Preview`), never the session itself, so nothing is sent or saved
// until the gesture ends (engine-projection finding 6). A gesture that makes several changes,
// such as moving a clip onto a new track, makes them as one `batch` (ADR-0025).

import {
  type BatchPart,
  type Change,
  type Clip,
  type ClipId,
  effectiveFades,
  fadeExponent,
  fileTimeAt,
  MAX_CLIP_GAIN_DB,
  MAX_FADE_CURVE,
  MIN_CLIP_GAIN_DB,
  MIN_FADE_CURVE,
  type NewClip,
  type RejectReason,
  Session,
  type SessionView,
  type SingleChange,
  secondsToTicks,
  type TrackId,
  ticksToSeconds,
  trackPositionAt,
} from '@collabgod/session';
import { type Camera, rowToY, tickToX } from './timeline/camera';
import { type ClipGeometry, clipHeight, defaultPalette, hasStrip } from './timeline/palette';

/** Which part of a clip the pointer is on, and so what dragging it does. */
export type ClipPart = 'body' | 'left' | 'right' | 'fadeIn' | 'fadeOut' | 'fadeInCurve' | 'fadeOutCurve' | 'gain';

export interface ClipHit {
  readonly clipId: ClipId;
  readonly part: ClipPart;
}

/** Sizes of the parts of a clip that are handles, in CSS pixels. */
export const handles = {
  /** How far from a clip's edge a press trims it. */
  edge: 6,
  /** A fade or gain handle: a square this wide at the top of the clip. */
  size: 8,
  /**
   * A clip narrower than this has no edges inside it, only a body to move; its edges are just
   * outside it instead. It has no gain handle below `minWidthForGain`.
   */
  minWidthForEdges: 18,
  minWidthForGain: 40,
  /** How near a fade's curve a press grabs it, in CSS pixels. */
  curve: 5,
  /** A fade narrower than this has no curve to grab: it is all but an edge. */
  minWidthForCurve: 8,
} as const;

/** Where a clip is drawn, in CSS pixels inside the arrangement, as the clip shader places it. */
export interface ClipBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** Where the fade handles are, from the clip's left edge. */
  readonly fadeInX: number;
  readonly fadeOutX: number;
  /** Where the waveform, and each fade's curve, begins below the clip's top: under its name strip. */
  readonly bodyTop: number;
  /** Where they end, below the clip's top: a pad above its bottom. */
  readonly bodyBottom: number;
  /** Each fade's exponent, as the shader draws its curve (`fadeExponent`, #198). */
  readonly fadeInExponent: number;
  readonly fadeOutExponent: number;
}

/**
 * A clip's box from where it is in time and in its lane as the palette places it (`palette.ts`,
 * Signal Ink unless given): from its start to its end, and from the clip's inset below the
 * lane's top to its inset above the lane's seam.
 */
export function clipBox(
  clip: Clip,
  row: number,
  camera: Camera,
  geometry: ClipGeometry = defaultPalette.clip,
): ClipBox {
  const x = tickToX(camera, clip.start);
  const width = Math.max(clip.length / camera.ticksPerPx, 1);
  const fades = effectiveFades(clip);
  const height = clipHeight(geometry, camera.trackHeight);
  // As the clip shader finds its waveform's area, under the name strip if it has one.
  const strip = hasStrip(geometry, camera.trackHeight) && width - 2 * geometry.line >= geometry.stripW;
  const bodyBottom = Math.max(height - geometry.wavePad, 1);
  return {
    x,
    y: rowToY(camera, row) + geometry.inset,
    width,
    height,
    fadeInX: fades.fadeIn / camera.ticksPerPx,
    fadeOutX: width - fades.fadeOut / camera.ticksPerPx,
    bodyTop: Math.min(strip ? geometry.strip + geometry.stripGap : geometry.wavePad, bodyBottom - 1),
    bodyBottom,
    fadeInExponent: fadeExponent(clip.fadeInCurve),
    fadeOutExponent: fadeExponent(clip.fadeOutCurve),
  };
}

/**
 * How far `x`, `y` is from the curve a fade draws in its box, in CSS pixels: the line between
 * the shaded part above it and the waveform, as the clip shader draws it. `from` and `to` are
 * the fade's ends from the clip's left edge, silent end first; the curve's level at t of the way
 * from the silent end is t^exponent, from the bottom of the body at 0 to its top at 1.
 */
function distanceToCurve(box: ClipBox, from: number, to: number, exponent: number, x: number, y: number): number {
  const top = box.y + box.bodyTop;
  const height = Math.max(box.bodyBottom - box.bodyTop, 1);
  const width = Math.abs(to - from);
  const pointAt = (t: number): [number, number] => [box.x + from + (to - from) * t, top + (1 - t ** exponent) * height];
  // The curve is monotonic both ways, so each piece of it between two points on it lies inside
  // the box those points span: the distance to that box is as near as the piece can come. A
  // first pass over a few hundred points gives a distance the curve does reach, and only pieces
  // whose box is nearer than that are searched again, in steps under a pixel wide. At any zoom,
  // and at a steep end, the answer is within a pixel of the line as drawn (Chad's review: with
  // points alone, most of a fade 8,000 pixels wide could not be grabbed).
  const pieces = Math.min(256, Math.max(16, Math.ceil(width + height)));
  const points = Array.from({ length: pieces + 1 }, (_, i) => pointAt(i / pieces));
  let nearest = Math.min(...points.map(([px, py]) => Math.hypot(x - px, y - py)));
  const steps = Math.min(4096, Math.max(1, Math.ceil(width / pieces)));
  for (let i = 0; i < pieces; i++) {
    const [ax, ay] = pointAt(i / pieces);
    const [bx, by] = pointAt((i + 1) / pieces);
    const dx = Math.max(Math.min(ax, bx) - x, 0, x - Math.max(ax, bx));
    const dy = Math.max(Math.min(ay, by) - y, 0, y - Math.max(ay, by));
    if (Math.hypot(dx, dy) >= nearest) continue;
    for (let j = 1; j <= steps; j++) {
      const [px, py] = pointAt((i + j / steps) / pieces);
      const [qx, qy] = pointAt((i + (j - 1) / steps) / pieces);
      nearest = Math.min(nearest, distanceToSegment(x, y, qx, qy, px, py));
    }
  }
  return nearest;
}

/** How far `x`, `y` is from the straight line between `ax`, `ay` and `bx`, `by`. */
function distanceToSegment(x: number, y: number, ax: number, ay: number, bx: number, by: number): number {
  const lx = bx - ax;
  const ly = by - ay;
  const length = lx * lx + ly * ly;
  const t = length === 0 ? 0 : clamp(((x - ax) * lx + (y - ay) * ly) / length, 0, 1);
  return Math.hypot(x - (ax + t * lx), y - (ay + t * ly));
}

/**
 * The part of a clip at `x`, `y` in a box: handles first, then edges, then a fade's curve, then
 * the body. Fade and gain handles are only where they are drawn, and fade curves only grabbed,
 * on the selected clip, if it is wide enough.
 */
export function partAt(box: ClipBox, x: number, y: number, selected: boolean): ClipPart | undefined {
  if (x < box.x || x > box.x + box.width || y < box.y || y > box.y + box.height) return undefined;
  const local = x - box.x;
  const half = handles.size / 2 + 1;
  if (selected && y <= box.y + handles.size + 2) {
    if (box.width >= handles.minWidthForEdges) {
      if (Math.abs(local - box.fadeInX) <= half) return 'fadeIn';
      if (Math.abs(local - box.fadeOutX) <= half) return 'fadeOut';
    }
    if (box.width >= handles.minWidthForGain && Math.abs(local - box.width / 2) <= half) return 'gain';
  }
  if (box.width >= handles.minWidthForEdges) {
    if (local <= handles.edge) return 'left';
    if (local >= box.width - handles.edge) return 'right';
  }
  if (selected && box.width >= handles.minWidthForEdges && y > box.y + box.bodyTop - handles.curve) {
    // The nearer of the two curves, where both are near: each is drawn on its own side.
    const fadeIn =
      box.fadeInX >= handles.minWidthForCurve
        ? distanceToCurve(box, 0, box.fadeInX, box.fadeInExponent, x, y)
        : Number.POSITIVE_INFINITY;
    const fadeOut =
      box.width - box.fadeOutX >= handles.minWidthForCurve
        ? distanceToCurve(box, box.width, box.fadeOutX, box.fadeOutExponent, x, y)
        : Number.POSITIVE_INFINITY;
    if (Math.min(fadeIn, fadeOut) <= handles.curve) return fadeIn <= fadeOut ? 'fadeInCurve' : 'fadeOutCurve';
  }
  return 'body';
}

/**
 * The clip and its part at `x`, `y` in the arrangement; of clips that overlap, the one drawn on
 * top. Only `selectedId`, the selected clip, has fade and gain handles.
 */
export function hitClip(
  view: SessionView,
  camera: Camera,
  x: number,
  y: number,
  selectedId: ClipId | undefined,
): ClipHit | undefined {
  const row = Math.floor((y + camera.scrollY) / camera.trackHeight);
  const trackId = view.trackOrder[row];
  if (trackId === undefined) return undefined;
  let hit: ClipHit | undefined;
  let outside: ClipHit | undefined;
  for (const clip of view.clipsOnTrack(trackId)) {
    const box = clipBox(clip, row, camera);
    const part = partAt(box, x, y, clip.id === selectedId);
    if (part !== undefined) hit = { clipId: clip.id, part };
    const edge = outerEdgeAt(box, x, y);
    if (edge !== undefined) outside = { clipId: clip.id, part: edge };
  }
  // A clip under the pointer comes before the edge of a narrow one beside it.
  return hit ?? outside;
}

/**
 * Whether a box's fade handles are close enough to be pressed together: where the fades meet.
 * Which one a press takes is then decided by which way it is dragged (`ClipEditor`).
 */
export function fadeHandlesMeet(box: ClipBox): boolean {
  return Math.abs(box.fadeOutX - box.fadeInX) <= handles.size + 2;
}

/**
 * The edge of a clip too narrow to have edges inside it (`handles.minWidthForEdges`), when `x`,
 * `y` is just outside it: otherwise a clip trimmed very short could not be made longer again.
 */
function outerEdgeAt(box: ClipBox, x: number, y: number): ClipPart | undefined {
  if (box.width >= handles.minWidthForEdges || y < box.y || y > box.y + box.height) return undefined;
  if (x >= box.x - handles.edge && x < box.x) return 'left';
  if (x > box.x + box.width && x <= box.x + box.width + handles.edge) return 'right';
  return undefined;
}

/** What the pointer does to a part, as a cursor. */
export function cursorFor(part: ClipPart | undefined): string {
  switch (part) {
    case 'left':
    case 'right':
      return 'ew-resize';
    case 'fadeIn':
    case 'fadeOut':
      return 'col-resize';
    case 'fadeInCurve':
    case 'fadeOutCurve':
    case 'gain':
      return 'ns-resize';
    case 'body':
      return 'grab';
    default:
      return 'default';
  }
}

// ---------------------------------------------------------------------------- gestures

/** A drag that has begun on a clip, with the clip as it was when it began. */
export type Gesture =
  /**
   * Moves the clip; with `copyId`, a copy of it goes there instead (while Alt is held: the clip
   * editor switches between the two during the drag, keeping one copy id).
   * Below the last track, a new track with the id `newTrackId` is made for it, in the same batch.
   */
  | {
      readonly kind: 'move';
      readonly clip: Clip;
      /** Ticks from the clip's start to where it was grabbed. */
      readonly grab: number;
      readonly copyId?: ClipId;
      readonly newTrackId?: TrackId;
    }
  | { readonly kind: 'left' | 'right'; readonly clip: Clip }
  /**
   * A fade's length, by its handle. `grab` is ticks from the handle to where it was pressed, so
   * the fade's end moves by as far as the pointer does and never jumps by how far off its centre
   * the handle was pressed (Chad's review); none means pressed at its centre.
   */
  | { readonly kind: 'fadeIn' | 'fadeOut'; readonly clip: Clip; readonly grab?: number }
  /** A fade's curve (#198), by the curve itself, dragged up and down from `downY`. */
  | { readonly kind: 'fadeInCurve' | 'fadeOutCurve'; readonly clip: Clip; readonly downY: number }
  /** Clip gain, by dragging up and down from `downY`. */
  | { readonly kind: 'gain'; readonly clip: Clip; readonly downY: number };

export type GestureKind = Gesture['kind'];

/** Where the pointer is now. */
export interface PointerAt {
  /** The tick under it, not snapped. */
  readonly tick: number;
  /** The track row under it: may be above the first track or below the last. */
  readonly row: number;
  /** CSS pixels along and down the arrangement. */
  readonly x: number;
  readonly y: number;
  /** Shift: no snapping to the grid, and fine steps for gain and fade curves. */
  readonly fine: boolean;
}

export interface GestureContext {
  readonly view: SessionView;
  /** A tick on the grid on screen, or a whole tick when `free`. */
  readonly snap: (tick: number, free: boolean) => number;
  /**
   * How long the clip's file is in seconds, if known: a right edge stops at the end of the audio.
   * Unknown, it stops where the clip ends now (#195).
   */
  readonly fileSeconds?: number;
}

/** Decibels of clip gain per CSS pixel dragged, and with Shift held. */
export const GAIN_DB_PER_PX = 0.25;
export const FINE_GAIN_DB_PER_PX = 0.05;

/**
 * A fade's curve per CSS pixel a fade handle is dragged up, and with Shift held: 100 pixels from a
 * straight line to the most bowed. Curves go in steps of `FADE_CURVE_STEP`.
 */
export const CURVE_PER_PX = 0.01;
export const FINE_CURVE_PER_PX = 0.002;
export const FADE_CURVE_STEP = 0.01;
/** A fade's curve after the pointer moved `up` CSS pixels from where it went down. */
export function fadeCurveAfter(curve: number, up: number, fine: boolean): number {
  if (up === 0) return curve;
  const step = fine ? FINE_CURVE_PER_PX : CURVE_PER_PX;
  const next = clamp(
    Math.round((curve + up * step) / FADE_CURVE_STEP) * FADE_CURVE_STEP,
    MIN_FADE_CURVE,
    MAX_FADE_CURVE,
  );
  // Rounded to the step exactly as it is written (0.29, not 0.29000000000000004), and never -0.
  return Number(next.toFixed(2)) || 0;
}

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

/** The one operation a gesture makes with the pointer here, or undefined if it changes nothing. */
export function gestureChange(gesture: Gesture, at: PointerAt, context: GestureContext): Change | undefined {
  const { clip } = gesture;
  const tempo = context.view.timeline.tempo;
  const end = clip.start + clip.length;
  const snap = (tick: number): number => context.snap(tick, at.fine);

  switch (gesture.kind) {
    case 'move': {
      const { view } = context;
      const start = Math.max(0, snap(at.tick - gesture.grab));
      const to = (trackId: TrackId): BatchPart =>
        gesture.copyId === undefined
          ? { type: 'clip.move', clipId: clip.id, trackId, start }
          : { type: 'clip.add', clip: { ...newClipOf(clip, gesture.copyId), trackId, start } };
      if (at.row >= view.trackOrder.length && gesture.newTrackId !== undefined) {
        const id = gesture.newTrackId;
        const position = trackPositionAt(view, view.trackOrder.length);
        return {
          type: 'batch',
          changes: [{ type: 'track.add', track: { id, name: trackNameFor(clip.sample.name), position } }, to(id)],
        };
      }
      const trackId = view.trackOrder[clamp(at.row, 0, view.trackOrder.length - 1)];
      if (trackId === undefined) return undefined;
      // Back where it began: no move, and no copy either, which would lie exactly on the clip,
      // unseen, and double its level.
      if (start === clip.start && trackId === clip.trackId) return undefined;
      return to(trackId);
    }
    case 'left': {
      // Not before the start of the file or of the timeline, and leaving at least a tick.
      const lowest = Math.max(0, Math.ceil(clip.start - secondsToTicks(clip.offset, tempo) - 1e-9));
      const edge = clamp(snap(at.tick), lowest, end - 1);
      if (edge === clip.start) return undefined;
      return { type: 'clip.trim', clipId: clip.id, from: Math.max(0, fileTimeAt(clip, edge, tempo)) };
    }
    case 'right': {
      // Not past the end of the audio. Until its length is known, or when its file is not on this
      // machine, not past where the clip ends now either: what the session knows is in the audio,
      // and what is past it would play as silence (#195).
      const audioEnd =
        context.fileSeconds === undefined
          ? end
          : clip.start + Math.floor(secondsToTicks(context.fileSeconds - clip.offset, tempo) + 1e-9);
      const edge = clamp(snap(at.tick), clip.start + 1, Math.max(clip.start + 1, audioEnd));
      if (edge === end) return undefined;
      return { type: 'clip.trim', clipId: clip.id, to: fileTimeAt(clip, edge, tempo) };
    }
    // A fade stops where the other begins: fades that overlap are scaled down to fit when they
    // play and are drawn, so neither handle would stay under the pointer. The other fade is
    // kept as it is heard, which also mends fades that overlap from before. Only what changes
    // is in the operation, so whatever someone else changes meanwhile, a curve included, stays.
    case 'fadeIn':
    case 'fadeOut': {
      const heard = effectiveFades(clip);
      const lengths: { fadeIn?: number; fadeOut?: number } = {};
      const handle = snap(at.tick - (gesture.grab ?? 0));
      if (gesture.kind === 'fadeIn') {
        const fadeIn = clamp(handle - clip.start, 0, clip.length - heard.fadeOut);
        if (fadeIn !== clip.fadeIn) lengths.fadeIn = fadeIn;
        if (heard.fadeOut !== clip.fadeOut) lengths.fadeOut = heard.fadeOut;
      } else {
        const fadeOut = clamp(end - handle, 0, clip.length - heard.fadeIn);
        if (fadeOut !== clip.fadeOut) lengths.fadeOut = fadeOut;
        if (heard.fadeIn !== clip.fadeIn) lengths.fadeIn = heard.fadeIn;
      }
      if (Object.keys(lengths).length === 0) return undefined;
      return { type: 'clip.fade', clipId: clip.id, ...lengths };
    }
    // Up bows the curve up, down bows it down; only the curve is in the operation.
    case 'fadeInCurve': {
      const fadeInCurve = fadeCurveAfter(clip.fadeInCurve, gesture.downY - at.y, at.fine);
      if (fadeInCurve === clip.fadeInCurve) return undefined;
      return { type: 'clip.fade', clipId: clip.id, fadeInCurve };
    }
    case 'fadeOutCurve': {
      const fadeOutCurve = fadeCurveAfter(clip.fadeOutCurve, gesture.downY - at.y, at.fine);
      if (fadeOutCurve === clip.fadeOutCurve) return undefined;
      return { type: 'clip.fade', clipId: clip.id, fadeOutCurve };
    }
    case 'gain': {
      const step = at.fine ? FINE_GAIN_DB_PER_PX : GAIN_DB_PER_PX;
      const gain = clamp(
        Math.round((clip.gain + (gesture.downY - at.y) * step) * 10) / 10,
        MIN_CLIP_GAIN_DB,
        MAX_CLIP_GAIN_DB,
      );
      if (gain === clip.gain) return undefined;
      return { type: 'clip.gain', clipId: clip.id, gain };
    }
  }
}

/** The tick a fade's handle is at: where the fade ends, as it is heard and drawn. */
export function fadeHandleTick(clip: Clip, which: 'fadeIn' | 'fadeOut'): number {
  const heard = effectiveFades(clip);
  return which === 'fadeIn' ? clip.start + heard.fadeIn : clip.start + clip.length - heard.fadeOut;
}

/** A new track's name for a sample: its file name without the extension. */
export function trackNameFor(sampleName: string): string {
  const dot = sampleName.lastIndexOf('.');
  return dot > 0 ? sampleName.slice(0, dot) : sampleName;
}

/** One change as itself, several as one batch (ADR-0025): either way one operation and one undo step. */
export function asOneChange(changes: readonly BatchPart[]): Change | undefined {
  if (changes.length <= 1) return changes[0];
  return { type: 'batch', changes };
}

/** A clip's values as a new clip with another id: what a duplicate adds. Only the fields `clip.add` takes. */
export function newClipOf(clip: Clip, id: ClipId): NewClip {
  return {
    id,
    trackId: clip.trackId,
    start: clip.start,
    length: clip.length,
    offset: clip.offset,
    gain: clip.gain,
    fadeIn: clip.fadeIn,
    fadeOut: clip.fadeOut,
    fadeInCurve: clip.fadeInCurve,
    fadeOutCurve: clip.fadeOutCurve,
    sample: clip.sample,
  };
}

/** A copy of `clip` straight after it on its track. */
export function duplicateChange(clip: Clip, id: ClipId): Change {
  return { type: 'clip.add', clip: { ...newClipOf(clip, id), start: clip.start + clip.length } };
}

/**
 * `clip` cut in two at `tick` on the timeline, the right part a new clip with an id from
 * `newId`, or why it cannot be: the tick is not inside it.
 */
export function splitChange(clip: Clip, tick: number, newId: () => ClipId): Change | string {
  const at = Math.round(tick) - clip.start;
  if (at <= 0 || at >= clip.length) return 'Put the playhead inside the clip to split it there.';
  return { type: 'clip.split', clipId: clip.id, newClipId: newId(), at };
}

/**
 * The clips a change adds or edits and leaves in place: what an undo or redo that made it
 * selects. A split's left part keeps the clip's id; a removal leaves nothing to select.
 */
export function clipsEditedBy(change: Change): ClipId[] {
  switch (change.type) {
    case 'batch':
      return change.changes.flatMap(clipsEditedBy);
    case 'clip.add':
      return [change.clip.id];
    case 'clip.remove':
      return [];
    case 'clip.move':
    case 'clip.trim':
    case 'clip.split':
    case 'clip.unsplit':
    case 'clip.resplit':
    case 'clip.gain':
    case 'clip.fade':
    case 'clip.patch':
      return [change.clipId];
    default:
      return [];
  }
}

/** A few words on what a gesture is doing, for the status line while it moves. */
export function describeGesture(gesture: Gesture, change: Change | undefined, tempo: number): string {
  const seconds = (ticks: number): string => `${ticksToSeconds(ticks, tempo).toFixed(2)} s`;
  switch (gesture.kind) {
    case 'move': {
      const verb = gesture.copyId === undefined ? 'Moving' : 'Copying';
      return change?.type === 'batch' ? `${verb} to a new track` : verb;
    }
    case 'left':
      return 'Trimming the start';
    case 'right':
      return 'Trimming the end';
    case 'fadeIn':
    case 'fadeInCurve': {
      const fade = change?.type === 'clip.fade' ? change : undefined;
      const curve = fade?.fadeInCurve ?? gesture.clip.fadeInCurve;
      return `Fade in ${seconds(fade?.fadeIn ?? gesture.clip.fadeIn)}, ${describeCurve(curve)}`;
    }
    case 'fadeOut':
    case 'fadeOutCurve': {
      const fade = change?.type === 'clip.fade' ? change : undefined;
      const curve = fade?.fadeOutCurve ?? gesture.clip.fadeOutCurve;
      return `Fade out ${seconds(fade?.fadeOut ?? gesture.clip.fadeOut)}, ${describeCurve(curve)}`;
    }
    case 'gain': {
      const gain = change?.type === 'clip.gain' ? change.gain : gesture.clip.gain;
      return `Gain ${gain > 0 ? '+' : ''}${gain.toFixed(1)} dB`;
    }
  }
}

/** A fade's curve for the status line: its value, and which way it bows. */
export function describeCurve(curve: number): string {
  if (curve === 0) return 'curve 0 (straight)';
  return `curve ${curve > 0 ? '+' : ''}${curve.toFixed(2)} (${curve > 0 ? 'bowed up' : 'bowed down'})`;
}

/** A double click on a fade's curve: back to a straight line. Undefined if it is straight already. */
export function straightenFade(clip: Clip, which: 'fadeIn' | 'fadeOut'): Change | undefined {
  if (which === 'fadeIn')
    return clip.fadeInCurve === 0 ? undefined : { type: 'clip.fade', clipId: clip.id, fadeInCurve: 0 };
  return clip.fadeOutCurve === 0 ? undefined : { type: 'clip.fade', clipId: clip.id, fadeOutCurve: 0 };
}

/**
 * What to tell the person when their edit had no effect, or undefined when there is nothing
 * worth saying (it asked for what was already there). The commonest cause is that someone,
 * or an undo, removed what it edited while they were making it (session-model finding 4).
 */
export function describeRejection(change: Change, reason: RejectReason): string | undefined {
  const what = actionOf(change);
  switch (reason) {
    case 'no-change':
      return undefined;
    case 'target-missing':
      return `The ${what} had no effect: the ${mainChangeOf(change)?.type.startsWith('track.') === true ? 'track' : 'clip'} is no longer there.`;
    case 'track-missing':
      return `The ${what} had no effect: the track it was going to is no longer there.`;
    case 'out-of-range':
      return `The ${what} had no effect: the clip has changed, and it no longer fits.`;
    case 'id-exists':
      return `The ${what} had no effect: something with the same id is already there.`;
    case 'guard-failed':
      return `The ${what} had no effect: someone else changed it first.`;
    case 'invalid':
      return `The ${what} had no effect: it was not a valid edit.`;
  }
}

/** What a batch is mostly about: its last part, which the parts before it make room for. */
function mainChangeOf(change: Change): SingleChange | undefined {
  return change.type === 'batch' ? change.changes.at(-1) : change;
}

function actionOf(change: Change): string {
  if (change.type === 'batch') {
    const main = mainChangeOf(change);
    if (change.changes.filter((part) => part.type === 'clip.add').length > 1) return 'new clips';
    return main === undefined ? 'edit' : actionOf(main);
  }
  switch (change.type) {
    case 'clip.add':
      return 'new clip';
    case 'clip.move':
      return 'move';
    case 'clip.trim':
      return 'trim';
    case 'clip.split':
      return 'split';
    case 'clip.remove':
      return 'delete';
    case 'clip.gain':
      return 'gain change';
    case 'clip.fade':
      return 'fade';
    case 'track.add':
      return 'new track';
    default:
      return 'edit';
  }
}

// ---------------------------------------------------------------------------- the preview

/**
 * A copy of the session with one gesture's operation applied, for the timeline and the engine
 * to show while the gesture moves. Each new position takes the last one back with its exact
 * inverse and applies the new one, so a move costs one operation's work, not a copy of the
 * session. The copy is made once, when the gesture begins, and thrown away when it ends; the
 * session itself only ever gets the final operation.
 */
export class Preview {
  readonly session: Session;
  private undo: Change | undefined;
  private next = 0;

  constructor(base: SessionView) {
    this.session = Session.fromSnapshot(base.snapshot());
  }

  /** Shows `change` in place of whatever was shown. Returns why it had no effect, if it had none. */
  show(change: Change | undefined): RejectReason | undefined {
    if (this.undo !== undefined) {
      const back = this.apply(this.undo);
      this.undo = undefined;
      // An inverse that does not apply is a bug in the session model, never the person's.
      if (!back.applied) throw new Error(`the preview could not take its last change back: ${back.reason}`);
    }
    if (change === undefined) return undefined;
    const result = this.apply(change);
    if (!result.applied) return result.reason;
    this.undo = result.inverse;
    return undefined;
  }

  private apply(change: Change): ReturnType<Session['apply']> {
    this.next += 1;
    return this.session.apply({ id: `preview:${this.next}`, author: 'preview', change });
  }
}
