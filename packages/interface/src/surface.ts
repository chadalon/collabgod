// SPDX-License-Identifier: GPL-3.0-or-later
//
// The canvas the interface draws on, filling the window, with a WebGL2 context: the
// only API the interface draws with (webview-ui finding 3). It is resized and redrawn
// the moment its size changes, inside the ResizeObserver callback, not on the next
// animation frame, so a resize never shows a stale or stretched picture (webview-ui
// finding 11).
//
// What is drawn is the painter's business: the timeline (`timeline/timeline.ts`). If
// the context is lost, the painter is told, and given the new one when it comes back.

import type { Size } from './timeline/layout';

export interface Painter {
  /** Draws a frame at this size. Called on every animation frame and at once on a resize. */
  draw(size: Size): void;
  /** The context is gone; everything made with it is too. */
  contextLost(): void;
  /** A new context, to build everything again with. */
  contextRestored(gl: WebGL2RenderingContext): void;
}

export class Surface {
  /** Null if this web view has no WebGL2. */
  readonly gl: WebGL2RenderingContext | null;
  private readonly observer: ResizeObserver;
  private painter: Painter | undefined;
  private current: Size = { width: 0, height: 0, dpr: 1 };

  constructor(readonly canvas: HTMLCanvasElement) {
    this.gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: true,
      powerPreference: 'high-performance',
    });

    canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault(); // so the browser restores it
      this.painter?.contextLost();
    });
    canvas.addEventListener('webglcontextrestored', () => {
      if (this.gl !== null) this.painter?.contextRestored(this.gl);
      this.draw();
    });

    this.observer = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (entry === undefined) return;
      // Missing in WebKit before Safari 15.4, whatever TypeScript's DOM types say.
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      const box = entry.devicePixelContentBoxSize?.[0];
      this.resize(entry.contentRect.width, entry.contentRect.height, box?.inlineSize, box?.blockSize);
      this.draw();
    });
    try {
      this.observer.observe(canvas, { box: 'device-pixel-content-box' });
    } catch {
      this.observer.observe(canvas); // WebKit before 16.4 has no device-pixel-content-box
    }
    this.resize(canvas.clientWidth, canvas.clientHeight);
  }

  /** The canvas's size now, in CSS pixels, and the pixel ratio. */
  get size(): Size {
    return this.current;
  }

  setPainter(painter: Painter): void {
    this.painter = painter;
    this.draw();
  }

  draw(): void {
    if (this.current.width > 0 && this.current.height > 0) this.painter?.draw(this.current);
  }

  private resize(cssWidth: number, cssHeight: number, deviceWidth?: number, deviceHeight?: number): void {
    const dpr = window.devicePixelRatio || 1;
    const w = deviceWidth ?? Math.round(cssWidth * dpr);
    const h = deviceHeight ?? Math.round(cssHeight * dpr);
    if (this.canvas.width !== w) this.canvas.width = w;
    if (this.canvas.height !== h) this.canvas.height = h;
    // The ratio the canvas really has, so a pixel drawn is a pixel shown.
    this.current = { width: cssWidth, height: cssHeight, dpr: cssWidth > 0 ? w / cssWidth : dpr };
  }
}
