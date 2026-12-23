// SPDX-License-Identifier: GPL-3.0-or-later
//
// The timeline renderer on a stand-in for WebGL2 that links every program and records the
// calls that matter here: which buffer each upload writes into, and how long a frame's
// parts took. What is drawn is checked by `--bridge-check` in the real web views.

import { describe, expect, it } from 'vitest';
import { ROUND_TRIP_CALLS } from '../src/timeline/benchmark';
import type { LabelAtlas } from '../src/timeline/labels';
import { CLIP_FLOATS, emptyFrameLayout, FloatList, LABEL_FLOATS } from '../src/timeline/layout';
import { defaultPalette } from '../src/timeline/palette';
import { emptyCounters, RING_SLOTS, Stamp, STAMPS, TimelineRenderer } from '../src/timeline/renderer';
import { FakeGl } from './fakegl';

interface Recorded {
  readonly name: string;
  readonly args: readonly unknown[];
}

/** WebGL2 for the renderer: the fake's shader calls, a new object from every create call, and every other call recorded. */
function recordingGl(): { gl: WebGL2RenderingContext; calls: Recorded[] } {
  const fake = new FakeGl({ linksEverything: true });
  const calls: Recorded[] = [];
  let made = 0;
  const gl = new Proxy(fake, {
    get(target, key) {
      if (typeof key !== 'string') return undefined;
      if (key in target) {
        const value: unknown = Reflect.get(target, key);
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      }
      // Constants: any number, the same each time it is read.
      if (/^[A-Z0-9_]+$/.test(key)) return key.length;
      if (key === 'canvas') return { width: 800, height: 400 };
      return (...args: unknown[]) => {
        calls.push({ name: key, args });
        if (key.startsWith('create')) return { made: made++, kind: key };
        if (key === 'getParameter') return 4096;
        if (key === 'getExtension') return null;
        if (key === 'getUniformLocation') return { uniform: args[1] };
        if (key === 'getError') return 0;
        return undefined;
      };
    },
  });
  return { gl: gl as unknown as WebGL2RenderingContext, calls };
}

function list(floatsPer: number, records: number, value: number): FloatList {
  const l = new FloatList(floatsPer);
  for (let i = 0; i < records; i++) l.push(Array.from({ length: floatsPer }, () => value + i));
  return l;
}

/** The buffer each upload of `floats` floats went to: the one bound before its `bufferSubData`. */
function uploadBuffers(calls: readonly Recorded[], floats: number): unknown[] {
  const buffers: unknown[] = [];
  let bound: unknown;
  for (const c of calls) {
    if (c.name === 'bindBuffer') bound = c.args[1];
    if (c.name === 'bufferSubData' && (c.args[2] as Float32Array).length === floats) buffers.push(bound);
  }
  return buffers;
}

describe('the clip and name rings', () => {
  it('have 4 slots, the fewest WebKit 615 never waits on with its 3 frames in flight', () => {
    expect(RING_SLOTS).toBe(4);
  });

  it('write each new upload to the next slot, the fifth back into the first', () => {
    const { gl, calls } = recordingGl();
    const renderer = new TimelineRenderer(gl);
    calls.length = 0;
    // Three clips and one name: lists of different lengths, told apart by it.
    expect(CLIP_FLOATS * 3).not.toBe(LABEL_FLOATS);
    for (let i = 0; i < 5; i++) renderer.setClips(list(CLIP_FLOATS, 3, i * 10), list(LABEL_FLOATS, 1, i), true);
    for (const buffers of [uploadBuffers(calls, CLIP_FLOATS * 3), uploadBuffers(calls, LABEL_FLOATS)]) {
      expect(buffers).toHaveLength(5);
      expect(new Set(buffers.slice(0, 4)).size).toBe(4);
      expect(buffers[4]).toBe(buffers[0]);
    }
  });

  it('upload nothing when the clips are what is drawn now', () => {
    const { gl, calls } = recordingGl();
    const renderer = new TimelineRenderer(gl);
    const clips = list(CLIP_FLOATS, 3, 7);
    const names = list(LABEL_FLOATS, 2, 1);
    renderer.setClips(clips, names);
    calls.length = 0;
    renderer.setClips(clips, names);
    expect(calls.filter((c) => c.name === 'bufferSubData')).toHaveLength(0);
  });
});

describe('the WebGL round trip', () => {
  it('times getError calls, with one first untimed, and counts none of them as drawing', () => {
    const { gl, calls } = recordingGl();
    const counters = emptyCounters();
    const renderer = new TimelineRenderer(gl, counters);
    const before = { ...counters };
    calls.length = 0;
    const micros = renderer.roundTripMicros(ROUND_TRIP_CALLS);
    expect(calls.filter((c) => c.name === 'getError')).toHaveLength(ROUND_TRIP_CALLS + 1);
    expect(calls.every((c) => c.name === 'getError')).toBe(true);
    expect(micros).toBeGreaterThanOrEqual(0);
    expect(counters).toEqual(before);
  });
});

describe('a frame’s stamps', () => {
  it('has a stamp for every point, in order', () => {
    expect(Object.values(Stamp)).toEqual([...Array(STAMPS).keys()]);
  });

  it('writes its stamps, from the labels on, in order, and counts the label regions read back', () => {
    const { gl } = recordingGl();
    const stamps = new Float64Array(STAMPS);
    const counters = emptyCounters();
    const renderer = new TimelineRenderer(gl, counters, stamps);
    // An atlas of the same generation with two regions drawn since: two reads, two uploads.
    const region = { rect: { x: 0, y: 0, width: 4, height: 4 }, pixels: {} };
    let taken = 0;
    const atlas = {
      generation: -1,
      size: 64,
      get hasDirty() {
        return taken === 0;
      },
      takeAll: () => undefined,
      takeDirty: () => (taken++ === 0 ? [region, region] : []),
    } as unknown as LabelAtlas;
    const before = performance.now();
    renderer.draw({
      size: { width: 400, height: 200, dpr: 2 },
      camera: { originTick: 0, ticksPerPx: 10, scrollY: 0, trackHeight: 72 },
      secPerTick: 60 / (120 * 960),
      frame: emptyFrameLayout(),
      atlas,
      palette: defaultPalette,
      shimmer: -1,
      hiddenName: -1,
    });
    expect(counters.readbacks).toBe(2);
    const written = [Stamp.labels, Stamp.lists, Stamp.cleared, Stamp.clips, Stamp.end].map((i) => stamps[i] ?? 0);
    expect(written[0]).toBeGreaterThanOrEqual(before);
    for (let i = 1; i < written.length; i++) expect(written[i]).toBeGreaterThanOrEqual(written[i - 1] ?? 0);
    // The timeline's own stamps, before the renderer's, are left for it to write.
    expect(stamps[Stamp.start]).toBe(0);
  });
});
