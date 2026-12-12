// SPDX-License-Identifier: GPL-3.0-or-later
//
// The view onto the arrangement: which tick is at its left edge, how many ticks one CSS
// pixel covers, how far down the tracks are scrolled, and how tall a track is. Pure, so
// pan and zoom are tested without a canvas. Pan and zoom change only these four numbers;
// the clips on the GPU are not touched (webview-ui: 60 fps with 10,000 clips that way).
//
// x and y here are CSS pixels inside the arrangement area: right of the track headers and
// below the ruler (`layout.ts` places the area in the canvas).

import { TICKS_PER_QUARTER } from '@collabgod/session';

export interface Camera {
  /** The tick at the left edge of the arrangement. May be fractional. */
  readonly originTick: number;
  /** Ticks per CSS pixel. Smaller is zoomed further in. */
  readonly ticksPerPx: number;
  /** Vertical scroll in CSS pixels from the top of the first track. */
  readonly scrollY: number;
  /** Track height in CSS pixels. */
  readonly trackHeight: number;
}

/** What the camera must stay inside. */
export interface Bounds {
  /** Where the content ends, in ticks; the camera can scroll far past it (`cameraLimits.pastEndTicks`). */
  readonly endTick: number;
  readonly tracks: number;
  /** The arrangement area's size in CSS pixels. */
  readonly width: number;
  readonly height: number;
}

export const cameraLimits = {
  /** A quarter of a tick per pixel: at 120 BPM, about 6 samples at 44.1 kHz. */
  minTicksPerPx: 0.25,
  /** Eight bars of 4/4 per pixel, so thousands of bars fit across a window. */
  maxTicksPerPx: TICKS_PER_QUARTER * 32,
  minTrackHeight: 16,
  maxTrackHeight: 320,
  /**
   * How far past the content's end the left edge can go: 10,000 bars of 4/4, so scrolling
   * and zooming to the right never meet a wall in practice, as in other DAWs (#187). It is
   * there only so the numbers cannot run away.
   */
  pastEndTicks: TICKS_PER_QUARTER * 4 * 10_000,
} as const;

export const DEFAULT_TRACK_HEIGHT = 72;

const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));

export function tickToX(camera: Camera, tick: number): number {
  return (tick - camera.originTick) / camera.ticksPerPx;
}

export function xToTick(camera: Camera, x: number): number {
  return camera.originTick + x * camera.ticksPerPx;
}

/** The top of track `row` (0 is the first in track order). */
export function rowToY(camera: Camera, row: number): number {
  return row * camera.trackHeight - camera.scrollY;
}

/** The track row under `y`, which may be past the last track or negative. */
export function yToRow(camera: Camera, y: number): number {
  return Math.floor((y + camera.scrollY) / camera.trackHeight);
}

/**
 * The camera kept inside the content: never before tick 0, and with the content's end no
 * further left than the screen's left edge. Not half a screen, as it was: zoomed out, that
 * held tick 0 at the left while a drag on the ruler zoomed in, and zooming about the end of
 * a short project held its end in the middle of the screen (#187).
 */
export function clampCamera(camera: Camera, bounds: Bounds): Camera {
  const ticksPerPx = clamp(camera.ticksPerPx, cameraLimits.minTicksPerPx, cameraLimits.maxTicksPerPx);
  const trackHeight = clamp(camera.trackHeight, cameraLimits.minTrackHeight, cameraLimits.maxTrackHeight);
  const maxOrigin = Math.max(0, bounds.endTick) + cameraLimits.pastEndTicks;
  const contentHeight = bounds.tracks * trackHeight;
  const maxScroll = Math.max(0, contentHeight - Math.max(0, bounds.height) / 2);
  return {
    ticksPerPx,
    trackHeight,
    originTick: clamp(finite(camera.originTick), 0, maxOrigin),
    scrollY: clamp(finite(camera.scrollY), 0, maxScroll),
  };
}

/** Moves the view by a drag or a scroll of `dx`, `dy` pixels: content follows the pointer. */
export function pan(camera: Camera, dx: number, dy: number, bounds: Bounds): Camera {
  return clampCamera(
    { ...camera, originTick: camera.originTick - dx * camera.ticksPerPx, scrollY: camera.scrollY - dy },
    bounds,
  );
}

/** Zooms time by `factor` (above 1 zooms in), keeping the tick under `anchorX` where it is. */
export function zoomTime(camera: Camera, factor: number, anchorX: number, bounds: Bounds): Camera {
  if (!(factor > 0) || !Number.isFinite(factor)) return camera;
  const anchorTick = xToTick(camera, anchorX);
  const ticksPerPx = clamp(camera.ticksPerPx / factor, cameraLimits.minTicksPerPx, cameraLimits.maxTicksPerPx);
  return clampCamera({ ...camera, ticksPerPx, originTick: anchorTick - anchorX * ticksPerPx }, bounds);
}

/** Zooms track height by `factor`, keeping the point under `anchorY` where it is. */
export function zoomTracks(camera: Camera, factor: number, anchorY: number, bounds: Bounds): Camera {
  if (!(factor > 0) || !Number.isFinite(factor)) return camera;
  const trackHeight = clamp(camera.trackHeight * factor, cameraLimits.minTrackHeight, cameraLimits.maxTrackHeight);
  const anchorRow = (anchorY + camera.scrollY) / camera.trackHeight;
  return clampCamera({ ...camera, trackHeight, scrollY: anchorRow * trackHeight - anchorY }, bounds);
}

/** A view of everything: the content's whole length across the width, and every track if they fit. */
export function fitAll(bounds: Bounds, marginTicks = 0): Camera {
  const width = Math.max(1, bounds.width);
  const ticksPerPx = (Math.max(1, bounds.endTick) + marginTicks) / width;
  const trackHeight = bounds.tracks > 0 ? Math.floor(bounds.height / bounds.tracks) : DEFAULT_TRACK_HEIGHT;
  return clampCamera({ originTick: 0, ticksPerPx, scrollY: 0, trackHeight }, bounds);
}

/** Where a new view starts: tick 0, about 16 bars of 4/4 across the width, tracks at their usual height. */
export function initialCamera(bounds: Bounds): Camera {
  const ticksPerPx = (TICKS_PER_QUARTER * 4 * 16) / Math.max(1, bounds.width);
  return clampCamera({ originTick: 0, ticksPerPx, scrollY: 0, trackHeight: DEFAULT_TRACK_HEIGHT }, bounds);
}

function finite(x: number): number {
  return Number.isFinite(x) ? x : 0;
}
