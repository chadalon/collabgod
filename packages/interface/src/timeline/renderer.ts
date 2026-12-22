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

type Uniforms<N extends string> = Record<N, WebGLUniformLocation | null>;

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
    'u_view' | 'u_area' | 'u_camera' | 'u_trackHeight' | 'u_world' | 'u_dpr' | 'u_atlasSize' | 'u_atlas'
  >;
  private readonly corners: WebGLBuffer;
  private readonly underBatch: Batch;
  private readonly overBatch: Batch;
  private readonly overMarkBatch: Batch;
  private readonly chromeBatch: Batch;
  private readonly chromeMarkBatch: Batch;
  private readonly clipBatch: Batch;
  private readonly nameBatch: Batch;
  private readonly labelBatch: Batch;
  private readonly selectedNameBatch: Batch;

  private readonly peakTexture: WebGLTexture;
  private readonly peakLayout: PeakAtlasLayout;
  private peakMirror: Uint8Array;
  private peakRows: number;
  private dirtyRows: [number, number] | undefined;
  /** A pyramid did not fit; clear and place again what is on screen. */
  peaksFull = false;

  private readonly labelTexture: WebGLTexture;
  private labelGeneration = -1;
  /**
   * The GPU drawing, as the web view names it. WebView2 gives the real name, and shows a
   * fallback to software; WebKit masks it as "Apple GPU" (webview-ui finding 4).
   */
  readonly gpu: string;

  /** Builds every program and buffer. Throws, with the reason, if WebGL2 refuses one. */
  constructor(private readonly gl: WebGL2RenderingContext) {
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    this.gpu = String(gl.getParameter(info === null ? gl.RENDERER : info.UNMASKED_RENDERER_WEBGL));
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
    ]);

    this.corners = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.corners);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 1]), gl.STATIC_DRAW);

    this.underBatch = this.batch(RECT_FLOATS);
    this.overBatch = this.batch(RECT_FLOATS);
    this.overMarkBatch = this.batch(MARK_FLOATS);
    this.chromeBatch = this.batch(RECT_FLOATS);
    this.chromeMarkBatch = this.batch(MARK_FLOATS);
    this.clipBatch = this.batch(CLIP_FLOATS);
    this.nameBatch = this.batch(LABEL_FLOATS);
    this.labelBatch = this.batch(LABEL_FLOATS);
    this.selectedNameBatch = this.batch(LABEL_FLOATS);

    const maxRows = Math.min(4095, Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)) || 4096);
    this.peakLayout = new PeakAtlasLayout(PEAK_ATLAS_WIDTH, maxRows);
    this.peakRows = 64;
    this.peakMirror = new Uint8Array(PEAK_ATLAS_WIDTH * this.peakRows * 2);
    this.peakTexture = this.texture();
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    this.allocatePeaks();

    this.labelTexture = this.texture();
  }

  /** Where a sample's peaks are in the waveform texture, adding them if new; undefined if it is full. */
  placePeaks(fileHash: string, pyramid: PeakPyramid): number | undefined {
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

  /** Uploads the clips and their names: when the session or peaks changed, not every frame. */
  setClips(clips: FloatList, names: FloatList): void {
    this.upload(this.clipBatch, clips, this.gl.STATIC_DRAW);
    this.upload(this.nameBatch, names, this.gl.STATIC_DRAW);
  }

  draw(input: DrawInput): void {
    const { gl } = this;
    const { size, camera, frame } = input;
    const area = arrangementArea(size, input.palette);
    const canvas = gl.canvas;
    const width = canvas.width;
    const height = canvas.height;

    this.flushPeaks();
    this.flushLabels(input.atlas);
    this.upload(this.underBatch, frame.under, gl.DYNAMIC_DRAW);
    this.upload(this.overBatch, frame.over, gl.DYNAMIC_DRAW);
    this.upload(this.overMarkBatch, frame.overMarks, gl.DYNAMIC_DRAW);
    this.upload(this.chromeBatch, frame.chrome, gl.DYNAMIC_DRAW);
    this.upload(this.chromeMarkBatch, frame.chromeMarks, gl.DYNAMIC_DRAW);
    this.upload(this.labelBatch, frame.labels, gl.DYNAMIC_DRAW);
    this.upload(this.selectedNameBatch, frame.selectedName, gl.DYNAMIC_DRAW);

    gl.viewport(0, 0, width, height);
    gl.disable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    const [r, g, b] = input.palette.colours.background;
    gl.clearColor(r, g, b, 1);
    gl.disable(gl.SCISSOR_TEST);
    gl.clear(gl.COLOR_BUFFER_BIT);

    // Inside the arrangement: lanes and grid, clips, their names, the playhead.
    gl.enable(gl.SCISSOR_TEST);
    const sx = Math.round(area.x * size.dpr);
    const sy = Math.round(area.y * size.dpr);
    gl.scissor(sx, 0, Math.max(0, width - sx), Math.max(0, height - sy));

    this.drawRects(this.underBatch, size);

    const originHigh = Math.fround(camera.originTick);
    const cameraVector: [number, number, number, number] = [
      originHigh,
      camera.originTick - originHigh,
      camera.ticksPerPx,
      camera.scrollY,
    ];
    if (this.clipBatch.count > 0) {
      const u = this.clipUniforms;
      gl.useProgram(this.clips);
      gl.uniform2f(u.u_view, size.width, size.height);
      gl.uniform4f(u.u_area, area.x, area.y, area.width, area.height);
      gl.uniform4f(u.u_camera, ...cameraVector);
      gl.uniform1f(u.u_trackHeight, camera.trackHeight);
      gl.uniform1f(u.u_secPerTick, input.secPerTick);
      gl.uniform1f(u.u_dpr, size.dpr);
      const clip = input.palette.clip;
      gl.uniform4f(u.u_geom, clip.inset, clip.line, clip.radius, frame.showClipNames ? clip.strip : 0);
      gl.uniform4f(u.u_shimmer, input.shimmer, input.palette.theme.alpha.shimmer, 0, 0);
      this.setClipStyle(input.palette);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.peakTexture);
      gl.uniform1i(u.u_peaks, 0);
      gl.bindVertexArray(this.clipBatch.vao);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, this.clipBatch.count);
    }

    if (frame.showClipNames && this.nameBatch.count > 0) {
      this.drawLabels(this.nameBatch, input, cameraVector, true);
    }
    // The selected clip's name, placed on screen clear of its handles (`layoutFrame`).
    if (this.selectedNameBatch.count > 0) this.drawLabels(this.selectedNameBatch, input, cameraVector, false);
    this.drawMarks(this.overMarkBatch, size);
    this.drawRects(this.overBatch, size);

    // Outside it: the ruler, the headers and the text on them.
    gl.disable(gl.SCISSOR_TEST);
    this.drawRects(this.chromeBatch, size);
    this.drawMarks(this.chromeMarkBatch, size);
    this.drawLabels(this.labelBatch, input, cameraVector, false);
    gl.bindVertexArray(null);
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
      this.clipBatch,
      this.nameBatch,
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

  private drawRects(batch: Batch, size: Size): void {
    if (batch.count === 0) return;
    const { gl } = this;
    gl.useProgram(this.rects);
    gl.uniform2f(this.rectUniforms.u_view, size.width, size.height);
    gl.bindVertexArray(batch.vao);
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, batch.count);
  }

  private drawMarks(batch: Batch, size: Size): void {
    if (batch.count === 0) return;
    const { gl } = this;
    gl.useProgram(this.marks);
    gl.uniform2f(this.markUniforms.u_view, size.width, size.height);
    gl.uniform1f(this.markUniforms.u_dpr, size.dpr);
    gl.bindVertexArray(batch.vao);
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, batch.count);
  }

  /** The clip program's look, from the palette; the program is in use. */
  private setClipStyle(palette: Palette): void {
    if (this.clipStyle === palette) return;
    this.clipStyle = palette;
    const { gl } = this;
    const u = this.clipUniforms;
    const { colour, alpha, size } = palette.theme;
    const rgb = (hex: string, a: number): [number, number, number, number] => {
      const [r, g, b] = hexToRgba(hex);
      return [r, g, b, a];
    };
    gl.uniform4f(u.u_wave, size.wavePad, palette.clip.stripGap, palette.clip.stripW, size.lineBold);
    gl.uniform4f(u.u_dash, size.stripe, size.dash, size.dashGap, size.shimmer);
    gl.uniform4f(u.u_surface, ...rgb(colour.surface1, alpha.clipBody));
    gl.uniform4f(u.u_lift, ...rgb(colour.waveLift, alpha.waveLift));
    gl.uniform4f(u.u_shade, ...rgb(colour.shade, alpha.fadeShade));
    gl.uniform4f(u.u_curve, ...rgb(colour.text, alpha.fadeCurve));
    gl.uniform4f(u.u_stripe, ...rgb(colour.text3, alpha.stripe));
    gl.uniform4f(u.u_missing, ...rgb(colour.missing, alpha.clipPending));
    gl.uniform4f(u.u_alphas, alpha.clipStrip, alpha.clipEdge, alpha.waveEdge, alpha.progressDots);
  }

  private drawLabels(
    batch: Batch,
    input: DrawInput,
    camera: readonly [number, number, number, number],
    world: boolean,
  ): void {
    if (batch.count === 0) return;
    const { gl } = this;
    const { size } = input;
    const area = arrangementArea(size, input.palette);
    const u = this.labelUniforms;
    gl.useProgram(this.labels);
    gl.uniform2f(u.u_view, size.width, size.height);
    gl.uniform4f(u.u_area, area.x, area.y, area.width, area.height);
    gl.uniform4f(u.u_camera, camera[0], camera[1], camera[2], camera[3]);
    gl.uniform1f(u.u_trackHeight, input.camera.trackHeight);
    gl.uniform1f(u.u_world, world ? 1 : 0);
    gl.uniform1f(u.u_dpr, size.dpr);
    gl.uniform2f(u.u_atlasSize, input.atlas.size, input.atlas.size);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.labelTexture);
    gl.uniform1i(u.u_atlas, 1);
    gl.bindVertexArray(batch.vao);
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, batch.count);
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
    return { vao, buffer, bytes: 0, count: 0 };
  }

  private upload(batch: Batch, list: FloatList, usage: number): void {
    const { gl } = this;
    const data = list.used;
    batch.count = list.count;
    if (data.length === 0) return;
    gl.bindBuffer(gl.ARRAY_BUFFER, batch.buffer);
    if (data.byteLength > batch.bytes) {
      batch.bytes = Math.max(data.byteLength, batch.bytes * 2, 4096);
      gl.bufferData(gl.ARRAY_BUFFER, batch.bytes, usage);
    }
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
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.peakTexture);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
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
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.peakTexture);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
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
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.labelTexture);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    if (atlas.generation !== this.labelGeneration) {
      atlas.takeDirty();
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, atlas.canvas);
      this.labelGeneration = atlas.generation;
      return;
    }
    for (const { rect, pixels } of atlas.takeDirty()) {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, rect.x, rect.y, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    }
  }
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
