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
//   click on the ruler           move the playhead there (seek)
//   drag on the ruler            holds the moment pressed under the pointer: sideways pans,
//                                up or down zooms time about it, both at once; the pointer
//                                is locked while it drags where the web view lets it
//   drag the playhead's tab      moves it with the pointer, seeking as it goes
//   drag in the loop band        an end resizes the loop, Alt on the middle moves it,
//                                anywhere else draws a new one, over the old one too
//   click on the loop            turns it on or off
//   main button in the arrangement   to the clip editor, if one is set (`setInput`): presses
//                                and double clicks
// The playhead and the loop land on the grid unless Shift is held (`ruler.ts`).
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
import { LabelAtlas, labelsUseFamily, loadLabelFonts } from './labels';
import {
  arrangementArea,
  CLIP_FLOATS,
  type ClipLayout,
  emptyFrameLayout,
  type FrameLayout,
  layoutClips,
  layoutFrame,
  type FrameMark,
  nameGlyph,
  nameIndex,
  type Size,
} from './layout';
import { OverflowGuard } from './overflow';
import { defaultPalette, type Palette } from './palette';
import { PeakCache, type PeakSource } from './peakCache';
import { type DrawCounters, emptyCounters, Stamp, STAMPS, TimelineRenderer } from './renderer';
import { DragPointer, type RulerContext, type RulerEffect, RulerGesture, type RulerPointer } from './ruler';

export interface TimelineOptions {
  readonly peaks: PeakSource;
  readonly report: (level: 'info' | 'warning' | 'error', message: string) => void;
  /** The person moved the playhead on the ruler: the transport seeks there (#30). */
  readonly onSeek?: (tick: number) => void;
  /** The person drew, moved or resized the loop in the ruler's loop band. */
  readonly onLoop?: (range: { readonly start: number; readonly end: number }) => void;
  /** The person clicked the loop in the ruler's loop band: it turns on or off (#187). */
  readonly onLoopToggle?: () => void;
  /** The colours, sizes and fonts to draw with (`createPalette`); Signal Ink if not given. */
  readonly palette?: Palette;
}

/** The loop range as the ruler draws it, in ticks. */
export interface LoopMarks {
  readonly start: number;
  readonly end: number;
  readonly on: boolean;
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
  /** Upload the clips on the next layout even if they are the same: the benchmark's worst case. */
  private forceUpload = false;
  /** Counts clip layouts, so the selected clip's name is looked up again only after one. */
  private layouts = 0;
  /** The selected clip, the layout its name was looked up in, and where it is in `names` (`nameIndex`). */
  private hidden: { clip: string | undefined; layout: number; index: number | undefined } = {
    clip: undefined,
    layout: -1,
    index: undefined,
  };
  /** Counts changes to what is drawn: sessions, edits, peaks arriving, pan and zoom. */
  private version = 0;
  private lastCamera: Camera | undefined;
  /** A texture filled up: lay out only what is near the screen, again whenever the view moves. */
  private visibleOnly = false;
  private readonly overflow = new OverflowGuard();
  private size: Size = { width: 0, height: 0, dpr: 1 };
  private status = '';
  private playheadTick = 0;
  private loop: LoopMarks | undefined;
  private snapping = true;
  private lastDrawMs = 0;
  private palette: Palette;
  /** The palette's fonts have loaded since labels were last drawn: draw them again. */
  private fontsArrived = false;
  /** Listening for faces that finish loading later, such as a subset a name first needs. */
  private fontsWatched = false;
  /** Faces that have loaded and been acted on: each clears the label texture once at most. */
  private readonly facesSeen = new WeakSet<FontFace>();
  /** Whether the person asked for less motion: the loading shimmer stands still. */
  private reduceMotion = false;
  private drag:
    | { pointerId: number; kind: 'pan'; x: number; y: number }
    | { pointerId: number; kind: 'input'; x: number; y: number }
    | {
        pointerId: number;
        kind: 'ruler';
        gesture: RulerGesture;
        pointer: DragPointer;
        shift: boolean;
        lockAsked: boolean;
      }
    | undefined;
  private input: ArrangementInput | undefined;
  private canvas: HTMLCanvasElement | undefined;
  /** Said once: the web view refused to lock the pointer for a ruler drag. */
  private lockRefusalReported = false;
  /** What drawing has asked of WebGL so far, kept across lost contexts, for the benchmark. */
  private readonly counts: DrawCounters = emptyCounters();
  /**
   * Where the last frame's time on the page went (`Stamp`), for the benchmark. Always taken:
   * nine `performance.now()` a frame cost far less than the millisecond WebKit's clock
   * resolves, and the frames measured are then the frames drawn every day, with no mode to
   * leave on or forget.
   */
  private readonly stamps = new Float64Array(STAMPS);

  constructor(
    gl: WebGL2RenderingContext,
    private readonly options: TimelineOptions,
  ) {
    this.palette = options.palette ?? defaultPalette;
    this.atlas = new LabelAtlas();
    this.atlas.setFonts(this.palette.fonts);
    this.loadFonts(this.palette);
    this.watchReducedMotion();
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

  /** The palette drawn with now. */
  get currentPalette(): Palette {
    return this.palette;
  }

  /**
   * Draws with another palette from the next frame: a theme swapped at run time. The clips
   * are laid out again, since their colours are in their buffers, and labels drawn again
   * in its fonts.
   */
  setPalette(palette: Palette): void {
    if (palette === this.palette) return;
    this.palette = palette;
    this.atlas.setFonts(palette.fonts);
    this.counts.labelClears += 1;
    this.loadFonts(palette);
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

  /** The loop range to draw on the ruler, or none. */
  setLoop(loop: LoopMarks | undefined): void {
    this.loop = loop;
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
    const area = arrangementArea(this.size, this.palette);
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
    this.forceUpload = true;
  }

  /** What drawing has asked of WebGL since the timeline was made: calls, uploads, layouts and label clears. */
  counters(): DrawCounters {
    return { ...this.counts };
  }

  /**
   * The last frame's times (`Stamp`), in milliseconds from `performance.now()`. The array is
   * the timeline's own, written again by every draw: read it before the next.
   */
  frameStamps(): Float64Array {
    return this.stamps;
  }

  /**
   * How long one WebGL call that waits for an answer takes, in microseconds
   * (`TimelineRenderer.roundTripMicros`); undefined while the timeline cannot draw.
   */
  glRoundTripMicros(calls = 1000): number | undefined {
    return this.renderer?.roundTripMicros(calls);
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
    const area = arrangementArea(this.size, this.palette);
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
    const stamps = this.stamps;
    stamps[Stamp.start] = started;

    // Text is drawn at the display's pixel ratio; a new ratio needs it drawn again. The
    // ratio is worked out from the canvas's size, so it wavers in its last digits as a
    // window at a fractional scale is resized; that is not a new ratio.
    if (Math.abs(this.atlas.pixelRatio - size.dpr) > 0.01 || this.fontsArrived) {
      if (this.fontsArrived) this.counts.fontClears += 1;
      this.counts.labelClears += 1;
      this.fontsArrived = false;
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
      if (this.atlas.full) {
        this.atlas.clear();
        this.counts.labelClears += 1;
      }
      if (renderer.peaksFull) renderer.clearPeaks();
      this.visibleOnly = true;
      this.dirty = true;
    }

    if (!this.layoutIfDirty(before)) stamps[Stamp.laidOut] = stamps[Stamp.uploaded] = performance.now();
    // The selected clip's name is placed with its handles, every frame (`layoutFrame`), and
    // hidden among the clips' names, so a new selection lays nothing out again.
    const marks = this.input?.marks() ?? [];
    const selected = marks.find((m) => m.kind === 'selected')?.clipId;
    const layout = this.clipLayout;
    const hidden = this.hidden;
    if (hidden.clip !== selected || hidden.layout !== this.layouts) {
      hidden.clip = selected;
      hidden.layout = this.layouts;
      hidden.index = layout === undefined ? undefined : nameIndex(layout, selected);
    }
    const camera = this.cameraNow();
    this.camera = camera;

    this.frame = layoutFrame(
      {
        size,
        camera,
        timeSignature: this.view.timeline.timeSignature,
        tracks: this.clipLayout?.tracks ?? [],
        playheadTick: this.playheadTick,
        loop: this.loop,
        status: this.status,
        marks,
        palette: this.palette,
        selectedName: layout === undefined ? undefined : nameGlyph(layout, hidden.index),
      },
      (text, font) => this.atlas.get(text, font),
      this.frame,
    );
    stamps[Stamp.frameLaidOut] = performance.now();
    // The shimmer over a clip still loading moves with the clock, not with frames drawn. With
    // no clip drawn loading it is not drawn, so it stays put rather than set every frame.
    const sweep = this.palette.theme.motion.duration.shimmer;
    const shimmering = (this.clipLayout?.drawnLoading ?? 0) > 0 && !this.reduceMotion && sweep > 0;
    renderer.draw({
      size,
      camera,
      secPerTick: 60 / (this.view.timeline.tempo * 960),
      frame: this.frame,
      atlas: this.atlas,
      palette: this.palette,
      shimmer: shimmering ? (started % sweep) / sweep : -1,
      hiddenName: hidden.index ?? -1,
    });
    this.lastDrawMs = (stamps[Stamp.end] ?? started) - started;
  }

  contextLost(): void {
    this.renderer = undefined;
    this.options.report('warning', 'The WebGL context was lost; the timeline is drawn again when it is back');
  }

  contextRestored(gl: WebGL2RenderingContext): void {
    try {
      this.renderer = new TimelineRenderer(gl, this.counts, this.stamps);
    } catch (e) {
      this.renderer = undefined;
      this.options.report('error', `The timeline cannot draw: ${e instanceof Error ? e.message : String(e)}`);
    }
    this.dirty = true;
    // Labels are uploaded whole to a new context.
    this.atlas.clear(this.atlas.pixelRatio);
    this.counts.labelClears += 1;
  }

  /** The GPU drawing the timeline, as the web view names it; undefined while it cannot draw. */
  get gpu(): string | undefined {
    return this.renderer?.gpu;
  }

  /**
   * Whether `flat` outputs are taken from the first vertex (`TimelineRenderer.firstVertex`);
   * undefined while it cannot draw.
   */
  get firstVertex(): boolean | undefined {
    return this.renderer?.firstVertex;
  }

  /** The renderer, for the self-check's pixel test. */
  get rendererForCheck(): TimelineRenderer | undefined {
    return this.renderer;
  }

  /** Lays the clips out and uploads them if anything changed; true if it did, with its times in `stamps`. */
  private layoutIfDirty(camera: Camera): boolean {
    const renderer = this.renderer;
    if (!this.dirty || renderer === undefined) return false;
    this.dirty = false;
    const area = arrangementArea(this.size, this.palette);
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
        icon: (name, iconSize, stroke) => this.atlas.icon(name, iconSize, stroke),
        palette: this.palette,
        ...(this.visibleOnly ? { visible } : {}),
      },
      this.clipLayout,
    );
    this.layouts += 1;
    this.peaks.endUse();
    this.stamps[Stamp.laidOut] = performance.now();
    renderer.setClips(this.clipLayout.clips, this.clipLayout.names, this.forceUpload, this.clipLayout.namesUpTo);
    this.stamps[Stamp.uploaded] = performance.now();
    this.forceUpload = false;
    this.counts.relayouts += 1;
    return true;
  }

  /** What the camera must stay inside: the content and a little past it, and the arrangement's size. */
  bounds(): Bounds {
    const area = arrangementArea(this.size, this.palette);
    const bar = barTicks(this.view.timeline.timeSignature);
    return {
      endTick: Math.max(this.clipLayout?.endTick ?? 0, 16 * bar) + 4 * bar,
      tracks: this.view.trackOrder.length,
      width: area.width,
      height: area.height,
    };
  }

  /**
   * Asks the web view for the palette's fonts, which are bundled (ADR-0029) and load only
   * when asked for, in every subset. Labels drawn before a face arrives are in a fallback
   * face, so they are all drawn again once `load` resolves. That is the only redraw in
   * WKWebView, which never fires `loadingdone`. WebView2 and Chromium fire it, so there a
   * face that arrives later draws them again too, but only a face in a family the labels
   * are drawn in, and only once: clearing the label texture lays every clip out again and
   * draws every label, which is a slow frame, and the page loads faces of its own (#171).
   */
  private loadFonts(palette: Palette): void {
    if (typeof document === 'undefined' || typeof document.fonts === 'undefined') return;
    if (!this.fontsWatched) {
      this.fontsWatched = true;
      document.fonts.addEventListener('loadingdone', (e) => {
        const fonts = Object.values(this.palette.fonts);
        for (const face of e.fontfaces) {
          if (this.facesSeen.has(face) || !labelsUseFamily(face.family, fonts)) continue;
          this.facesSeen.add(face);
          this.fontsArrived = true;
        }
      });
    }
    loadLabelFonts(document.fonts, Object.values(palette.fonts))
      .then(() => {
        if (this.palette === palette) this.fontsArrived = true;
      })
      .catch(() => undefined);
  }

  /** Follows the person's reduced motion setting, as CSS does. */
  private watchReducedMotion(): void {
    if (typeof matchMedia !== 'function') return;
    const query = matchMedia('(prefers-reduced-motion: reduce)');
    this.reduceMotion = query.matches;
    query.addEventListener('change', () => (this.reduceMotion = query.matches));
  }

  private cameraNow(): Camera {
    const bounds = this.bounds();
    return clampCamera(this.camera ?? initialCamera(bounds), bounds);
  }

  // -------------------------------------------------------------------------- input

  /** Listens to the canvas for pan, zoom, playhead placement, the loop and the clip editor. */
  attach(canvas: HTMLCanvasElement): void {
    this.canvas = canvas;
    canvas.addEventListener('wheel', (e) => this.wheel(e), { passive: false });
    canvas.addEventListener('pointerdown', (e) => this.pointerDown(e, canvas));
    canvas.addEventListener('pointermove', (e) => this.pointerMove(e, canvas));
    canvas.addEventListener('pointerup', (e) => this.pointerEnd(e, false));
    canvas.addEventListener('pointercancel', (e) => this.pointerEnd(e, true));
    canvas.addEventListener('dblclick', (e) => {
      const at = this.pointAt(e.offsetX, e.offsetY);
      if (e.button === 0 && at.inside && this.input?.doubleClick?.(at.x, at.y) === true) e.preventDefault();
    });
    // A middle click would otherwise start the browser's autoscroll on some platforms.
    canvas.addEventListener('auxclick', (e) => e.preventDefault());
    document.addEventListener('pointerlockchange', () => {
      // A lock granted after the drag ended, as when the button came up quickly, is let go.
      if (document.pointerLockElement === canvas && this.drag?.kind !== 'ruler') document.exitPointerLock();
    });
    document.addEventListener('pointerlockerror', () => {
      if (this.lockRefusalReported) return;
      this.lockRefusalReported = true;
      this.options.report(
        'info',
        'The web view refused to lock the pointer for a drag on the ruler; the drag follows the pointer, and the mouse at the edge of the screen where the web view reports its movement there',
      );
    });
  }

  private wheel(e: WheelEvent): void {
    e.preventDefault();
    const area = arrangementArea(this.size, this.palette);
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
    if (e.button === 1) {
      e.preventDefault();
      this.drag = { pointerId: e.pointerId, kind: 'pan', x: e.offsetX, y: e.offsetY };
    } else if (e.button !== 0) {
      return;
    } else {
      const at = { x: e.offsetX, y: e.offsetY };
      const gesture = RulerGesture.begin(this.rulerContext(), this.rulerPointer(at, e.shiftKey, e.altKey));
      if (gesture !== undefined) {
        this.drag = {
          pointerId: e.pointerId,
          kind: 'ruler',
          gesture,
          pointer: new DragPointer(at),
          shift: e.shiftKey,
          lockAsked: false,
        };
      } else if (this.input !== undefined && this.pointAt(e.offsetX, e.offsetY).inside) {
        const point = this.pointAt(e.offsetX, e.offsetY);
        if (!this.input.down(point.x, point.y, mods(e))) return;
        this.drag = { pointerId: e.pointerId, kind: 'input', x: e.offsetX, y: e.offsetY };
      } else {
        return;
      }
    }
    canvas.setPointerCapture(e.pointerId);
  }

  private pointerMove(e: PointerEvent, canvas: HTMLCanvasElement): void {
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
      return;
    }
    if (drag.kind === 'pan') {
      this.camera = pan(this.cameraNow(), e.offsetX - drag.x, e.offsetY - drag.y, this.bounds());
      drag.x = e.offsetX;
      drag.y = e.offsetY;
      return;
    }
    const locked = document.pointerLockElement === canvas;
    const at = drag.pointer.moved(e, locked);
    drag.shift = e.shiftKey;
    this.apply(drag.gesture.move(this.rulerPointer(at, e.shiftKey, e.altKey)));
    if (drag.gesture.kind === 'ruler' && drag.gesture.dragging) {
      canvas.style.cursor = 'grabbing';
      // Locked, the pointer has no edge to stop at, so a drag up can zoom out as far as it likes.
      if (!drag.lockAsked) {
        drag.lockAsked = true;
        lockPointer(canvas);
      }
    }
  }

  private pointerEnd(e: PointerEvent, cancelled: boolean): void {
    const drag = this.drag;
    if (drag?.pointerId !== e.pointerId) return;
    this.drag = undefined;
    const locked = this.canvas !== undefined && document.pointerLockElement === this.canvas;
    if (drag.kind === 'ruler' && !cancelled) {
      const at = drag.pointer.moved(e, locked);
      this.apply(drag.gesture.end(this.rulerPointer(at, e.shiftKey, e.altKey)));
    } else if (drag.kind === 'input') {
      if (cancelled) {
        this.input?.cancel();
      } else {
        const at = this.pointAt(e.offsetX, e.offsetY);
        this.input?.up(at.x, at.y, mods(e));
      }
    }
    if (locked) document.exitPointerLock();
    if (!cancelled) this.hover(e);
  }

  /** The cursor shows what a press would do here: on the ruler, its own; in the arrangement, the clip editor's. */
  private hover(e: PointerEvent): void {
    const canvas = this.canvas;
    if (canvas === undefined) return;
    const ruler =
      this.drag === undefined
        ? RulerGesture.hover(this.rulerContext(), this.rulerPointer({ x: e.offsetX, y: e.offsetY }, false, e.altKey))
        : '';
    const at = this.pointAt(e.offsetX, e.offsetY);
    const cursor =
      ruler !== ''
        ? ruler
        : this.input !== undefined && (at.inside || this.drag?.kind === 'input')
          ? this.input.cursorAt(at.x, at.y)
          : 'default';
    if (canvas.style.cursor !== cursor) canvas.style.cursor = cursor;
  }

  /** A place on the canvas as the ruler takes it: x from the arrangement's left edge. */
  private rulerPointer(at: { readonly x: number; readonly y: number }, shift = false, alt = false): RulerPointer {
    return { x: at.x - arrangementArea(this.size, this.palette).x, y: at.y, shift, alt };
  }

  private rulerContext(): RulerContext {
    return {
      rulerHeight: this.palette.metrics.rulerHeight,
      loopBandTop: this.palette.metrics.loopBandTop,
      camera: this.cameraNow(),
      bounds: this.bounds(),
      snap: (tick, on) => this.snapTick(tick, on),
      snapping: this.snapping,
      loop: this.loop,
      canLoop: this.options.onLoop !== undefined,
      playhead: this.playheadTick,
      playheadTop: this.palette.metrics.rulerHeight - this.palette.theme.size.playheadTabH,
    };
  }

  private apply(effect: RulerEffect | undefined): void {
    if (effect === undefined) return;
    if (effect.type === 'camera') {
      this.camera = effect.camera;
    } else if (effect.type === 'seek') {
      this.setPlayhead(effect.tick);
      this.options.onSeek?.(effect.tick);
    } else if (effect.type === 'loopToggle') {
      // Drawn at once, as a drawn loop is.
      if (this.loop !== undefined) this.loop = { ...this.loop, on: !this.loop.on };
      this.options.onLoopToggle?.();
    } else {
      // Drawn at once, before the transport's own copy comes back.
      this.loop = { ...effect.range, on: true };
      this.options.onLoop?.(effect.range);
    }
  }
}

function mods(e: PointerEvent): { shift: boolean; alt: boolean } {
  return { shift: e.shiftKey, alt: e.altKey };
}

/** Asks for the pointer to be locked to `canvas`; a refusal comes as `pointerlockerror`. */
function lockPointer(canvas: HTMLCanvasElement): void {
  // Older web views return nothing, newer ones a promise that rejects on a refusal.
  try {
    const asked: unknown = canvas.requestPointerLock();
    if (asked instanceof Promise) asked.catch(() => undefined);
  } catch {
    // Not offered at all: the drag follows the pointer instead.
  }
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
