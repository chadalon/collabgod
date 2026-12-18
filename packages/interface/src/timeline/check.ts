// SPDX-License-Identifier: GPL-3.0-or-later
//
// Does the timeline draw in this web view? Part of `CollabGod --bridge-check`, which CI
// runs in WKWebView and WebView2 (#20). Compiling the shaders is checked on its own; this
// draws a small session on a canvas of its own and reads pixels back: a lane, a clip's
// name strip, its waveform, and a clip whose sample is missing, which must be drawn as a
// placeholder and not left out (engine-projection finding 9). It checks what is drawn
// where, never how fast: the runners draw in software.

import { type SampleRef, Session, trackPositionAt } from '@collabgod/session';
import type { PeakSource } from './peakCache';
import { buildPeaks } from './peaks';
import { Timeline } from './timeline';

const width = 640;
const height = 160;

/** One line per failure; none if the timeline drew what it should. */
export async function checkTimelineDrawing(gl: WebGL2RenderingContext): Promise<string[]> {
  const failures: string[] = [];
  const here: SampleRef = { fileHash: 'a'.repeat(64), name: 'Here.wav' };
  const gone: SampleRef = { fileHash: 'b'.repeat(64), name: 'Gone.wav' };
  // A quiet sine, so the middle of the clip is waveform and the top of its body is not.
  const rate = 8000;
  const tone = Float32Array.from({ length: rate * 4 }, (_, i) => 0.3 * Math.sin((2 * Math.PI * 220 * i) / rate));
  const source: PeakSource = {
    load: (sample) => Promise.resolve(sample.fileHash === here.fileHash ? buildPeaks([tone], rate) : null),
  };

  const session = Session.empty('check');
  let n = 0;
  const apply = (change: Parameters<Session['apply']>[0]['change']): void => {
    const result = session.apply({ id: `check:${n++}`, author: 'check', change });
    if (!result.applied) failures.push(`timeline check: could not build its session (${result.reason})`);
  };
  apply({ type: 'track.add', track: { id: 't', name: 'Check', position: trackPositionAt(session, 0) } });
  const clip = {
    trackId: 't',
    length: 3840,
    offset: 0,
    gain: 0,
    fadeIn: 0,
    fadeOut: 0,
    fadeInCurve: 0,
    fadeOutCurve: 0,
  };
  apply({ type: 'clip.add', clip: { ...clip, id: 'here', start: 0, sample: here } });
  apply({ type: 'clip.add', clip: { ...clip, id: 'gone', start: 4800, sample: gone } });

  // A canvas of exactly this size, so a CSS pixel here is a pixel read back.
  gl.canvas.width = width;
  gl.canvas.height = height;
  const errors: string[] = [];
  const timeline = new Timeline(gl, { peaks: source, report: (_, message) => errors.push(message) });
  const size = { width, height, dpr: 1 };
  timeline.setSession(session);
  timeline.draw(size);
  timeline.setCamera({ originTick: 0, ticksPerPx: 20, scrollY: 0, trackHeight: 72 });
  // The peaks arrive after the first frame, as they do in the app.
  await new Promise((resolve) => setTimeout(resolve, 20));
  timeline.draw(size);

  const renderer = timeline.rendererForCheck;
  if (renderer === undefined) return [...failures, `timeline check: no renderer (${errors.join('; ')})`];
  const glError = gl.getError();
  if (glError !== gl.NO_ERROR) failures.push(`timeline check: WebGL reported error 0x${glError.toString(16)}`);
  for (const e of errors) failures.push(`timeline check: ${e}`);

  // The arrangement starts at x 168 and y 28; at 20 ticks a pixel the first clip spans
  // x 168 to 360 and the second 408 to 600. The track is 72 px: the clip's name strip is
  // y 29 to 43 and its body below, centred on y 71.
  const at = (x: number, y: number): [number, number, number, number] => renderer.readPixel(size, x, y);
  const lane = at(384, 71);
  const strip = at(260, 36);
  const wave = at(260, 71);
  const body = at(260, 46);
  const missing = [at(500, 60), at(503, 60), at(506, 60), at(509, 60)];

  const same = (a: number[], b: number[]): boolean => a.every((v, i) => Math.abs(v - (b[i] ?? 0)) <= 2);
  const light = (p: number[]): number => (p[0] ?? 0) + (p[1] ?? 0) + (p[2] ?? 0);
  const show = (p: number[]): string => `rgb(${p.slice(0, 3).join(', ')})`;
  if (same(strip, lane)) failures.push(`timeline check: no clip where one should be (${show(strip)})`);
  if (!(light(wave) > light(body) + 30)) {
    failures.push(
      `timeline check: no waveform in the clip (middle ${show(wave)}, top of the body ${show(body)}); the waveform texture or the clip shader is not working here`,
    );
  }
  if (missing.every((p) => same(p, lane))) {
    failures.push('timeline check: the clip whose sample is missing was left out instead of drawn as a placeholder');
  }
  if (missing.every((p) => same(p, missing[0] ?? p))) {
    failures.push('timeline check: the missing clip has no stripes, so it looks like a clip still loading');
  }
  renderer.dispose();
  return failures;
}
