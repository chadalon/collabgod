// SPDX-License-Identifier: GPL-3.0-or-later
//
// Draws the timeline with WebGL2, the only API the interface draws with: WebGPU is
// missing on macOS before 26 (webview-ui finding 3). Every program comes from
// `shaders.ts` and is built with `buildProgram`, so `--bridge-check` has compiled and
// linked each one in WKWebView and WebView2 before it ships (#20).
//
// Each list from `layout.ts` is one instanced draw. How things look comes from the
// palette (`palette.ts`): the clip shader's style is set as uniforms when the palette
// changes, not every frame. Waveform peaks live in one RG8
// texture, `PEAK_ATLAS_WIDTH` peaks a row, each sample's pyramid in a run of texels
// placed by `PeakAtlasLayout`. Labels live in a second texture, drawn by `LabelAtlas`.

import { buildProgram } from '../glsl';
import {
  clipProgram,
  labelProgram,
  markProgram,
  PEAK_ATLAS_WIDTH,
  rectProgram,
  type ShaderProgramSource,
} from '../shaders';
import type { Camera } from './camera';
import type { LabelAtlas } from './labels';
import {
  arrangementArea,
  CLIP_FLOATS,
  type FloatList,
  type FrameLayout,
  LABEL_FLOATS,
  MARK_FLOATS,
  RECT_FLOATS,
  type Size,
} from './layout';
import { hexToRgba } from '@collabgod/design';
import type { Palette } from './palette';
import type { PeakPyramid } from './peaks';

/** Where each sample's peaks go in the waveform texture. Pure, so it is tested without WebGL. */
export class PeakAtlasLayout {
  private readonly placed = new Map<string, number>();
  private next = 0;

  constructor(
    readonly width: number,
    /** The most rows the texture may have. */
    readonly maxRows: number,
  ) {}

  /** The first texel of `key`'s run, if it has been placed. */
  find(key: string): number | undefined {
    return this.placed.get(key);
  }

  /** The first texel of `key`'s run of `texels`, placing it after the last if it is new; undefined if it does not fit. */
  place(key: string, texels: number): { base: number; isNew: boolean } | undefined {
    const known = this.placed.get(key);
    if (known !== undefined) return { base: known, isNew: false };
    if (this.next + texels > this.width * this.maxRows) return undefined;
    const base = this.next;
    this.placed.set(key, base);
    this.next += texels;
    return { base, isNew: true };
  }

  /** Rows in use. */
  get rows(): number {
    return Math.ceil(this.next / this.width);
  }

  clear(): void {
    this.placed.clear();
    this.next = 0;
  }
}

interface Batch {
  readonly vao: WebGLVertexArrayObject;
  readonly buffer: WebGLBuffer;
  bytes: number;
  count: number;
}

/**
 * A list uploaded to one of a few buffers in turn, each with its own vertex array, so an
 * upload never writes into a buffer the GPU may still be drawing from. WebKit's WebGL on
 * Metal keeps one copy of a STATIC_DRAW buffer, and writing to it waits until the GPU has
 * finished every frame that read it (#171). Read in ANGLE's `BufferMtl.mm` in Safari 15.0
 * and 15.4 (WebKit 612 and 613), and in Safari 16.6 (WebKit 615, tag
 * releases/Apple/Safari-16.6-macOS-13.7): there `setDataImpl` gives a STATIC_DRAW buffer
 * one Metal buffer (`maxBuffers = 1`), and `setSubDataImpl` writes it through
 * `Buffer::map` (`mtl_resources.mm`), which, while the GPU uses it, flushes and waits
 * (`ensureResourceReadyForCPU`). On the maintainer's Mac, WebKit 615 runs WebGL in the
 * page's own process: its `getError` takes about 1 microsecond, not a round trip. So the
 * wait is inside `bufferSubData`, in the page's work.
 */
interface Ring {
  readonly slots: readonly Batch[];
  /** The slot drawn from. */
  current: number;
  /** What it holds, to skip uploading the same again. */
  readonly last: LastUpload;
}

/** The floats last uploaded to a batch. */
interface LastUpload {
  floats: Float32Array;
  length: number;
}

/**
 * Buffers in a ring. WebKit 615 lets up to 3 frames be in flight (`maxPendingFrames`: each
 * frame waits for the fence of the frame 3 before it), so a buffer drawn in any of the last
 * 3 frames may still be read by the GPU. The ring moves on once an upload, so with at most
 * one upload a frame the one written with 4 was last drawn 4 frames back, which has
 * finished: 4 is the fewest that never wait. A resize can make two uploads in a frame (the
 * `ResizeObserver` draws too), and then one may wait; the benchmark leaves the window alone.
 */
export const RING_SLOTS = 4;

type Uniforms<N extends string> = Record<N, WebGLUniformLocation | null>;

/** `WEBGL_provoking_vertex`, which TypeScript's DOM types do not have. */
interface ProvokingVertexExtension {
  readonly FIRST_VERTEX_CONVENTION_WEBGL: number;
  provokingVertexWEBGL(provokeMode: number): void;
}

/** The extensions the renderer asks for, by name. */
interface Extensions {
  readonly WEBGL_debug_renderer_info: WEBGL_debug_renderer_info;
  readonly WEBGL_provoking_vertex: ProvokingVertexExtension;
}

/**
 * What the timeline has asked of WebGL, counted as it goes, for the benchmark's report
 * (#171): WKWebView pays a fixed cost per call, and WebGL on Metal waits for the GPU on
 * uploads (and, with `flat` outputs, on every draw), so these say where a slow frame went
 * on a machine whose GPU cannot be timed from the page.
 */
export interface DrawCounters {
  /** WebGL calls made. */
  calls: number;
  /** Bytes sent to the GPU: buffers and textures. */
  uploadBytes: number;
  /** Times every clip was laid out and uploaded again. */
  relayouts: number;
  /** Times the label texture was cleared and every label drawn again. */
  labelClears: number;
  /** Of those, the times a font had arrived. */
  fontClears: number;
  /**
   * Label pixels read back from the label canvas (`getImageData`, one a region), to upload
   * them. WebKit 615's defaults put Canvas 2D in the GPU process on macOS (not measured
   * here), so each read would wait for an answer.
   */
  readbacks: number;
}

export function emptyCounters(): DrawCounters {
  return { calls: 0, uploadBytes: 0, relayouts: 0, labelClears: 0, fontClears: 0, readbacks: 0 };
}

/**
 * Where the page's time in a frame went, for the benchmark: `performance.now()` at fixed
 * points of `Timeline.draw` and `TimelineRenderer.draw`, written into one array made once,
 * so timing a frame makes no garbage. A part that did not run this frame takes no time: its
 * stamp is the one before it. Each names the point the part before it ends at.
 */
export const Stamp = {
  /** `Timeline.draw` begins. */
  start: 0,
  /** The clips laid out again (`layoutClips`), or not, as most frames. */
  laidOut: 1,
  /** The clips and their names sent to WebGL (`setClips`). */
  uploaded: 2,
  /** `layoutFrame`: the grid, ruler, headers, playhead and labels for this frame. */
  frameLaidOut: 3,
  /** New peaks and labels uploaded, label pixels read back first (`flushLabels`). */
  labels: 4,
  /** The per-frame lists uploaded, those that changed. */
  lists: 5,
  /** The canvas cleared. */
  cleared: 6,
  /** The lanes and the clips drawn. */
  clips: 7,
  /** Everything else drawn: names, marks, the ruler and headers. `Timeline.draw` ends. */
  end: 8,
} as const;

/** How many stamps a frame has. */
export const STAMPS = 9;

export interface DrawInput {
  readonly size: Size;
  readonly camera: Camera;
  /** Seconds per tick at the project's tempo. */
  readonly secPerTick: number;
  readonly frame: FrameLayout;
  readonly atlas: LabelAtlas;
  readonly palette: Palette;
  /** How far the loading shimmer is through its sweep, 0 to 1; below 0 for none, as under reduced motion. */
  readonly shimmer: number;
  /** The record in the clips' names not to show, the selected clip's (`ClipLayout.nameIndex`); -1 for none. */
  readonly hiddenName: number;
}

type ClipUniform =
  | 'u_view'
  | 'u_area'
  | 'u_camera'
  | 'u_trackHeight'
  | 'u_secPerTick'
  | 'u_dpr'
  | 'u_peaks'
  | 'u_geom'
  | 'u_wave'
  | 'u_dash'
  | 'u_surface'
  | 'u_lift'
  | 'u_shade'
  | 'u_curve'
  | 'u_stripe'
  | 'u_missing'
  | 'u_alphas'
  | 'u_shimmer';

export class TimelineRenderer {
  private readonly rects: WebGLProgram;
  private readonly clips: WebGLProgram;
  private readonly labels: WebGLProgram;
  private readonly marks: WebGLProgram;
  private readonly rectUniforms: Uniforms<'u_view'>;
  private readonly markUniforms: Uniforms<'u_view' | 'u_dpr'>;
  private readonly clipUniforms: Uniforms<ClipUniform>;
  /** The palette whose style the clip program has, so it is set only when it changes. */
  private clipStyle: Palette | undefined;
  private readonly labelUniforms: Uniforms<
    'u_view' | 'u_area' | 'u_camera' | 'u_trackHeight' | 'u_world' | 'u_dpr' | 'u_atlasSize' | 'u_atlas' | 'u_hidden'
  >;
  private readonly corners: WebGLBuffer;
  private readonly underBatch: Batch;
  private readonly overBatch: Batch;
  private readonly overMarkBatch: Batch;
  private readonly chromeBatch: Batch;
  private readonly chromeMarkBatch: Batch;
  private readonly clipRing: Ring;
  private readonly nameRing: Ring;
  private readonly labelBatch: Batch;
  private readonly selectedNameBatch: Batch;
  /** What each per-frame list last uploaded: most frames, most of them have not changed. */
  private readonly lastUploads = new Map<Batch, LastUpload>();

  private readonly peakTexture: WebGLTexture;
  private readonly peakLayout: PeakAtlasLayout;
  private peakMirror: Uint8Array;
  private peakRows: number;
  private dirtyRows: [number, number] | undefined;
  /** A pyramid did not fit; clear and place again what is on screen. */
  peaksFull = false;

  private readonly labelTexture: WebGLTexture;
  private labelGeneration = -1;
  /** The label texture's size, once allocated. */
  private labelSize = 0;
  /** Above this many ticks a pixel no clip is wide enough to show a name, a tag or a glyph. */
  private namesUpTo = Infinity;

  // WebGL keeps its state, and each program its uniforms, until they are changed, and a call
  // costs WKWebView about as much as a small draw (ADR-0021, #171). So the renderer remembers
  // what it set and sets only what changes: most frames, little does. A new context starts
  // with a new renderer, so none of this outlives the context it describes.
  private program: WebGLProgram | null = null;
  private vertexArray: WebGLVertexArrayObject | null = null;
  private activeUnit = 0;
  private scissorOn = false;
  private readonly viewportBox = [0, 0];
  private readonly scissorBox = [-1, -1, -1, -1];
  private readonly clearRgb = [-1, -1, -1];
  private readonly uniformValues = new Map<WebGLUniformLocation, Float64Array>();
  /**
   * The GPU drawing, as the web view names it. WebView2 gives the real name, and shows a
   * fallback to software; WebKit masks it as "Apple GPU" (webview-ui finding 4).
   */
  readonly gpu: string;
  /**
   * Whether `flat` outputs are taken from the first vertex of each triangle
   * (`WEBGL_provoking_vertex`), which spares every clip, name and mark draw a wait for the
   * GPU in ANGLE on Metal; false where the web view lacks the extension.
   */
  readonly firstVertex: boolean;

  /**
   * Builds every program and buffer. Throws, with the reason, if WebGL2 refuses one.
   * `counters` is added to as WebGL is called; the timeline keeps it across lost contexts,
   * and `stamps`, which each draw writes its times into.
   */
  constructor(
    private readonly gl: WebGL2RenderingContext,
    readonly counters: DrawCounters = emptyCounters(),
    /** Where the frame's time went (`Stamp`); the timeline owns it and reads it after a draw. */
    private readonly stamps: Float64Array = new Float64Array(STAMPS),
  ) {
    const info = this.extension('WEBGL_debug_renderer_info');
    this.gpu = String(gl.getParameter(info === null ? gl.RENDERER : info.UNMASKED_RENDERER_WEBGL));
    // Flat outputs from the first vertex of a triangle, not the last, which is WebGL's
    // default. ANGLE on Metal, which WebKit draws WebGL with on the Mac, cannot take them
    // from the last vertex natively: for a program with `flat` outputs it builds an index
    // buffer on the GPU and reads it back (`ContextMtl::drawArraysProvokingVertexImpl` in
    // `ContextMtl.mm`, `ProvokingVertexHelper.mm`), and the read (`mapReadOnly`,
    // `mtl_resources.mm`) commits what is recorded so far and waits for the GPU to finish
    // it, on every such draw. Read in WebKit 615's ANGLE (tag
    // releases/Apple/Safari-16.6-macOS-13.7). The clip, label and mark programs have flat
    // outputs; each is worked out from the instance's attributes, uniforms and
    // gl_InstanceID, never from the corner, so it is the same on every vertex of an instance
    // and nothing drawn changes (`shaders.ts`). Where the extension is missing, as in WebKit
    // 613.2 to 614 (Safari 15.5 to 16.3), those draws still wait; WebKit 612 and 613.1
    // (Safari 15.0 to 15.4) rewrite only indexed draws, so the timeline's never waited there.
    // WebView2 has the extension too: ANGLE's D3D11 back end draws flat outputs under the
    // last-vertex convention through a geometry shader it makes
    // (`ProgramExecutableD3D::usesGeometryShader`), and the first-vertex convention drops it,
    // so the Windows draw changes as well, with the same pixels (ADR-0021). A new context
    // makes a new renderer, so this is set again after a lost context comes back.
    const provoking = this.extension('WEBGL_provoking_vertex');
    if (provoking !== null) provoking.provokingVertexWEBGL(provoking.FIRST_VERTEX_CONVENTION_WEBGL);
    this.firstVertex = provoking !== null;
    const build = (source: ShaderProgramSource): WebGLProgram => {
      const result = buildProgram(gl, source);
      if (!result.ok) throw new Error(result.error);
      return result.program;
    };
    this.rects = build(rectProgram);
    this.clips = build(clipProgram);
    this.labels = build(labelProgram);
    this.marks = build(markProgram);
    this.rectUniforms = uniforms(gl, this.rects, ['u_view']);
    this.markUniforms = uniforms(gl, this.marks, ['u_view', 'u_dpr']);
    this.clipUniforms = uniforms(gl, this.clips, [
      'u_view',
      'u_area',
      'u_camera',
      'u_trackHeight',
      'u_secPerTick',
      'u_dpr',
      'u_peaks',
      'u_geom',
      'u_wave',
      'u_dash',
      'u_surface',
      'u_lift',
      'u_shade',
      'u_curve',
      'u_stripe',
      'u_missing',
      'u_alphas',
      'u_shimmer',
    ]);
    this.labelUniforms = uniforms(gl, this.labels, [
      'u_view',
      'u_area',
      'u_camera',
      'u_trackHeight',
      'u_world',
      'u_dpr',
      'u_atlasSize',
      'u_atlas',
      'u_hidden',
    ]);

    this.corners = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.corners);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 1]), gl.STATIC_DRAW);

    this.underBatch = this.batch(RECT_FLOATS);
    this.overBatch = this.batch(RECT_FLOATS);
    this.overMarkBatch = this.batch(MARK_FLOATS);
    this.chromeBatch = this.batch(RECT_FLOATS);
    this.chromeMarkBatch = this.batch(MARK_FLOATS);
    this.clipRing = this.ring(CLIP_FLOATS);
    this.nameRing = this.ring(LABEL_FLOATS);
    this.labelBatch = this.batch(LABEL_FLOATS);
    this.selectedNameBatch = this.batch(LABEL_FLOATS);

    const maxRows = Math.min(4095, Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)) || 4096);
    this.peakLayout = new PeakAtlasLayout(PEAK_ATLAS_WIDTH, maxRows);
    this.peakRows = 64;
    this.peakMirror = new Uint8Array(PEAK_ATLAS_WIDTH * this.peakRows * 2);
    // State that never changes, set once: blending, and rows of texels packed with no
    // padding (peaks are two bytes a texel; labels are RGBA, whose rows are padded to no more).
    gl.disable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    // Each texture stays bound to its own unit, peaks to 0 and labels to 1, and each sampler
    // reads its unit: nothing is bound again while drawing.
    gl.activeTexture(gl.TEXTURE0);
    this.peakTexture = this.texture();
    this.allocatePeaks();
    gl.activeTexture(gl.TEXTURE1);
    this.activeUnit = 1;
    this.labelTexture = this.texture();
    this.useProgram(this.clips);
    this.uniform1i(this.clipUniforms.u_peaks, 0);
    this.useProgram(this.labels);
    this.uniform1i(this.labelUniforms.u_atlas, 1);
  }

  /** Where a sample's peaks are in the waveform texture, adding them if new; undefined if it is full. */
  placePeaks(fileHash: string, pyramid: PeakPyramid): number | undefined {
    // Asked for every clip at every layout; nearly always placed already.
    const known = this.peakLayout.find(fileHash);
    if (known !== undefined) return known;
    const texels = pyramid.data.length / 2;
    const placed = this.peakLayout.place(fileHash, texels);
    if (placed === undefined) {
      this.peaksFull = true;
      return undefined;
    }
    if (placed.isNew) {
      const rowsNeeded = this.peakLayout.rows;
      if (rowsNeeded > this.peakRows) {
        let rows = this.peakRows;
        while (rows < rowsNeeded) rows *= 2;
        this.peakRows = Math.min(rows, this.peakLayout.maxRows);
        const bigger = new Uint8Array(PEAK_ATLAS_WIDTH * this.peakRows * 2);
        bigger.set(this.peakMirror);
        this.peakMirror = bigger;
        this.peakMirror.set(pyramid.data, placed.base * 2);
        this.allocatePeaks();
      } else {
        this.peakMirror.set(pyramid.data, placed.base * 2);
        const first = Math.floor(placed.base / PEAK_ATLAS_WIDTH);
        const last = Math.floor((placed.base + texels - 1) / PEAK_ATLAS_WIDTH);
        this.dirtyRows =
          this.dirtyRows === undefined
            ? [first, last]
            : [Math.min(first, this.dirtyRows[0]), Math.max(last, this.dirtyRows[1])];
      }
    }
    return placed.base;
  }

  /** Forgets every placed pyramid; the next layout places what it needs again. */
  clearPeaks(): void {
    this.peakLayout.clear();
    this.peakMirror.fill(0);
    this.dirtyRows = [0, this.peakRows - 1];
    this.peaksFull = false;
  }

  /**
   * Uploads the clips and their names: when the session or peaks changed, not every frame.
   * A list the same as the one drawn now is not uploaded again, unless `force`d: the
   * benchmark's `relayout` phase measures the upload every frame.
   */
  setClips(clips: FloatList, names: FloatList, force = false, namesUpTo = Infinity): void {
    this.uploadRing(this.clipRing, clips, force);
    this.uploadRing(this.nameRing, names, force);
    this.namesUpTo = namesUpTo;
  }

  draw(input: DrawInput): void {
    const { gl } = this;
    const { size, camera, frame } = input;
    const area = arrangementArea(size, input.palette);
    const canvas = gl.canvas;
    const width = canvas.width;
    const height = canvas.height;

    const stamps = this.stamps;
    this.flushPeaks();
    this.flushLabels(input.atlas);
    stamps[Stamp.labels] = performance.now();
    this.upload(this.underBatch, frame.under, gl.DYNAMIC_DRAW);
    this.upload(this.overBatch, frame.over, gl.DYNAMIC_DRAW);
    this.upload(this.overMarkBatch, frame.overMarks, gl.DYNAMIC_DRAW);
    this.upload(this.chromeBatch, frame.chrome, gl.DYNAMIC_DRAW);
    this.upload(this.chromeMarkBatch, frame.chromeMarks, gl.DYNAMIC_DRAW);
    this.upload(this.labelBatch, frame.labels, gl.DYNAMIC_DRAW);
    this.upload(this.selectedNameBatch, frame.selectedName, gl.DYNAMIC_DRAW);
    stamps[Stamp.lists] = performance.now();

    this.viewport(width, height);
    const [r, g, b] = input.palette.colours.background;
    this.clearColour(r, g, b);
    this.scissorTest(false);
    this.counters.calls += 1;
    gl.clear(gl.COLOR_BUFFER_BIT);
    stamps[Stamp.cleared] = performance.now();

    // Inside the arrangement: lanes and grid, clips, their names, the playhead.
    this.scissorTest(true);
    const sx = Math.round(area.x * size.dpr);
    const sy = Math.round(area.y * size.dpr);
    this.scissor(sx, 0, Math.max(0, width - sx), Math.max(0, height - sy));

    this.drawRects(this.underBatch, size);

    const originHigh = Math.fround(camera.originTick);
    const cameraVector: [number, number, number, number] = [
      originHigh,
      camera.originTick - originHigh,
      camera.ticksPerPx,
      camera.scrollY,
    ];
    const clipBatch = this.drawn(this.clipRing);
    const nameBatch = this.drawn(this.nameRing);
    if (clipBatch.count > 0) {
      const u = this.clipUniforms;
      this.useProgram(this.clips);
      this.uniform2f(u.u_view, size.width, size.height);
      this.uniform4f(u.u_area, area.x, area.y, area.width, area.height);
      this.uniform4f(u.u_camera, ...cameraVector);
      this.uniform1f(u.u_trackHeight, camera.trackHeight);
      this.uniform1f(u.u_secPerTick, input.secPerTick);
      this.uniform1f(u.u_dpr, size.dpr);
      const clip = input.palette.clip;
      this.uniform4f(u.u_geom, clip.inset, clip.line, clip.radius, frame.showClipNames ? clip.strip : 0);
      this.uniform4f(u.u_shimmer, input.shimmer, input.palette.theme.alpha.shimmer, 0, 0);
      this.setClipStyle(input.palette);
      this.drawInstances(clipBatch);
    }
    stamps[Stamp.clips] = performance.now();

    // Zoomed out past every clip's names, the draw is skipped: the label program would
    // collapse every one of them (`labelProgram`'s a_anchor.w), so nothing is lost. A
    // percent to spare, for the GPU's rounding.
    if (frame.showClipNames && nameBatch.count > 0 && camera.ticksPerPx <= this.namesUpTo * 1.01) {
      this.drawLabels(nameBatch, input, cameraVector, true);
    }
    // The selected clip's name, placed on screen clear of its handles (`layoutFrame`).
    if (this.selectedNameBatch.count > 0) this.drawLabels(this.selectedNameBatch, input, cameraVector, false);
    this.drawMarks(this.overMarkBatch, size);
    this.drawRects(this.overBatch, size);

    // Outside it: the ruler, the headers and the text on them.
    this.scissorTest(false);
    this.drawRects(this.chromeBatch, size);
    this.drawMarks(this.chromeMarkBatch, size);
    this.drawLabels(this.labelBatch, input, cameraVector, false);
    stamps[Stamp.end] = performance.now();
  }

  /**
   * The mean time of one `gl.getError()` in microseconds, `calls` of them timed as one
   * interval, since WebKit gives `performance.now()` in whole milliseconds. Each must wait
   * for an answer: tens of microseconds or more means WebGL runs in another process (the
   * GPU process), about 1 that it runs in the page's own. For the benchmark's report, before
   * its phases, never in a frame it judges. Not counted in `counters`, since it draws
   * nothing. It clears WebGL's error flags, which only the self-check's pixel test reads,
   * after drawing its own frame.
   */
  roundTripMicros(calls = 1000): number {
    const { gl } = this;
    // One first, untimed: it waits for whatever was queued before it, which is not a round trip.
    gl.getError();
    const started = performance.now();
    for (let i = 0; i < calls; i++) gl.getError();
    return ((performance.now() - started) * 1000) / Math.max(1, calls);
  }

  /** The colour drawn at a point, in CSS pixels from the top left, as 0 to 255. For the self-check. */
  readPixel(size: Size, x: number, y: number): [number, number, number, number] {
    const { gl } = this;
    const pixel = new Uint8Array(4);
    gl.readPixels(
      Math.floor(x * size.dpr),
      gl.canvas.height - 1 - Math.floor(y * size.dpr),
      1,
      1,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      pixel,
    );
    return [pixel[0] ?? 0, pixel[1] ?? 0, pixel[2] ?? 0, pixel[3] ?? 0];
  }

  dispose(): void {
    const { gl } = this;
    for (const batch of [
      this.underBatch,
      this.overBatch,
      this.overMarkBatch,
      this.chromeBatch,
      this.chromeMarkBatch,
      ...this.clipRing.slots,
      ...this.nameRing.slots,
      this.labelBatch,
      this.selectedNameBatch,
    ]) {
      gl.deleteVertexArray(batch.vao);
      gl.deleteBuffer(batch.buffer);
    }
    gl.deleteBuffer(this.corners);
    gl.deleteTexture(this.peakTexture);
    gl.deleteTexture(this.labelTexture);
    for (const program of [this.rects, this.clips, this.labels, this.marks]) gl.deleteProgram(program);
  }

  // -------------------------------------------------------------------------- helpers

  /** An extension by name, or null where the web view lacks it. Asked for once, when the renderer is made, so not counted. */
  private extension<K extends keyof Extensions>(name: K): Extensions[K] | null {
    return this.gl.getExtension(name) as Extensions[K] | null;
  }

  private drawRects(batch: Batch, size: Size): void {
    if (batch.count === 0) return;
    this.useProgram(this.rects);
    this.uniform2f(this.rectUniforms.u_view, size.width, size.height);
    this.drawInstances(batch);
  }

  private drawMarks(batch: Batch, size: Size): void {
    if (batch.count === 0) return;
    this.useProgram(this.marks);
    this.uniform2f(this.markUniforms.u_view, size.width, size.height);
    this.uniform1f(this.markUniforms.u_dpr, size.dpr);
    this.drawInstances(batch);
  }

  /** The clip program's look, from the palette; the program is in use. */
  private setClipStyle(palette: Palette): void {
    if (this.clipStyle === palette) return;
    this.clipStyle = palette;
    const u = this.clipUniforms;
    const { colour, alpha, size } = palette.theme;
    const rgb = (hex: string, a: number): [number, number, number, number] => {
      const [r, g, b] = hexToRgba(hex);
      return [r, g, b, a];
    };
    this.uniform4f(u.u_wave, size.wavePad, palette.clip.stripGap, palette.clip.stripW, size.lineBold);
    this.uniform4f(u.u_dash, size.stripe, size.dash, size.dashGap, size.shimmer);
    this.uniform4f(u.u_surface, ...rgb(colour.surface1, alpha.clipBody));
    this.uniform4f(u.u_lift, ...rgb(colour.waveLift, alpha.waveLift));
    this.uniform4f(u.u_shade, ...rgb(colour.shade, alpha.fadeShade));
    this.uniform4f(u.u_curve, ...rgb(colour.text, alpha.fadeCurve));
    this.uniform4f(u.u_stripe, ...rgb(colour.text3, alpha.stripe));
    this.uniform4f(u.u_missing, ...rgb(colour.missing, alpha.clipPending));
    this.uniform4f(u.u_alphas, alpha.clipStrip, alpha.clipEdge, alpha.waveEdge, alpha.progressDots);
  }

  private drawLabels(
    batch: Batch,
    input: DrawInput,
    camera: readonly [number, number, number, number],
    world: boolean,
  ): void {
    if (batch.count === 0) return;
    const { size } = input;
    const area = arrangementArea(size, input.palette);
    const u = this.labelUniforms;
    this.useProgram(this.labels);
    this.uniform2f(u.u_view, size.width, size.height);
    this.uniform4f(u.u_area, area.x, area.y, area.width, area.height);
    this.uniform4f(u.u_camera, camera[0], camera[1], camera[2], camera[3]);
    this.uniform1f(u.u_trackHeight, input.camera.trackHeight);
    this.uniform1f(u.u_world, world ? 1 : 0);
    this.uniform1f(u.u_dpr, size.dpr);
    this.uniform2f(u.u_atlasSize, input.atlas.size, input.atlas.size);
    if (world) this.uniform1i(u.u_hidden, input.hiddenName);
    this.drawInstances(batch);
  }

  // -------------------------------------------------------------------------- WebGL, counted

  private useProgram(program: WebGLProgram): void {
    if (this.program === program) return;
    this.program = program;
    this.counters.calls += 1;
    this.gl.useProgram(program);
  }

  private drawInstances(batch: Batch): void {
    const { gl } = this;
    if (this.vertexArray !== batch.vao) {
      this.vertexArray = batch.vao;
      this.counters.calls += 1;
      gl.bindVertexArray(batch.vao);
    }
    this.counters.calls += 1;
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, batch.count);
  }

  /** Whether a uniform's value differs from what was last set, remembering the new one. */
  private uniformChanged(location: WebGLUniformLocation | null, x: number, y: number, z: number, w: number): boolean {
    // A uniform the program does not use has no location, and setting one does nothing.
    if (location === null) return false;
    let values = this.uniformValues.get(location);
    if (values === undefined) {
      values = new Float64Array([NaN, NaN, NaN, NaN]);
      this.uniformValues.set(location, values);
    }
    if (values[0] === x && values[1] === y && values[2] === z && values[3] === w) return false;
    values[0] = x;
    values[1] = y;
    values[2] = z;
    values[3] = w;
    this.counters.calls += 1;
    return true;
  }

  private uniform1f(location: WebGLUniformLocation | null, x: number): void {
    if (this.uniformChanged(location, x, 0, 0, 0)) this.gl.uniform1f(location, x);
  }

  private uniform1i(location: WebGLUniformLocation | null, x: number): void {
    if (this.uniformChanged(location, x, 0, 0, 0)) this.gl.uniform1i(location, x);
  }

  private uniform2f(location: WebGLUniformLocation | null, x: number, y: number): void {
    if (this.uniformChanged(location, x, y, 0, 0)) this.gl.uniform2f(location, x, y);
  }

  private uniform4f(location: WebGLUniformLocation | null, x: number, y: number, z: number, w: number): void {
    if (this.uniformChanged(location, x, y, z, w)) this.gl.uniform4f(location, x, y, z, w);
  }

  private viewport(width: number, height: number): void {
    const box = this.viewportBox;
    if (box[0] === width && box[1] === height) return;
    box[0] = width;
    box[1] = height;
    this.counters.calls += 1;
    this.gl.viewport(0, 0, width, height);
  }

  private scissor(x: number, y: number, width: number, height: number): void {
    const box = this.scissorBox;
    if (box[0] === x && box[1] === y && box[2] === width && box[3] === height) return;
    box[0] = x;
    box[1] = y;
    box[2] = width;
    box[3] = height;
    this.counters.calls += 1;
    this.gl.scissor(x, y, width, height);
  }

  private scissorTest(on: boolean): void {
    if (this.scissorOn === on) return;
    this.scissorOn = on;
    this.counters.calls += 1;
    if (on) this.gl.enable(this.gl.SCISSOR_TEST);
    else this.gl.disable(this.gl.SCISSOR_TEST);
  }

  private clearColour(r: number, g: number, b: number): void {
    const rgb = this.clearRgb;
    if (rgb[0] === r && rgb[1] === g && rgb[2] === b) return;
    rgb[0] = r;
    rgb[1] = g;
    rgb[2] = b;
    this.counters.calls += 1;
    this.gl.clearColor(r, g, b, 1);
  }

  /** Makes texture unit 0 (peaks) or 1 (labels) the one uploads go to. */
  private textureUnit(unit: 0 | 1): void {
    if (this.activeUnit === unit) return;
    this.activeUnit = unit;
    this.counters.calls += 1;
    this.gl.activeTexture(unit === 0 ? this.gl.TEXTURE0 : this.gl.TEXTURE1);
  }

  private batch(floatsPer: number): Batch {
    const { gl } = this;
    const vao = gl.createVertexArray();
    const buffer = gl.createBuffer();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.corners);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    const stride = floatsPer * 4;
    for (let i = 0; i < floatsPer / 4; i++) {
      gl.enableVertexAttribArray(i + 1);
      gl.vertexAttribPointer(i + 1, 4, gl.FLOAT, false, stride, i * 16);
      gl.vertexAttribDivisor(i + 1, 1);
    }
    gl.bindVertexArray(null);
    this.vertexArray = null;
    return { vao, buffer, bytes: 0, count: 0 };
  }

  private ring(floatsPer: number): Ring {
    const slots = Array.from({ length: RING_SLOTS }, () => this.batch(floatsPer));
    return { slots, current: 0, last: { floats: new Float32Array(0), length: 0 } };
  }

  private drawn(ring: Ring): Batch {
    return ring.slots[ring.current] ?? (ring.slots[0] as Batch);
  }

  /** Uploads `list` to the next buffer of `ring` and draws from that one, unless it is what is drawn now. */
  private uploadRing(ring: Ring, list: FloatList, force: boolean): void {
    if (!force && sameFloats(ring.last, list)) return;
    remember(ring.last, list);
    ring.current = (ring.current + 1) % ring.slots.length;
    this.write(this.drawn(ring), list, this.gl.STATIC_DRAW);
  }

  /** Uploads a list that changes from frame to frame, unless it has not since the last. */
  private upload(batch: Batch, list: FloatList, usage: number): void {
    let last = this.lastUploads.get(batch);
    if (last === undefined) {
      last = { floats: new Float32Array(0), length: -1 };
      this.lastUploads.set(batch, last);
    }
    if (sameFloats(last, list)) return;
    remember(last, list);
    this.write(batch, list, usage);
  }

  private write(batch: Batch, list: FloatList, usage: number): void {
    const { gl } = this;
    const data = list.used;
    batch.count = list.count;
    if (data.length === 0) return;
    this.counters.calls += 2;
    gl.bindBuffer(gl.ARRAY_BUFFER, batch.buffer);
    if (data.byteLength > batch.bytes) {
      batch.bytes = Math.max(data.byteLength, batch.bytes * 2, 4096);
      this.counters.calls += 1;
      gl.bufferData(gl.ARRAY_BUFFER, batch.bytes, usage);
    }
    this.counters.uploadBytes += data.byteLength;
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, data);
  }

  private texture(): WebGLTexture {
    const { gl } = this;
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return texture;
  }

  private allocatePeaks(): void {
    const { gl } = this;
    this.textureUnit(0);
    this.counters.calls += 1;
    this.counters.uploadBytes += this.peakMirror.byteLength;
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RG8,
      PEAK_ATLAS_WIDTH,
      this.peakRows,
      0,
      gl.RG,
      gl.UNSIGNED_BYTE,
      this.peakMirror,
    );
    this.dirtyRows = undefined;
  }

  private flushPeaks(): void {
    if (this.dirtyRows === undefined) return;
    const { gl } = this;
    const [first, last] = this.dirtyRows;
    this.textureUnit(0);
    this.counters.calls += 1;
    this.counters.uploadBytes += (last - first + 1) * PEAK_ATLAS_WIDTH * 2;
    gl.texSubImage2D(
      gl.TEXTURE_2D,
      0,
      0,
      first,
      PEAK_ATLAS_WIDTH,
      last - first + 1,
      gl.RG,
      gl.UNSIGNED_BYTE,
      this.peakMirror,
      first * PEAK_ATLAS_WIDTH * 2,
    );
    this.dirtyRows = undefined;
  }

  private flushLabels(atlas: LabelAtlas): void {
    const { gl } = this;
    if (atlas.generation === this.labelGeneration && !atlas.hasDirty) return;
    this.textureUnit(1);
    if (this.labelSize !== atlas.size) {
      // Made once, empty. A clear then uploads only the rows in use, typically well under
      // 1 MiB, where uploading the whole canvas sent all 16 MiB every time it was cleared.
      this.labelSize = atlas.size;
      this.counters.calls += 1;
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, atlas.size, atlas.size, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    }
    if (atlas.generation !== this.labelGeneration) {
      this.labelGeneration = atlas.generation;
      const rows = atlas.takeAll();
      if (rows !== undefined) {
        this.counters.readbacks += 1;
        this.counters.calls += 1;
        this.counters.uploadBytes += rows.width * rows.height * 4;
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, rows);
      }
      return;
    }
    const regions = atlas.takeDirty();
    this.counters.readbacks += regions.length;
    for (const { rect, pixels } of regions) {
      this.counters.calls += 1;
      this.counters.uploadBytes += rect.width * rect.height * 4;
      gl.texSubImage2D(gl.TEXTURE_2D, 0, rect.x, rect.y, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    }
  }
}

/** Whether `list` holds what `last` does. Read from its array, not `used`, which is a new view each time. */
function sameFloats(last: LastUpload, list: FloatList): boolean {
  const length = list.count * list.floatsPer;
  if (last.length !== length) return false;
  const floats = last.floats;
  const data = list.data;
  for (let i = 0; i < length; i++) if (floats[i] !== data[i]) return false;
  return true;
}

function remember(last: LastUpload, list: FloatList): void {
  const length = list.count * list.floatsPer;
  if (last.floats.length < length) last.floats = new Float32Array(Math.max(length, last.floats.length * 2));
  last.floats.set(list.data.subarray(0, length));
  last.length = length;
}

function uniforms<N extends string>(
  gl: WebGL2RenderingContext,
  program: WebGLProgram,
  names: readonly N[],
): Uniforms<N> {
  const result = {} as Uniforms<N>;
  for (const name of names) result[name] = gl.getUniformLocation(program, name);
  return result;
}
