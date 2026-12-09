// SPDX-License-Identifier: GPL-3.0-or-later
//
// The timeline (#31, UX-2): tracks, clips with waveforms, the grid, the ruler and the
// playhead, drawn on the GPU, with pan, zoom and snapping to the grid.
//
// It draws a `SessionView` and never changes it: every change to a session is an
// operation, made by the clip editor (#32, `ArrangementInput`), which the main button's
// presses in the arrangement go to. The session model has no feed of what changed yet
// (ADR-0014), so whoever applies operations calls `sessionChanged`, and the clips are
// laid out again before the next frame; pan and zoom alone lay out nothing.
//
// Input:
//   wheel or two-finger scroll   pan; Shift+wheel pans across
//   Ctrl/Cmd+wheel or pinch      zoom time about the pointer
//   Alt+wheel                    zoom track height about the pointer
//   middle-button drag           pan
//   click or drag on the ruler   place the playhead, on the grid unless Shift is held
//   main button in the arrangement   to the clip editor, if one is set (`setInput`): presses
//                                and double clicks
// Snapping is on unless turned off (`setSnap`).

import { Session, type SessionView } from '@collabgod/session';
import type { Painter } from '../surface';
import {
  type Bounds,
  type Camera,
  clampCamera,
  fitAll,
  initialCamera,
  pan,
  rowToY,
  tickToX,
  xToTick,
  zoomTime,
  zoomTracks,
} from './camera';
import { barTicks, snapTick } from './grid';
import { LabelAtlas } from './labels';
import {
  arrangementArea,
  CLIP_FLOATS,
  type ClipLayout,
  emptyFrameLayout,
  type FrameLayout,
  layoutClips,
  layoutFrame,
  type FrameMark,
  type Size,
} from './layout';
import { OverflowGuard } from './overflow';
import { metrics } from './palette';
import { PeakCache, type PeakSource } from './peakCache';
import { TimelineRenderer } from './renderer';

export interface TimelineOptions {
  readonly peaks: PeakSource;
  readonly report: (level: 'info' | 'warning' | 'error', message: string) => void;
}

/** What the main button does in the arrangement: x and y are CSS pixels inside it. */
export interface ArrangementInput {
  /** True if it takes the pointer until it is let go. */
  down(x: number, y: number, mods: { shift: boolean; alt: boolean }): boolean;
  move(x: number, y: number, mods: { shift: boolean; alt: boolean }): void;
  up(x: number, y: number, mods: { shift: boolean; alt: boolean }): void;
  /** The pointer was lost; true if that ended something. */
  cancel(): boolean;
  cursorAt(x: number, y: number): string;
  /** A double click of the main button; true if it did something. */
  doubleClick?(x: number, y: number): boolean;
  /** What to draw over the clips this frame. */
  marks(): readonly FrameMark[];
}

/** A point in the canvas, as the arrangement sees it. */
export interface ArrangementPoint {
  /** CSS pixels inside the arrangement. */
  readonly x: number;
  readonly y: number;
  /** Whether it is in the arrangement, not on the ruler or the track headers. */
  readonly inside: boolean;
  /** The tick under it, not snapped. */
  readonly tick: number;
  /** The track there, if there is one. */
  readonly trackId: string | undefined;
}

export interface TimelineStats {
  readonly tracks: number;
  readonly clips: number;
  readonly missing: number;
  readonly loading: number;
  readonly peakBytes: number;
  /** Milliseconds the last draw took on the page, from layout to the last WebGL call. */
  readonly drawMs: number;
}

export class Timeline implements Painter {
  private view: SessionView = Session.empty('unsaved');
  private camera: Camera | undefined;
  private renderer: TimelineRenderer | undefined;
  private readonly atlas: LabelAtlas;
  readonly peaks: PeakCache;
  private clipLayout: ClipLayout | undefined;
  private frame: FrameLayout = emptyFrameLayout();
  private dirty = true;
  /** Counts changes to what is drawn: sessions, edits, peaks arriving, pan and zoom. */
  private version = 0;
  private lastCamera: Camera | undefined;
  /** A texture filled up: lay out only what is near the screen, again whenever the view moves. */
  private visibleOnly = false;
  private readonly overflow = new OverflowGuard();
  private size: Size = { width: 0, height: 0, dpr: 1 };
  private status = '';
  private playheadTick = 0;
  private snapping = true;
  private lastDrawMs = 0;
  private drag: { pointerId: number; kind: 'pan' | 'playhead' | 'input'; x: number; y: number } | undefined;
  private input: ArrangementInput | undefined;
  private canvas: HTMLCanvasElement | undefined;

  constructor(
    gl: WebGL2RenderingContext,
    private readonly options: TimelineOptions,
  ) {
    this.atlas = new LabelAtlas();
    this.peaks = new PeakCache(options.peaks, {
      onChange: () => {
        this.dirty = true;
        this.version += 1;
      },
      onError: (message) => options.report('warning', message),
    });
    this.contextRestored(gl);
  }

  // -------------------------------------------------------------------------- what is drawn

  /** Draws this session from now on. */
  setSession(view: SessionView): void {
    this.view = view;
    this.dirty = true;
    this.version += 1;
    this.visibleOnly = false;
  }

  get session(): SessionView {
    return this.view;
  }

  /** The session changed: lay its clips out again before the next frame. */
  sessionChanged(): void {
    this.dirty = true;
    this.version += 1;
  }

  setStatus(status: string): void {
    this.status = status;
  }

  get playhead(): number {
    return this.playheadTick;
  }

  setPlayhead(tick: number): void {
    this.playheadTick = Math.max(0, tick);
  }

  get snap(): boolean {
    return this.snapping;
  }

  setSnap(on: boolean): void {
    this.snapping = on;
  }

  /** `tick` on the grid on screen, or to a whole tick with snapping off: what a drag lands on. */
  snapTick(tick: number, force?: boolean): number {
    return snapTick(tick, this.view.timeline.timeSignature, this.cameraNow().ticksPerPx, force ?? this.snapping);
  }

  /** Where `offsetX`, `offsetY` in the canvas is in the arrangement. */
  pointAt(offsetX: number, offsetY: number): ArrangementPoint {
    const area = arrangementArea(this.size);
    const camera = this.cameraNow();
    const x = offsetX - area.x;
    const y = offsetY - area.y;
    const inside = x >= 0 && y >= 0 && x <= area.width && y <= area.height;
    const row = Math.floor((y + camera.scrollY) / camera.trackHeight);
    return {
      x,
      y,
      inside,
      tick: Math.max(0, xToTick(camera, x)),
      trackId: inside ? this.view.trackOrder[row] : undefined,
    };
  }

  /** Where the main button's presses in the arrangement go. */
  setInput(input: ArrangementInput | undefined): void {
    this.input = input;
  }

  /** Where the view is now. */
  get currentCamera(): Camera {
    return this.cameraNow();
  }

  /** Moves the view. Kept inside the content. */
  setCamera(camera: Camera): void {
    this.camera = clampCamera(camera, this.bounds());
  }

  /** Shows everything: the whole session across the width and every track if they fit. */
  fit(): void {
    this.layoutIfDirty(this.cameraNow());
    this.camera = fitAll(this.bounds(), barTicks(this.view.timeline.timeSignature));
  }

  /** Lays the clips out again on the next frame even if nothing changed: the benchmark's worst case for edits. */
  relayoutNextFrame(): void {
    this.dirty = true;
  }

  stats(): TimelineStats {
    const layout = this.clipLayout;
    return {
      tracks: this.view.trackOrder.length,
      clips: this.view.clips.size,
      missing: layout?.missing ?? 0,
      loading: layout?.loading ?? 0,
      peakBytes: this.peaks.bytes,
      drawMs: this.lastDrawMs,
    };
  }

  /** How many clips are at least partly on screen now. */
  clipsOnScreen(): number {
    const layout = this.clipLayout;
    if (layout === undefined) return 0;
    const camera = this.cameraNow();
    const area = arrangementArea(this.size);
    const data = layout.clips.data;
    let n = 0;
    for (let i = 0; i < layout.clips.count; i++) {
      const at = i * CLIP_FLOATS;
      const start = data[at] ?? 0;
      const row = data[at + 1] ?? 0;
      const length = data[at + 2] ?? 0;
      const x0 = tickToX(camera, start);
      const x1 = tickToX(camera, start + length);
      const y = rowToY(camera, row);
      if (x1 > 0 && x0 < area.width && y + camera.trackHeight > 0 && y < area.height) n += 1;
    }
    return n;
  }

  // -------------------------------------------------------------------------- drawing

  draw(size: Size): void {
    const started = performance.now();
    this.size = size;
    const renderer = this.renderer;
    if (renderer === undefined) return;

    // Text is drawn at the display's pixel ratio; a new ratio needs it drawn again. The
    // ratio is worked out from the canvas's size, so it wavers in its last digits as a
    // window at a fractional scale is resized; that is not a new ratio.
    if (Math.abs(this.atlas.pixelRatio - size.dpr) > 0.01) {
      this.atlas.clear(size.dpr);
      this.dirty = true;
      this.version += 1;
    }

    const before = this.cameraNow();
    if (!sameCamera(before, this.lastCamera)) {
      this.version += 1;
      if (this.visibleOnly) this.dirty = true;
    }
    this.lastCamera = before;

    // A full texture is cleared and filled again with only what is near the screen, and
    // from then on the layout follows the view. If it is still full after that, some
    // labels or waveforms are left out until the next change (`OverflowGuard`).
    const full = this.atlas.full || renderer.peaksFull;
    if (this.overflow.shouldClear(full, this.version, started)) {
      if (this.atlas.full) this.atlas.clear();
      if (renderer.peaksFull) renderer.clearPeaks();
      this.visibleOnly = true;
      this.dirty = true;
    }

    this.layoutIfDirty(before);
    const camera = this.cameraNow();
    this.camera = camera;

    this.frame = layoutFrame(
      {
        size,
        camera,
        timeSignature: this.view.timeline.timeSignature,
        tracks: this.clipLayout?.tracks ?? [],
        playheadTick: this.playheadTick,
        status: this.status,
        marks: this.input?.marks() ?? [],
      },
      (text, font) => this.atlas.get(text, font),
      this.frame,
    );
    renderer.draw({
      size,
      camera,
      secPerTick: 60 / (this.view.timeline.tempo * 960),
      frame: this.frame,
      atlas: this.atlas,
    });
    this.lastDrawMs = performance.now() - started;
  }

  contextLost(): void {
    this.renderer = undefined;
    this.options.report('warning', 'The WebGL context was lost; the timeline is drawn again when it is back');
  }

  contextRestored(gl: WebGL2RenderingContext): void {
    try {
      this.renderer = new TimelineRenderer(gl);
    } catch (e) {
      this.renderer = undefined;
      this.options.report('error', `The timeline cannot draw: ${e instanceof Error ? e.message : String(e)}`);
    }
    this.dirty = true;
    // Labels are uploaded whole to a new context.
    this.atlas.clear(this.atlas.pixelRatio);
  }

  /** The GPU drawing the timeline, as the web view names it; undefined while it cannot draw. */
  get gpu(): string | undefined {
    return this.renderer?.gpu;
  }

  /** The renderer, for the self-check's pixel test. */
  get rendererForCheck(): TimelineRenderer | undefined {
    return this.renderer;
  }

  private layoutIfDirty(camera: Camera): void {
    const renderer = this.renderer;
    if (!this.dirty || renderer === undefined) return;
    this.dirty = false;
    const area = arrangementArea(this.size);
    // Near the screen: within half a screen of it either way.
    const visible = (start: number, end: number, row: number): boolean => {
      const y = rowToY(camera, row);
      return (
        tickToX(camera, start) < area.width * 1.5 &&
        tickToX(camera, end) > -area.width * 0.5 &&
        y < area.height * 1.5 &&
        y + camera.trackHeight > -area.height * 0.5
      );
    };
    this.peaks.beginUse();
    this.clipLayout = layoutClips(
      this.view,
      {
        peaks: (sample) => this.peaks.get(sample),
        place: (fileHash, pyramid) => renderer.placePeaks(fileHash, pyramid),
        label: (text, font) => this.atlas.get(text, font),
        ...(this.visibleOnly ? { visible } : {}),
      },
      this.clipLayout,
    );
    this.peaks.endUse();
    renderer.setClips(this.clipLayout.clips, this.clipLayout.names);
  }

  /** What the camera must stay inside: the content and a little past it, and the arrangement's size. */
  bounds(): Bounds {
    const area = arrangementArea(this.size);
    const bar = barTicks(this.view.timeline.timeSignature);
    return {
      endTick: Math.max(this.clipLayout?.endTick ?? 0, 16 * bar) + 4 * bar,
      tracks: this.view.trackOrder.length,
      width: area.width,
      height: area.height,
    };
  }

  private cameraNow(): Camera {
    const bounds = this.bounds();
    return clampCamera(this.camera ?? initialCamera(bounds), bounds);
  }

  // -------------------------------------------------------------------------- input

  /** Listens to the canvas for pan, zoom and playhead placement. */
  attach(canvas: HTMLCanvasElement): void {
    canvas.addEventListener('wheel', (e) => this.wheel(e), { passive: false });
    this.canvas = canvas;
    canvas.addEventListener('pointerdown', (e) => this.pointerDown(e, canvas));
    canvas.addEventListener('pointermove', (e) => this.pointerMove(e));
    canvas.addEventListener('pointerup', (e) => {
      if (this.drag?.pointerId !== e.pointerId) return;
      if (this.drag.kind === 'input') {
        const at = this.pointAt(e.offsetX, e.offsetY);
        this.input?.up(at.x, at.y, mods(e));
      }
      this.drag = undefined;
      this.hover(e);
    });
    canvas.addEventListener('pointercancel', (e) => {
      if (this.drag?.pointerId !== e.pointerId) return;
      if (this.drag.kind === 'input') this.input?.cancel();
      this.drag = undefined;
    });
    canvas.addEventListener('dblclick', (e) => {
      const at = this.pointAt(e.offsetX, e.offsetY);
      if (e.button === 0 && at.inside && this.input?.doubleClick?.(at.x, at.y) === true) e.preventDefault();
    });
    // A middle click would otherwise start the browser's autoscroll on some platforms.
    canvas.addEventListener('auxclick', (e) => e.preventDefault());
  }

  private wheel(e: WheelEvent): void {
    e.preventDefault();
    const area = arrangementArea(this.size);
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? area.height : 1;
    const dx = e.deltaX * unit;
    const dy = e.deltaY * unit;
    const x = Math.min(Math.max(0, e.offsetX - area.x), area.width);
    const y = Math.min(Math.max(0, e.offsetY - area.y), area.height);
    const bounds = this.bounds();
    const camera = this.cameraNow();
    const step = (d: number): number => Math.exp(-Math.max(-60, Math.min(60, d)) * 0.01);
    if (e.ctrlKey || e.metaKey) this.camera = zoomTime(camera, step(dy), x, bounds);
    else if (e.altKey) this.camera = zoomTracks(camera, step(dy), y, bounds);
    else if (e.shiftKey) this.camera = pan(camera, -(dx === 0 ? dy : dx), 0, bounds);
    else this.camera = pan(camera, -dx, -dy, bounds);
  }

  private pointerDown(e: PointerEvent, canvas: HTMLCanvasElement): void {
    const area = arrangementArea(this.size);
    if (e.button === 1) {
      e.preventDefault();
      this.drag = { pointerId: e.pointerId, kind: 'pan', x: e.offsetX, y: e.offsetY };
    } else if (e.button === 0 && e.offsetY < metrics.rulerHeight && e.offsetX >= area.x) {
      this.drag = { pointerId: e.pointerId, kind: 'playhead', x: e.offsetX, y: e.offsetY };
      this.placePlayhead(e);
    } else if (e.button === 0 && this.input !== undefined && this.pointAt(e.offsetX, e.offsetY).inside) {
      const at = this.pointAt(e.offsetX, e.offsetY);
      if (!this.input.down(at.x, at.y, mods(e))) return;
      this.drag = { pointerId: e.pointerId, kind: 'input', x: e.offsetX, y: e.offsetY };
    } else {
      return;
    }
    canvas.setPointerCapture(e.pointerId);
  }

  private pointerMove(e: PointerEvent): void {
    const drag = this.drag;
    if (drag === undefined) {
      this.hover(e);
      return;
    }
    if (drag.pointerId !== e.pointerId) return;
    if (drag.kind === 'input') {
      const at = this.pointAt(e.offsetX, e.offsetY);
      this.input?.move(at.x, at.y, mods(e));
      this.hover(e);
    } else if (drag.kind === 'pan') {
      this.camera = pan(this.cameraNow(), e.offsetX - drag.x, e.offsetY - drag.y, this.bounds());
      drag.x = e.offsetX;
      drag.y = e.offsetY;
    } else {
      this.placePlayhead(e);
    }
  }

  /** The cursor shows what a press would do here. */
  private hover(e: PointerEvent): void {
    const canvas = this.canvas;
    if (canvas === undefined) return;
    const at = this.pointAt(e.offsetX, e.offsetY);
    const cursor =
      this.input !== undefined && (at.inside || this.drag?.kind === 'input')
        ? this.input.cursorAt(at.x, at.y)
        : 'default';
    if (canvas.style.cursor !== cursor) canvas.style.cursor = cursor;
  }

  private placePlayhead(e: PointerEvent): void {
    const area = arrangementArea(this.size);
    const tick = xToTick(this.cameraNow(), e.offsetX - area.x);
    this.setPlayhead(this.snapTick(tick, this.snapping && !e.shiftKey));
  }
}

function mods(e: PointerEvent): { shift: boolean; alt: boolean } {
  return { shift: e.shiftKey, alt: e.altKey };
}

function sameCamera(a: Camera, b: Camera | undefined): boolean {
  return (
    b !== undefined &&
    a.originTick === b.originTick &&
    a.ticksPerPx === b.ticksPerPx &&
    a.scrollY === b.scrollY &&
    a.trackHeight === b.trackHeight
  );
}
