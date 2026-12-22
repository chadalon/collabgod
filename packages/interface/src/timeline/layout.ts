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
//     So is the selected clip's name, which Signal moves clear of its fade-in handle and
//     stops before its gain handle, both placed in pixels.

import { effectiveFades, fadeExponent, type SessionView, type TimeSignature, type TrackId } from '@collabgod/session';
import { type Camera, rowToY, tickToX, xToTick } from './camera';
import { gridLines, gridStep, rulerLabels } from './grid';
import type { AtlasRect } from './labels';
import {
  defaultPalette,
  type FontName,
  hasStrip,
  type IconName,
  type Palette,
  type Rgba,
  trackColour,
} from './palette';
import type { PeakState } from './peakCache';
import { type PeakPyramid, secondsPerPeak } from './peaks';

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
/** anchor (4), place in the label texture (4), straight RGBA (4), offset (4). See `labelProgram`. */
export const LABEL_FLOATS = 16;
/** x, y, width, height; fill and line as straight RGBA; radius, line width, kind, dash. See `markProgram`. */
export const MARK_FLOATS = 16;

/** The kinds of shape `markProgram` draws. */
export const MarkShape = { box: 0, ring: 1, circle: 2, tab: 3 } as const;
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
export function arrangementArea(size: Size, palette: Palette = defaultPalette): Area {
  const x = Math.min(palette.metrics.headerWidth, size.width);
  const y = Math.min(palette.metrics.rulerHeight, size.height);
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
  /** Where a glyph is in the label texture, `size` CSS pixels square; undefined if there is no room or no texture. */
  readonly icon?: (name: IconName, size: number, stroke: number) => AtlasRect | undefined;
  /** The colours, sizes and fonts to lay out with; Signal Ink if not given. */
  readonly palette?: Palette;
  /**
   * Whether a clip from `start` to `end` on track `row` is near the screen. When given,
   * only those clips get their peaks placed and their names drawn into the textures:
   * how a full texture is filled again with what is on screen. The rest are still laid
   * out, drawn without a waveform or name, which off screen is never seen.
   */
  readonly visible?: (start: number, end: number, row: number) => boolean;
  /**
   * The selected clip, whose name `layoutFrame` places clear of its handles instead: it is
   * left out of `names` and returned as `selectedName`. A clip that is missing keeps its own.
   */
  readonly selected?: string;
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
  /** The selected clip's name in the label texture, left out of `names` for `layoutFrame` to place. */
  readonly selectedName: AtlasRect | undefined;
}

/** Builds the clip buffers for a whole session. Reusing `into` saves allocating them again. */
export function layoutClips(view: SessionView, deps: ClipLayoutDeps, into?: ClipLayout): ClipLayout {
  const palette = deps.palette ?? defaultPalette;
  const { size, space, lod } = palette.theme;
  const geometry = palette.clip;
  const clips = into?.clips ?? new FloatList(CLIP_FLOATS, 1024);
  const names = into?.names ?? new FloatList(LABEL_FLOATS, 1024);
  clips.clear();
  names.clear();
  let endTick = 0;
  let missing = 0;
  let loading = 0;
  let selectedName: AtlasRect | undefined;
  const tracks: { id: TrackId; name: string }[] = [];

  view.trackOrder.forEach((trackId, row) => {
    const track = view.tracks.get(trackId);
    tracks.push({ id: trackId, name: track?.name ?? '' });
    const [r, g, b] = trackColour(palette, row);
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

      if (!near) continue;
      const end = clip.start + clip.length;
      // From the drawn clip's left edge, which is a line in from where it starts.
      const pad = geometry.line + size.clipPad;
      const fade = space[4];
      if (state === ClipState.missing) {
        // Signal's placeholder: a warning, the name, and what is wrong, in the clip's corners.
        const iconSize = size.iconSm;
        const warn = deps.icon?.('warn', iconSize, size.lineBold);
        const top = geometry.inset + size.clipPad + iconSize / 2;
        const bottom = -(geometry.line + geometry.inset + size.clipPad + palette.theme.type.size['2xs'] / 2);
        const name = deps.label(clip.sample.name, 'clip');
        const note = deps.label('Not on this machine', 'clipNote');
        const colour = palette.colours.missingText;
        if (warn !== undefined) {
          names.push([clip.start, row, end, lod.tag, ...rectValues(warn), ...colour, pad, top, size.clipPad, fade]);
          // Too narrow for words: the warning alone, in the middle.
          names.push([clip.start, row, end, -lod.tag, ...rectValues(warn), ...colour, 0, 0, 0, fade]);
        }
        const nameX = warn === undefined ? pad : pad + iconSize + space[1];
        if (name !== undefined) {
          names.push([clip.start, row, end, lod.tag, ...rectValues(name), ...colour, nameX, top, size.clipPad, fade]);
        }
        if (note !== undefined) {
          names.push([clip.start, row, end, lod.tag, ...rectValues(note), ...colour, pad, bottom, size.clipPad, fade]);
        }
      } else {
        const glyph = deps.label(clip.sample.name, 'clip');
        if (glyph !== undefined && clip.id === deps.selected) {
          selectedName = glyph;
        } else if (glyph !== undefined) {
          const middle = geometry.inset + geometry.strip / 2;
          names.push([
            clip.start,
            row,
            end,
            Math.max(lod.name, geometry.stripW),
            ...rectValues(glyph),
            ...palette.colours.clipText,
            pad,
            middle,
            size.clipPad,
            fade,
          ]);
        }
      }
    }
  });

  return { clips, names, tracks, endTick, missing, loading, selectedName };
}

// ---------------------------------------------------------------------------- the frame

export interface FrameInput {
  readonly size: Size;
  readonly camera: Camera;
  readonly timeSignature: TimeSignature;
  readonly tracks: readonly { readonly name: string }[];
  readonly playheadTick: number;
  /** The loop range, drawn along the bottom of the ruler and in the lanes: bright while it loops, dim while not. */
  readonly loop?: { readonly start: number; readonly end: number; readonly on: boolean } | undefined;
  /** A short line in the corner above the track headers. */
  readonly status: string;
  /** What to draw over the clips, under the playhead, in CSS pixels inside the arrangement: the selection (#32). */
  readonly marks?: readonly FrameMark[];
  /** The colours, sizes and fonts to lay out with; Signal Ink if not given. */
  readonly palette?: Palette;
  /** The selected clip's name, which `layoutClips` left out (`ClipLayout.selectedName`), placed with its `selected` mark. */
  readonly selectedName?: AtlasRect | undefined;
}

/**
 * Something drawn over the clips, by what it is, in CSS pixels inside the arrangement: the
 * clip editor says where (`clipEditor.ts`), the palette how it looks.
 *   selected    the selected clip's box (`clipBox`): a band around it; with `handles`,
 *               the trim bars inside both ends too
 *   fadeHandle  a fade's handle, a square
 *   gainHandle  the gain handle, a circle
 *   gainLine    a dashed line at the clip's gain, between its fades, centred on `y`
 *   dropLane    the lane dragged files would land in
 *   dropLine    where in it they would start
 */
export interface FrameMark {
  readonly kind: 'selected' | 'fadeHandle' | 'gainHandle' | 'gainLine' | 'dropLane' | 'dropLine';
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** On `selected`: whether the clip is wide enough for handles, so its trim bars are drawn. */
  readonly handles?: boolean;
  /** On `selected`: the clip's id, so its name is placed with its handles (`ClipLayoutDeps.selected`). */
  readonly clipId?: string;
}

export interface FrameLayout {
  /** Lanes, grid and the loop in the lanes, under the clips; drawn inside the arrangement. */
  readonly under: FloatList;
  /** The selection, its handles and the drop hint, over the clips; inside the arrangement. */
  readonly overMarks: FloatList;
  /** The playhead's line, over everything else in the arrangement. */
  readonly over: FloatList;
  /** The ruler, the track headers and the corner. */
  readonly chrome: FloatList;
  /** On the ruler and the headers: the track colour bars and the playhead's tab. */
  readonly chromeMarks: FloatList;
  /** Text on screen: the ruler's numbers, track names, the status line, the drop hint. */
  readonly labels: FloatList;
  /** The selected clip's name, on screen, drawn with the clips' names, in the arrangement. */
  readonly selectedName: FloatList;
  /** Clips' names are drawn only when tracks are tall enough. */
  readonly showClipNames: boolean;
  /** The grid step in ticks, which snapping uses. */
  readonly gridStep: number;
}

export function emptyFrameLayout(): FrameLayout {
  return {
    under: new FloatList(RECT_FLOATS, 512),
    overMarks: new FloatList(MARK_FLOATS, 16),
    over: new FloatList(RECT_FLOATS, 16),
    chrome: new FloatList(RECT_FLOATS, 512),
    chromeMarks: new FloatList(MARK_FLOATS, 64),
    labels: new FloatList(LABEL_FLOATS, 256),
    selectedName: new FloatList(LABEL_FLOATS, 1),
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
  const palette = input.palette ?? defaultPalette;
  const { colours: c, theme } = palette;
  const { space, size: s, radius } = theme;
  const { under, overMarks, over, chrome, chromeMarks, labels, selectedName } = into;
  selectedName.clear();
  under.clear();
  overMarks.clear();
  over.clear();
  chrome.clear();
  chromeMarks.clear();
  labels.clear();
  const area = arrangementArea(size, palette);
  const line = s.line;
  const snap = (v: number): number => Math.round(v * size.dpr) / size.dpr;
  /** A line `line` wide, at least one device pixel. */
  const thin = Math.max(snap(line), 1 / size.dpr);
  const rect = (list: FloatList, x: number, y: number, w: number, h: number, colour: Rgba): void => {
    if (w > 0 && h > 0) list.push([x, y, w, h, ...colour]);
  };
  const mark = (
    list: FloatList,
    x: number,
    y: number,
    w: number,
    h: number,
    fill: Rgba,
    shape: { radius?: number; line?: number; lineColour?: Rgba; kind?: number; dash?: number } = {},
  ): void => {
    if (w <= 0 || h <= 0) return;
    list.push([
      x,
      y,
      w,
      h,
      ...fill,
      ...(shape.lineColour ?? fill),
      shape.radius ?? 0,
      shape.line ?? 0,
      shape.kind ?? MarkShape.box,
      shape.dash ?? 0,
    ]);
  };
  /** A label with its top left at `x`, `y`, fading out before `maxX`. */
  const text = (t: string, font: FontName, x: number, y: number, maxX: number, colour: Rgba): AtlasRect | undefined => {
    const glyph = label(t, font);
    if (glyph !== undefined) labels.push([x, y, maxX, 0, ...rectValues(glyph), ...colour, 0, 0, 0, space[4]]);
    return glyph;
  };
  /** A label with its middle at `y`. */
  const textAt = (
    t: string,
    font: FontName,
    x: number,
    y: number,
    maxX: number,
    colour: Rgba,
  ): AtlasRect | undefined => {
    const glyph = label(t, font);
    if (glyph !== undefined) {
      labels.push([x, y - glyph.height / size.dpr / 2, maxX, 0, ...rectValues(glyph), ...colour, 0, 0, 0, space[4]]);
    }
    return glyph;
  };

  // Lanes, one per track, a seam under each, and the space below the last.
  const firstRow = Math.max(0, Math.floor(camera.scrollY / camera.trackHeight));
  const lastRow = Math.min(input.tracks.length - 1, Math.floor((camera.scrollY + area.height) / camera.trackHeight));
  const lanesBottom = Math.min(area.y + area.height, snap(area.y + rowToY(camera, input.tracks.length)));
  const lanesHeight = Math.max(0, lanesBottom - area.y);
  for (let row = firstRow; row <= lastRow; row++) {
    const y = snap(area.y + rowToY(camera, row));
    const bottom = snap(area.y + rowToY(camera, row + 1));
    rect(under, area.x, y, area.width, bottom - y, row % 2 === 0 ? c.laneEven : c.laneOdd);
  }
  const belowTop = Math.max(area.y, lanesBottom);
  rect(under, area.x, belowTop, area.width, area.y + area.height - belowTop, c.below);

  // The grid, across every lane.
  const fromTick = xToTick(camera, 0);
  const toTick = xToTick(camera, area.width);
  const step = gridStep(ts, camera.ticksPerPx);
  const lines = gridLines(ts, fromTick, toTick, step);
  for (const l of lines) {
    const x = snap(area.x + tickToX(camera, l.tick));
    const colour = l.weight === 'bar' ? c.gridBar : l.weight === 'beat' ? c.gridBeat : c.gridSub;
    rect(under, x, area.y, thin, lanesHeight, colour);
  }
  for (let row = firstRow; row <= lastRow; row++) {
    const y = snap(area.y + rowToY(camera, row + 1)) - thin;
    rect(under, area.x, y, area.width, thin, c.laneSeam);
  }

  // The loop, in the lanes: a tint, and a line at each end while it loops.
  const loop = input.loop !== undefined && input.loop.end > input.loop.start ? input.loop : undefined;
  const loopX =
    loop === undefined
      ? undefined
      : { start: snap(area.x + tickToX(camera, loop.start)), end: snap(area.x + tickToX(camera, loop.end)) };
  if (loop !== undefined && loopX !== undefined) {
    const left = Math.max(area.x, loopX.start);
    const right = Math.min(area.x + area.width, loopX.end);
    rect(under, left, area.y, right - left, lanesHeight, loop.on ? c.loopLane : c.loopLaneOff);
    if (loop.on) {
      for (const x of [loopX.start, loopX.end - thin]) {
        if (x + thin > area.x && x < area.x + area.width) rect(under, x, area.y, thin, lanesHeight, c.loopLine);
      }
    }
  }

  // The drop hint, below the last lane, where dropped files make a new track.
  const belowHeight = area.y + area.height - belowTop;
  if (belowHeight > theme.lod.hint) {
    const glyph = label('Drop audio files here to add a track', 'hint');
    if (glyph !== undefined) {
      const x = area.x + (area.width - glyph.width / size.dpr) / 2;
      const y = belowTop + (belowHeight - glyph.height / size.dpr) / 2;
      labels.push([x, y, size.width, 0, ...rectValues(glyph), ...c.hintText, 0, 0, 0, space[4]]);
    }
  }

  // The selection, its handles and the drop hint, over the clips.
  const marks = input.marks ?? [];
  for (const m of marks) layoutMark(m, area, palette, overMarks, mark);
  if (hasStrip(palette.clip, camera.trackHeight) && input.selectedName !== undefined) {
    layoutSelectedName(input.selectedName, marks, area, palette, size.dpr, selectedName);
  }

  // The playhead's line, over the clips, from the ruler down to the last lane.
  const playheadX = snap(area.x + tickToX(camera, input.playheadTick));
  const playheadOnScreen = playheadX >= area.x - 1 && playheadX <= area.x + area.width + 1;
  const playheadW = Math.max(snap(s.playhead), 1 / size.dpr);
  const playheadLeft = snap(playheadX - playheadW / 2);
  if (playheadOnScreen) rect(over, playheadLeft, area.y, playheadW, lanesHeight, c.playhead);

  // The ruler: bar ticks and numbers, short beat ticks, and the loop band on its bottom line (#30, `ruler.ts`).
  const bandTop = area.y - line - s.loopBand;
  const tickBottom = bandTop - line;
  rect(chrome, area.x, 0, area.width, area.y, c.ruler);
  rect(chrome, area.x, area.y - thin, area.width, thin, c.rulerLine);
  for (const l of lines) {
    if (l.weight === 'sub') continue;
    const x = snap(area.x + tickToX(camera, l.tick));
    if (l.weight === 'bar') rect(chrome, x, space[1], thin, tickBottom - space[1], c.rulerBar);
    else rect(chrome, x, tickBottom - s.tick, thin, s.tick, c.rulerBeat);
  }
  for (const l of rulerLabels(ts, fromTick, toTick, camera.ticksPerPx)) {
    const x = area.x + tickToX(camera, l.tick) + space[1];
    text(l.text, 'ruler', x, space[1], area.x + area.width, l.weight === 'bar' ? c.rulerText : c.rulerTextDim);
  }
  if (loop !== undefined && loopX !== undefined) {
    const left = Math.max(area.x, loopX.start);
    const right = Math.min(area.x + area.width, loopX.end);
    rect(chrome, left, bandTop, right - left, s.loopBand, loop.on ? c.loopBand : c.loopBandOff);
    // Its ends, which a drag takes hold of, each with a cap along the top.
    const end = loop.on ? c.loopEnd : c.loopEndOff;
    const ends: [number, number][] = [
      [loopX.start, loopX.start],
      [loopX.end - s.loopEnd, loopX.end - s.loopCap],
    ];
    for (const [x, capX] of ends) {
      if (x + s.loopEnd > area.x && x < area.x + area.width) {
        rect(chrome, x, bandTop, s.loopEnd, s.loopBand, end);
        const capLeft = Math.max(area.x, capX);
        rect(chrome, capLeft, bandTop, Math.min(area.x + area.width, capX + s.loopCap) - capLeft, s.loopEnd, end);
      }
    }
  }
  // The playhead's tab, flush with the ruler's bottom, cased in ink on its three outer sides.
  if (playheadOnScreen) {
    mark(
      chromeMarks,
      snap(playheadX - s.playheadTab / 2),
      area.y - s.playheadTabH,
      s.playheadTab,
      s.playheadTabH,
      c.playhead,
      {
        radius: radius.xs,
        line: s.keyline,
        lineColour: c.keyline,
        kind: MarkShape.tab,
      },
    );
  }

  // The track headers: a colour bar, the track's number and its name.
  rect(chrome, 0, area.y, area.x, area.height, c.header);
  const left = space[5];
  for (let row = firstRow; row <= lastRow; row++) {
    const top = area.y + rowToY(camera, row);
    const bottom = top + camera.trackHeight;
    const inset = Math.min(space[2], camera.trackHeight / 4);
    const barTop = Math.max(area.y, top + inset);
    mark(chromeMarks, space[2], barTop, s.trackBar, bottom - inset - barTop, trackColour(palette, row), {
      radius: radius.xs,
    });
    rect(chrome, 0, snap(bottom) - thin, area.x, thin, c.headerSeam);
    // The top row, as tall as a small control, or the middle of a short track.
    const middle = top + Math.min(space[2] + s.controlSm / 2, camera.trackHeight / 2);
    if (middle - s.controlSm / 4 >= area.y && camera.trackHeight >= s.controlSm) {
      const right = area.x - space[3];
      const number = textAt(String(row + 1).padStart(2, '0'), 'trackNumber', left, middle, right, c.headerNumber);
      const nameX = left + (number === undefined ? 0 : number.width / size.dpr + space[0] + space[2]);
      const name = input.tracks[row]?.name ?? '';
      textAt(name === '' ? 'Untitled' : name, 'trackName', nameX, middle, right, c.headerText);
    }
  }
  rect(chrome, area.x - thin, area.y, thin, area.height, c.headerBorder);

  // The corner, with the status line.
  rect(chrome, 0, 0, area.x, area.y, c.header);
  rect(chrome, 0, area.y - thin, area.x, thin, c.rulerLine);
  rect(chrome, area.x - thin, 0, thin, area.y, c.headerBorder);
  textAt(input.status, 'status', left, area.y / 2, area.x - space[3], c.statusText);

  return { ...into, showClipNames: hasStrip(palette.clip, camera.trackHeight), gridStep: step };
}

type MarkPush = (
  list: FloatList,
  x: number,
  y: number,
  w: number,
  h: number,
  fill: Rgba,
  shape?: { radius?: number; line?: number; lineColour?: Rgba; kind?: number; dash?: number },
) => void;

/**
 * The selected clip's name, as Signal places it (signal.html, the clip sketch): as any
 * clip's name, in its strip, from its left edge or the arrangement's, whichever is further
 * right, and fading out before its right end; but starting clear of the fade-in handle,
 * and fading out a handle before the gain handle, when those are drawn. In the arrangement's
 * pixels, so it moves with the handles as the view zooms.
 */
function layoutSelectedName(
  glyph: AtlasRect,
  marks: readonly FrameMark[],
  area: Area,
  palette: Palette,
  dpr: number,
  list: FloatList,
): void {
  const selected = marks.find((m) => m.kind === 'selected');
  if (selected === undefined) return;
  const { theme, clip, colours } = palette;
  const { size: s, space, lod } = theme;
  // As the label program shows a clip's name: only on a clip this wide (`layoutClips`).
  if (selected.width < Math.max(lod.name, clip.stripW)) return;
  let x = Math.max(selected.x, 0) + clip.line + s.clipPad;
  let maxX = selected.x + selected.width - s.clipPad;
  // The fade-in handle is the first fade handle; each is centred on its mark.
  const fadeIn = marks.find((m) => m.kind === 'fadeHandle');
  if (fadeIn !== undefined) x = Math.max(x, fadeIn.x + fadeIn.width / 2 + s.handle / 2 + space[1]);
  const gain = marks.find((m) => m.kind === 'gainHandle');
  if (gain !== undefined) maxX = Math.min(maxX, gain.x + gain.width / 2 - s.handle);
  const middle = selected.y + clip.strip / 2;
  list.push([
    area.x + x,
    area.y + middle - glyph.height / dpr / 2,
    area.x + maxX,
    0,
    ...rectValues(glyph),
    ...colours.clipText,
    0,
    0,
    0,
    space[4],
  ]);
}

/** One mark from the clip editor, as Signal draws it. */
function layoutMark(m: FrameMark, area: Area, palette: Palette, list: FloatList, mark: MarkPush): void {
  const { colours: c, theme, clip } = palette;
  const { size: s, space, radius } = theme;
  const x = area.x + m.x;
  const y = area.y + m.y;
  const keyline = { line: s.keyline, lineColour: c.keyline };
  switch (m.kind) {
    case 'selected': {
      // The clip as the shader draws it, a line in from each end; the band flush outside it.
      const w = Math.max(m.width - 2 * clip.line, 1);
      const r = Math.min(clip.radius, w / 2, m.height / 2);
      const out = s.line;
      mark(list, x + clip.line - out, y - out, w + 2 * out, m.height + 2 * out, c.selection, {
        radius: r + out,
        line: s.lineBold,
        kind: MarkShape.ring,
      });
      if (m.handles === true) {
        const barY = y + space[1];
        const barH = m.height - 2 * space[1];
        mark(list, x + clip.line, barY, s.trim, barH, c.selection, { radius: radius.xs });
        mark(list, x + clip.line + w - s.trim, barY, s.trim, barH, c.selection, { radius: radius.xs });
      }
      return;
    }
    // A handle is drawn at the theme's size, centred where the clip editor says a press
    // takes it; the press may reach further (`editing.ts`'s `handles`).
    case 'fadeHandle':
      mark(list, x + (m.width - s.handle) / 2, y, s.handle, s.handle, c.selection, keyline);
      return;
    case 'gainHandle':
      mark(list, x + (m.width - s.handle) / 2, y, s.handle, s.handle, c.selection, {
        ...keyline,
        kind: MarkShape.circle,
      });
      return;
    case 'gainLine':
      // Its height is the palette's: a line, centred on the gain.
      mark(list, x, y - s.line / 2, m.width, s.line, c.gainLine, { dash: s.dashGap });
      return;
    case 'dropLane':
      mark(list, x, y, m.width, m.height, c.dropLane);
      return;
    case 'dropLine':
      mark(list, x, y, m.width, m.height, c.dropLine);
      return;
  }
}

function rectValues(r: AtlasRect): [number, number, number, number] {
  return [r.x, r.y, r.width, r.height];
}
