// SPDX-License-Identifier: GPL-3.0-or-later
//
// From the session and the camera to the numbers the GPU draws. Pure: no DOM, no WebGL.
//
// Two kinds of buffer, for two rates of change (webview-ui: pan and zoom held 60 fps
// with 10,000 clips by touching no clip data):
//   - Clips, and the names on them, change only when the session or a sample's peaks do.
//     `layoutClips` builds them in timeline coordinates (ticks and track rows), so pan
//     and zoom are uniforms.
//   - The grid, the ruler, the track headers, the playhead and their labels are rebuilt
//     every frame by `layoutFrame`, in CSS pixels. They are a few hundred rectangles.

import { effectiveFades, fadeExponent, type SessionView, type TimeSignature, type TrackId } from '@collabgod/session';
import { type Camera, rowToY, tickToX, xToTick } from './camera';
import { gridLines, gridStep, rulerLabels } from './grid';
import type { AtlasRect } from './labels';
import { colours, type FontName, metrics, type Rgba, trackColour } from './palette';
import type { PeakState } from './peakCache';
import { type PeakPyramid, secondsPerPeak } from './peaks';
import { LOOP_BAND_HEIGHT } from './ruler';

/** A growable list of fixed-size records of floats, uploaded to the GPU as one buffer. */
export class FloatList {
  data: Float32Array;
  count = 0;

  constructor(
    readonly floatsPer: number,
    capacity = 64,
  ) {
    this.data = new Float32Array(floatsPer * capacity);
  }

  clear(): void {
    this.count = 0;
  }

  /** Appends one record; `values` must have `floatsPer` numbers. */
  push(values: readonly number[]): void {
    if ((this.count + 1) * this.floatsPer > this.data.length) {
      const bigger = new Float32Array(this.data.length * 2);
      bigger.set(this.data);
      this.data = bigger;
    }
    this.data.set(values, this.count * this.floatsPer);
    this.count += 1;
  }

  /** The records, as a view without copying. */
  get used(): Float32Array {
    return this.data.subarray(0, this.count * this.floatsPer);
  }
}

/** x, y, width, height in CSS pixels, then straight RGBA. */
export const RECT_FLOATS = 8;
/** anchor (4), place in the label texture (4), straight RGBA (4). See `labelProgram`. */
export const LABEL_FLOATS = 12;
/** place (4), look (4), peaks (4), shape (4), curve (4). See `clipProgram`. */
export const CLIP_FLOATS = 20;

/** What a clip's peaks are, as the clip shader reads `a_look.a`. */
export const ClipState = { loading: 0, ready: 1, missing: 2, unavailable: 3 } as const;

export interface Size {
  /** CSS pixels. */
  readonly width: number;
  readonly height: number;
  /** Device pixels per CSS pixel. */
  readonly dpr: number;
}

export interface Area {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Where the arrangement is: right of the track headers, below the ruler. */
export function arrangementArea(size: Size): Area {
  const x = Math.min(metrics.headerWidth, size.width);
  const y = Math.min(metrics.rulerHeight, size.height);
  return { x, y, width: Math.max(0, size.width - x), height: Math.max(0, size.height - y) };
}

// ---------------------------------------------------------------------------- clips

export interface ClipLayoutDeps {
  /** What is known about a sample's peaks; starts loading them if nothing is. */
  readonly peaks: (sample: { fileHash: string; name: string }) => PeakState;
  /** Where a pyramid is in the waveform texture, uploading it if it is new; undefined if there is no room. */
  readonly place: (fileHash: string, pyramid: PeakPyramid) => number | undefined;
  /** Where a label is in the label texture; undefined if there is no room. */
  readonly label: (text: string, font: FontName) => AtlasRect | undefined;
  /**
   * Whether a clip from `start` to `end` on track `row` is near the screen. When given,
   * only those clips get their peaks placed and their names drawn into the textures:
   * how a full texture is filled again with what is on screen. The rest are still laid
   * out, drawn without a waveform or name, which off screen is never seen.
   */
  readonly visible?: (start: number, end: number, row: number) => boolean;
}

export interface ClipLayout {
  readonly clips: FloatList;
  /** Clip names, for the label program with `u_world` 1. */
  readonly names: FloatList;
  /** Tracks in order, with their ids and names. */
  readonly tracks: readonly { readonly id: TrackId; readonly name: string }[];
  /** The end of the last clip, in ticks; 0 with no clips. */
  readonly endTick: number;
  readonly missing: number;
  readonly loading: number;
}

/** Builds the clip buffers for a whole session. Reusing `into` saves allocating them again. */
export function layoutClips(view: SessionView, deps: ClipLayoutDeps, into?: ClipLayout): ClipLayout {
  const clips = into?.clips ?? new FloatList(CLIP_FLOATS, 1024);
  const names = into?.names ?? new FloatList(LABEL_FLOATS, 1024);
  clips.clear();
  names.clear();
  let endTick = 0;
  let missing = 0;
  let loading = 0;
  const tracks: { id: TrackId; name: string }[] = [];

  view.trackOrder.forEach((trackId, row) => {
    const track = view.tracks.get(trackId);
    tracks.push({ id: trackId, name: track?.name ?? '' });
    const [r, g, b] = trackColour(row);
    for (const clip of view.clipsOnTrack(trackId)) {
      const peaks = deps.peaks(clip.sample);
      const near = deps.visible?.(clip.start, clip.start + clip.length, row) ?? true;
      let state: number = ClipState.loading;
      let base = 0;
      let count0 = 0;
      let perPeak = 1;
      let levels = 1;
      if (peaks.kind === 'ready' && near) {
        const placed = deps.place(clip.sample.fileHash, peaks.pyramid);
        if (placed !== undefined) {
          state = ClipState.ready;
          base = placed;
          count0 = peaks.pyramid.counts[0] ?? 0;
          perPeak = secondsPerPeak(peaks.pyramid);
          levels = peaks.pyramid.counts.length;
        }
      } else if (peaks.kind === 'missing') {
        state = ClipState.missing;
        missing += 1;
      } else if (peaks.kind === 'unavailable') {
        state = ClipState.unavailable;
      }
      if (peaks.kind === 'loading') loading += 1;

      const fades = effectiveFades(clip);
      clips.push([
        clip.start,
        row,
        clip.length,
        clip.offset,
        r,
        g,
        b,
        state,
        base,
        count0,
        perPeak,
        levels,
        10 ** (clip.gain / 20),
        fades.fadeIn,
        fades.fadeOut,
        1,
        fadeExponent(clip.fadeInCurve),
        fadeExponent(clip.fadeOutCurve),
        0,
        0,
      ]);
      endTick = Math.max(endTick, clip.start + clip.length);

      const text = state === ClipState.missing ? `${clip.sample.name} · missing` : clip.sample.name;
      const glyph = near ? deps.label(text, 'clip') : undefined;
      if (glyph !== undefined) {
        const colour = state === ClipState.missing ? colours.missingText : colours.clipText;
        names.push([clip.start, row, clip.start + clip.length, 0, ...rectValues(glyph), ...colour]);
      }
    }
  });

  return { clips, names, tracks, endTick, missing, loading };
}

// ---------------------------------------------------------------------------- the frame

export interface FrameInput {
  readonly size: Size;
  readonly camera: Camera;
  readonly timeSignature: TimeSignature;
  readonly tracks: readonly { readonly name: string }[];
  readonly playheadTick: number;
  /** The loop range, drawn along the bottom of the ruler: bright while it loops, dim while not. */
  readonly loop?: { readonly start: number; readonly end: number; readonly on: boolean } | undefined;
  /** A short line in the corner above the track headers. */
  readonly status: string;
  /** Rectangles over the clips, under the playhead, in CSS pixels inside the arrangement: the selection (#32). */
  readonly marks?: readonly FrameMark[];
}

export interface FrameMark {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly colour: Rgba;
}

export interface FrameLayout {
  /** Lanes and grid, under the clips; drawn inside the arrangement. */
  readonly under: FloatList;
  /** The selection and the playhead's line, over the clips; inside the arrangement. */
  readonly over: FloatList;
  /** The ruler, the track headers and the corner. */
  readonly chrome: FloatList;
  /** Text on screen: the ruler's numbers, track names, the status line. */
  readonly labels: FloatList;
  /** Clips' names are drawn only when tracks are tall enough. */
  readonly showClipNames: boolean;
  /** The grid step in ticks, which snapping uses. */
  readonly gridStep: number;
}

export function emptyFrameLayout(): FrameLayout {
  return {
    under: new FloatList(RECT_FLOATS, 512),
    over: new FloatList(RECT_FLOATS, 16),
    chrome: new FloatList(RECT_FLOATS, 512),
    labels: new FloatList(LABEL_FLOATS, 256),
    showClipNames: false,
    gridStep: 960,
  };
}

/** Builds everything drawn in CSS pixels for one frame. Reuses the lists in `into`. */
export function layoutFrame(
  input: FrameInput,
  label: (text: string, font: FontName) => AtlasRect | undefined,
  into: FrameLayout = emptyFrameLayout(),
): FrameLayout {
  const { size, camera, timeSignature: ts } = input;
  const { under, over, chrome, labels } = into;
  under.clear();
  over.clear();
  chrome.clear();
  labels.clear();
  const area = arrangementArea(size);
  const px = 1 / size.dpr;
  const snap = (v: number): number => Math.round(v * size.dpr) / size.dpr;
  const rect = (list: FloatList, x: number, y: number, w: number, h: number, c: Rgba): void => {
    if (w > 0 && h > 0) list.push([x, y, w, h, ...c]);
  };
  const text = (t: string, font: FontName, x: number, y: number, maxX: number, c: Rgba): void => {
    const glyph = label(t, font);
    if (glyph !== undefined) labels.push([x, y, maxX, 0, ...rectValues(glyph), ...c]);
  };

  // Lanes, one per track, and the space below the last.
  const firstRow = Math.max(0, Math.floor(camera.scrollY / camera.trackHeight));
  const lastRow = Math.min(input.tracks.length - 1, Math.floor((camera.scrollY + area.height) / camera.trackHeight));
  for (let row = firstRow; row <= lastRow; row++) {
    const y = area.y + rowToY(camera, row);
    rect(
      under,
      area.x,
      snap(y),
      area.width,
      snap(camera.trackHeight),
      row % 2 === 0 ? colours.laneEven : colours.laneOdd,
    );
  }

  // The grid, across every lane.
  const fromTick = xToTick(camera, 0);
  const toTick = xToTick(camera, area.width);
  const step = gridStep(ts, camera.ticksPerPx);
  for (const line of gridLines(ts, fromTick, toTick, step)) {
    const x = snap(area.x + tickToX(camera, line.tick));
    const colour =
      line.weight === 'bar' ? colours.gridBar : line.weight === 'beat' ? colours.gridBeat : colours.gridSub;
    rect(under, x, area.y, px, area.height, colour);
  }
  for (let row = firstRow; row <= lastRow; row++) {
    const y = snap(area.y + rowToY(camera, row + 1)) - px;
    rect(under, area.x, y, area.width, px, colours.laneLine);
  }

  // The selection, over the clips.
  for (const m of input.marks ?? []) rect(over, area.x + m.x, area.y + m.y, m.width, m.height, m.colour);

  // The playhead, over the clips.
  const playheadX = snap(area.x + tickToX(camera, input.playheadTick));
  const playheadOnScreen = playheadX >= area.x - 1 && playheadX <= area.x + area.width + 1;
  if (playheadOnScreen) rect(over, playheadX - px, area.y, Math.max(2 * px, 1.5), area.height, colours.playhead);

  // The ruler, with the loop band along its bottom (#30, `ruler.ts`).
  const band = area.y - LOOP_BAND_HEIGHT;
  rect(chrome, area.x, 0, area.width, area.y, colours.ruler);
  rect(chrome, area.x, band, area.width, LOOP_BAND_HEIGHT, colours.loopBand);
  rect(chrome, area.x, band, area.width, px, colours.rulerLine);
  rect(chrome, area.x, area.y - px, area.width, px, colours.rulerLine);
  for (const line of gridLines(ts, fromTick, toTick, step)) {
    if (line.weight === 'sub') continue;
    const x = snap(area.x + tickToX(camera, line.tick));
    const tall = line.weight === 'bar' ? 10 : 5;
    rect(chrome, x, band - tall, px, tall, line.weight === 'bar' ? colours.rulerText : colours.rulerLine);
  }
  for (const l of rulerLabels(ts, fromTick, toTick, camera.ticksPerPx)) {
    const x = area.x + tickToX(camera, l.tick) + 4;
    text(l.text, 'ruler', x, 5, area.x + area.width, l.weight === 'bar' ? colours.rulerText : colours.rulerTextDim);
  }
  const loop = input.loop;
  if (loop !== undefined && loop.end > loop.start) {
    const startX = snap(area.x + tickToX(camera, loop.start));
    const endX = snap(area.x + tickToX(camera, loop.end));
    const left = Math.max(area.x, startX);
    const right = Math.min(area.x + area.width, endX);
    const fill = loop.on ? colours.loop : colours.loopOff;
    if (right > left) rect(chrome, left, band + 1, right - left, LOOP_BAND_HEIGHT - 2, fill);
    // Its ends, which a drag takes hold of.
    const handle = loop.on ? colours.loopHandle : colours.loopHandleOff;
    for (const x of [startX, endX - 2]) {
      if (x + 2 > area.x && x < area.x + area.width) rect(chrome, x, band, 2, LOOP_BAND_HEIGHT, handle);
    }
  }
  if (playheadOnScreen) rect(chrome, playheadX - 4, band - 9, 9, 9, colours.playhead);
  if (playheadOnScreen) rect(chrome, playheadX - px, band, Math.max(2 * px, 1.5), LOOP_BAND_HEIGHT, colours.playhead);

  // The track headers.
  rect(chrome, 0, area.y, area.x, area.height, colours.header);
  for (let row = firstRow; row <= lastRow; row++) {
    const top = area.y + rowToY(camera, row);
    const bottom = top + camera.trackHeight;
    const visibleTop = Math.max(area.y, top);
    rect(chrome, 0, snap(visibleTop), 3, snap(bottom) - snap(visibleTop), trackColour(row));
    rect(chrome, 0, snap(bottom) - px, area.x, px, colours.headerLine);
    const name = input.tracks[row]?.name ?? '';
    if (top + 6 >= area.y && camera.trackHeight >= 20) {
      text(
        name === '' ? 'Untitled' : name,
        'track',
        12,
        top + Math.min(8, camera.trackHeight / 2 - 7),
        area.x - 8,
        colours.headerText,
      );
    }
  }
  rect(chrome, area.x - px, area.y, px, area.height, colours.headerLine);

  // The corner, with the status line.
  rect(chrome, 0, 0, area.x, area.y, colours.corner);
  rect(chrome, 0, area.y - px, area.x, px, colours.rulerLine);
  rect(chrome, area.x - px, 0, px, area.y, colours.rulerLine);
  text(input.status, 'status', 10, 7, area.x - 6, colours.statusText);

  if (input.tracks.length === 0) {
    const glyph = label('No tracks yet', 'empty');
    if (glyph !== undefined) {
      const x = area.x + (area.width - glyph.width / size.dpr) / 2;
      const y = area.y + (area.height - glyph.height / size.dpr) / 2;
      labels.push([x, y, size.width, 0, ...rectValues(glyph), ...colours.emptyText]);
    }
  }

  return { ...into, showClipNames: camera.trackHeight >= metrics.minTrackForNames, gridStep: step };
}

function rectValues(r: AtlasRect): [number, number, number, number] {
  return [r.x, r.y, r.width, r.height];
}
