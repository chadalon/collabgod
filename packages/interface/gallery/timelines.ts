// SPDX-License-Identifier: GPL-3.0-or-later
//
// Real timelines in the gallery: the product's `Timeline`, on the product's `Surface`,
// drawing the gallery's session with the product's `ClipEditor` for selection and editing.
// Each is a WebGL2 context of its own; a browser keeps about sixteen, so the gallery uses
// four. They can be panned, zoomed and edited as in the app; edits change the gallery's
// session only, which every timeline here draws.

import type { Theme } from '@collabgod/design';
import type { ClipId, SessionView } from '@collabgod/session';
import { ClipEditor } from '../src/clipEditor';
import { Surface } from '../src/surface';
import type { Camera } from '../src/timeline/camera';
import { createPalette } from '../src/timeline/palette';
import { Timeline } from '../src/timeline/timeline';
import { h } from './dom';
import { galleryBar, galleryLoop, galleryPlayhead, type GallerySession } from './session';

/** How one timeline in the gallery is set up. */
export interface TimelineSpec {
  readonly title: string;
  readonly note: string;
  /** CSS pixels: the canvas's height. Its width is the column's. */
  readonly height: number;
  readonly trackHeight: number;
  /** The bar at the left edge, from 1, and how many bars fit across. */
  readonly fromBar: number;
  readonly bars: number;
  /** Rows scrolled past at the top. */
  readonly scrollRows?: number;
  readonly select?: ClipId;
  readonly loopOn: boolean;
  /** Files dragged over this point below the last lane, in bars and rows from the arrangement's corner. */
  readonly dropAt?: { readonly bar: number; readonly row: number };
  readonly status: string;
}

/** A timeline on the page, and how to give it another theme. */
export interface GalleryTimeline {
  readonly timeline: Timeline;
  setTheme(theme: Theme): void;
}

let ids = 0;

/** A timeline's figure and canvas, to put on the page before `galleryTimeline` measures it. */
export function timelineFigure(spec: TimelineSpec): {
  readonly figure: HTMLElement;
  readonly canvas: HTMLCanvasElement;
} {
  const canvas = h('canvas', { class: 'g-canvas', style: `height: ${spec.height}px` });
  const figure = h(
    'figure',
    { class: 'g-timeline' },
    h('figcaption', {}, h('strong', {}, spec.title), ' ', spec.note),
    canvas,
  );
  return { figure, canvas };
}

/**
 * Draws `spec` with the real timeline on `canvas`, which must be on the page at its final
 * size: the camera is fitted to it. Undefined in a browser without WebGL2.
 */
export function galleryTimeline(
  canvas: HTMLCanvasElement,
  spec: TimelineSpec,
  data: GallerySession,
  others: () => readonly GalleryTimeline[],
  notice: (text: string) => void,
): GalleryTimeline | undefined {
  const surface = new Surface(canvas);
  const gl = surface.gl;
  if (gl === null) {
    canvas.replaceWith(h('p', { class: 'g-warn' }, 'This browser has no WebGL2, so the timeline cannot be drawn.'));
    return undefined;
  }

  const { session } = data;
  let loop = { ...galleryLoop, on: spec.loopOn };
  const timeline: Timeline = new Timeline(gl, {
    peaks: data.peaks,
    report: (level, text) => (level === 'info' ? console.info(text) : console.warn(text)),
    onSeek: (tick) => timeline.setPlayhead(tick),
    onLoop: (range) => (loop = { ...range, on: true }),
    onLoopToggle: () => (loop = { ...loop, on: !loop.on }),
  });
  timeline.setSession(session);
  timeline.setPlayhead(galleryPlayhead);
  timeline.setLoop(loop);
  timeline.setStatus(spec.status);

  const editor: ClipEditor = new ClipEditor({
    get view(): SessionView {
      return session;
    },
    camera: () => timeline.currentCamera,
    snap: (tick, free) => timeline.snapTick(tick, timeline.snap && !free),
    playhead: () => timeline.playhead,
    fileSeconds: data.seconds,
    readFileSeconds: () => Promise.resolve(),
    newClipId: () => `gallery-clip-${++ids}`,
    newTrackId: () => `gallery-track-${++ids}`,
    submit: (change) => {
      const result = session.apply({ id: `gallery-edit:${++ids}`, author: 'gallery', change });
      for (const other of others()) other.timeline.sessionChanged();
      editor.projectChanged();
      return Promise.resolve(result.applied);
    },
    showPreview: (view) => {
      const shown = view ?? session;
      if (timeline.session === shown) timeline.sessionChanged();
      else timeline.setSession(shown);
    },
    notice,
    redraw: () => undefined,
  });
  timeline.setInput(editor);
  timeline.attach(canvas);
  surface.setPainter(timeline);

  // The camera needs the canvas's size, which the first draw (in setPainter) gave the timeline.
  const area = Math.max(1, surface.size.width - timeline.currentPalette.metrics.headerWidth);
  const camera: Camera = {
    originTick: (spec.fromBar - 1) * galleryBar,
    ticksPerPx: (spec.bars * galleryBar) / area,
    scrollY: (spec.scrollRows ?? 0) * spec.trackHeight,
    trackHeight: spec.trackHeight,
  };
  timeline.setCamera(camera);
  if (spec.select !== undefined) editor.select(spec.select);
  if (spec.dropAt !== undefined) {
    const at = timeline.currentCamera;
    editor.setDropHint({
      x: ((spec.dropAt.bar - 1) * galleryBar - at.originTick) / at.ticksPerPx,
      y: spec.dropAt.row * at.trackHeight - at.scrollY + at.trackHeight / 2,
    });
  }

  const frame = (): void => {
    timeline.setLoop(loop);
    surface.draw();
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);

  return {
    timeline,
    setTheme: (theme) => timeline.setPalette(createPalette(theme)),
  };
}
