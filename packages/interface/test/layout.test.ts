// SPDX-License-Identifier: GPL-3.0-or-later
//
// From the session and the camera to what the GPU draws, without a GPU: the clip
// buffers, the per-frame grid, ruler and headers, the label packer, and where peaks go in
// the waveform texture.

import { type Operation, Session, trackPositionAt } from '@collabgod/session';
import { describe, expect, it } from 'vitest';
import type { Camera } from '../src/timeline/camera';
import { ShelfPacker } from '../src/timeline/labels';
import {
  arrangementArea,
  CLIP_FLOATS,
  ClipState,
  FloatList,
  LABEL_FLOATS,
  layoutClips,
  layoutFrame,
  RECT_FLOATS,
} from '../src/timeline/layout';
import { colours, metrics, trackColour } from '../src/timeline/palette';
import type { PeakState } from '../src/timeline/peakCache';
import { buildPeaks } from '../src/timeline/peaks';
import { PeakAtlasLayout } from '../src/timeline/renderer';
import { LOOP_BAND_HEIGHT } from '../src/timeline/ruler';

const pyramid = buildPeaks([new Float32Array(2560)], 1000, 256);

function session(): Session {
  const s = Session.empty('p');
  let n = 0;
  const apply = (change: Operation['change']): void => {
    const r = s.apply({ id: `o${n++}`, author: 'm', change });
    if (!r.applied) throw new Error(r.reason);
  };
  apply({ type: 'track.add', track: { id: 'a', name: 'Drums', position: trackPositionAt(s, 0) } });
  apply({ type: 'track.add', track: { id: 'b', name: '', position: trackPositionAt(s, 1) } });
  const clip = { offset: 0.5, gain: -6, fadeIn: 960, fadeOut: 0, fadeInCurve: 0, fadeOutCurve: 0 };
  apply({
    type: 'clip.add',
    clip: {
      ...clip,
      id: 'c1',
      trackId: 'a',
      start: 0,
      length: 3840,
      fadeInCurve: 1,
      fadeOutCurve: -0.5,
      sample: { fileHash: 'a'.repeat(64), name: 'Kick.wav' },
    },
  });
  apply({
    type: 'clip.add',
    clip: {
      ...clip,
      id: 'c2',
      trackId: 'b',
      start: 7680,
      length: 480,
      sample: { fileHash: 'b'.repeat(64), name: 'Gone.wav' },
    },
  });
  apply({
    type: 'clip.add',
    clip: {
      ...clip,
      id: 'c3',
      trackId: 'b',
      start: 1920,
      length: 960,
      sample: { fileHash: 'c'.repeat(64), name: 'Soon.wav' },
    },
  });
  return s;
}

const states: Record<string, PeakState> = {
  ['a'.repeat(64)]: { kind: 'ready', pyramid },
  ['b'.repeat(64)]: { kind: 'missing' },
  ['c'.repeat(64)]: { kind: 'loading' },
};

const labelAt = (text: string) => ({ x: text.length, y: 0, width: 10 * text.length, height: 12 });

describe('FloatList', () => {
  it('grows as records are added, and hands them out without copying', () => {
    const list = new FloatList(2, 1);
    for (let i = 0; i < 5; i++) list.push([i, i * 10]);
    expect(list.count).toBe(5);
    expect([...list.used]).toEqual([0, 0, 1, 10, 2, 20, 3, 30, 4, 40]);
    list.clear();
    expect(list.used.length).toBe(0);
  });
});

describe('the clip buffers', () => {
  const placed: string[] = [];
  const layout = layoutClips(session(), {
    peaks: (sample) => states[sample.fileHash] ?? { kind: 'loading' },
    place: (hash) => (placed.push(hash), 4096),
    label: labelAt,
  });
  const record = (i: number) => [...layout.clips.used.subarray(i * CLIP_FLOATS, (i + 1) * CLIP_FLOATS)];

  it('holds every clip, track by track in order, by start', () => {
    expect(layout.clips.count).toBe(3);
    expect(layout.tracks).toEqual([
      { id: 'a', name: 'Drums' },
      { id: 'b', name: '' },
    ]);
    expect([record(0)[0], record(1)[0], record(2)[0]]).toEqual([0, 1920, 7680]);
    expect(layout.endTick).toBe(7680 + 480);
  });

  it('puts each clip in timeline terms: start, row, length and offset, with its track’s colour', () => {
    const [start, row, length, offset, r, g, b] = record(0);
    expect([start, row, length, offset]).toEqual([0, 0, 3840, 0.5]);
    expect([r, g, b]).toEqual(trackColour(0).slice(0, 3).map(Math.fround));
    expect(record(1)[1]).toBe(1);
  });

  it('points a clip with peaks at them, and says what the others are waiting for', () => {
    const ready = record(0);
    expect(ready[7]).toBe(ClipState.ready);
    expect(ready.slice(8, 12)).toEqual([4096, 10, Math.fround(0.256), pyramid.counts.length]);
    expect(record(1)[7]).toBe(ClipState.loading);
    expect(record(2)[7]).toBe(ClipState.missing);
    expect(placed).toEqual(['a'.repeat(64)]);
    expect(layout.missing).toBe(1);
    expect(layout.loading).toBe(1);
  });

  it('carries gain as a factor and fades as they sound', () => {
    const [gain, fadeIn, fadeOut] = record(0).slice(12, 15);
    expect(gain).toBeCloseTo(0.501, 3);
    expect([fadeIn, fadeOut]).toEqual([960, 0]);
    // 960 of fade in a clip of 480: as effectiveFades shrinks it.
    expect(record(2).slice(13, 15)).toEqual([480, 0]);
  });

  it('carries each fade’s curve as the exponent the shader raises it to, as the engine plays it (#198)', () => {
    expect(record(0).slice(16, 20)).toEqual([0.125, Math.fround(2 ** 1.5), 0, 0]);
    expect(record(1).slice(16, 18)).toEqual([1, 1]);
  });

  it('names every clip, and says when its sample is missing here', () => {
    expect(layout.names.count).toBe(3);
    const missingName = [...layout.names.used.subarray(2 * LABEL_FLOATS, 3 * LABEL_FLOATS)];
    expect(missingName.slice(0, 3)).toEqual([7680, 1, 8160]);
    expect(missingName[4]).toBe('Gone.wav · missing'.length);
    expect(missingName.slice(8)).toEqual([...colours.missingText].map(Math.fround));
  });

  it('draws a clip as loading when its peaks do not fit in the texture', () => {
    const full = layoutClips(session(), { peaks: (s) => states[s.fileHash]!, place: () => undefined, label: labelAt });
    expect(full.clips.used[7]).toBe(ClipState.loading);
  });

  it('places peaks and names only for clips near the screen, when asked to', () => {
    const placedNear: string[] = [];
    const named: string[] = [];
    const near = layoutClips(session(), {
      peaks: (s) => states[s.fileHash]!,
      place: (hash) => (placedNear.push(hash), 0),
      label: (text) => (named.push(text), labelAt(text)),
      visible: (start) => start >= 1920,
    });
    expect(near.clips.count).toBe(3);
    expect(placedNear).toEqual([]); // the clip with peaks starts at 0, far from the screen
    expect(near.clips.used[7]).toBe(ClipState.loading);
    expect(named).toEqual(['Soon.wav', 'Gone.wav · missing']);
    // Still counted as it is: its peaks are ready, not loading.
    expect(near.loading).toBe(1);
  });

  it('leaves a name out when the label texture is full, and draws the clip anyway', () => {
    const none = layoutClips(session(), { peaks: (s) => states[s.fileHash]!, place: () => 0, label: () => undefined });
    expect(none.clips.count).toBe(3);
    expect(none.names.count).toBe(0);
  });
});

describe('each frame', () => {
  const size = { width: 1168, height: 428, dpr: 2 };
  const camera: Camera = { originTick: 0, ticksPerPx: 40, scrollY: 0, trackHeight: 100 };
  const input = {
    size,
    camera,
    timeSignature: { numerator: 4, denominator: 4 },
    tracks: [{ name: 'Drums' }, { name: '' }],
    playheadTick: 3840,
    status: 'WebView2 · frames pull',
  };
  const texts: string[] = [];
  const frame = layoutFrame(input, (t) => (texts.push(t), labelAt(t)));
  const rects = (list: FloatList) =>
    Array.from({ length: list.count }, (_, i) => [...list.used.subarray(i * RECT_FLOATS, (i + 1) * RECT_FLOATS)]);

  it('places the arrangement right of the headers and below the ruler', () => {
    expect(arrangementArea(size)).toEqual({ x: 168, y: 28, width: 1000, height: 400 });
    expect(arrangementArea({ width: 100, height: 10, dpr: 1 })).toEqual({ x: 100, y: 10, width: 0, height: 0 });
  });

  it('draws a lane per track on screen, and a grid line a bar on the bars', () => {
    const under = rects(frame.under);
    const lanes = under.filter((r) => r[2] === 1000 && r[3] === 100);
    expect(lanes).toHaveLength(2);
    // 40 ticks a pixel: the grid is a sixteenth (240 ticks, 6 px)... at least 12 px apart, so an eighth.
    expect(frame.gridStep).toBe(480);
    const barLines = under.filter((r) => r[2] === 0.5 && r[3] === 400 && r[4] === Math.fround(colours.gridBar[0]));
    expect(barLines.map((r) => r[0])).toEqual([168, 264, 360, 456, 552, 648, 744, 840, 936, 1032, 1128]);
  });

  it('puts grid lines and the playhead on whole device pixels', () => {
    for (const r of rects(frame.under)) expect((r[0]! * size.dpr) % 1).toBe(0);
    const [playhead] = rects(frame.over);
    expect(playhead![0]! + 0.5).toBe(168 + 3840 / 40);
  });

  it('labels bars on the ruler, names tracks, and shows the status', () => {
    expect(texts).toContain('1');
    expect(texts).toContain('2');
    expect(texts).toContain('Drums');
    expect(texts).toContain('Untitled');
    expect(texts).toContain('WebView2 · frames pull');
    expect(texts).not.toContain('No tracks yet');
  });

  it('says so when there are no tracks', () => {
    const empty: string[] = [];
    layoutFrame({ ...input, tracks: [] }, (t) => (empty.push(t), labelAt(t)));
    expect(empty).toContain('No tracks yet');
  });

  it('shows clip names only when tracks are tall enough for a name strip', () => {
    expect(frame.showClipNames).toBe(true);
    const short = layoutFrame({ ...input, camera: { ...camera, trackHeight: metrics.minTrackForNames - 1 } }, labelAt);
    expect(short.showClipNames).toBe(false);
  });

  it('draws the loop in the band along the bottom of the ruler, with its ends, and the playhead above it', () => {
    const band = 28 - LOOP_BAND_HEIGHT;
    const looped = layoutFrame({ ...input, loop: { start: 960, end: 1920, on: true } }, labelAt);
    const chrome = rects(looped.chrome);
    const red = (c: readonly number[]) => [c[0], c[1], c[2], c[3]].map((v) => Math.fround(v ?? 0));
    const coloured = (c: readonly number[]) => chrome.filter((r) => r.slice(4).every((v, i) => v === red(c)[i]));
    // 960 to 1920 ticks at 40 a pixel: x 192 to 216.
    expect(coloured(colours.loop).map((r) => r.slice(0, 4))).toEqual([[192, band + 1, 24, LOOP_BAND_HEIGHT - 2]]);
    expect(coloured(colours.loopHandle).map((r) => r.slice(0, 4))).toEqual([
      [192, band, 2, LOOP_BAND_HEIGHT],
      [214, band, 2, LOOP_BAND_HEIGHT],
    ]);
    expect(coloured(colours.loopBand)).toHaveLength(1);
    const marker = coloured(colours.playhead).find((r) => r[2] === 9);
    expect(marker?.[1]).toBe(band - 9);
    const off = rects(layoutFrame({ ...input, loop: { start: 960, end: 1920, on: false } }, labelAt).chrome);
    expect(off.some((r) => r.slice(4).every((v, i) => v === red(colours.loopOff)[i]))).toBe(true);
  });

  it('draws no playhead in the arrangement when it is off screen', () => {
    const later = layoutFrame({ ...input, playheadTick: 10_000_000 }, labelAt);
    expect(later.over.count).toBe(0);
  });

  it('draws the selection over the clips and under the playhead, placed in the arrangement', () => {
    const marked = layoutFrame(
      { ...input, playheadTick: 10_000_000, marks: [{ x: 10, y: 20, width: 30, height: 40, colour: [1, 1, 1, 1] }] },
      labelAt,
    );
    expect(rects(marked.over)).toEqual([[178, 48, 30, 40, 1, 1, 1, 1]]);
  });

  it('reuses its lists from frame to frame', () => {
    const again = layoutFrame(input, labelAt, frame);
    expect(again.under).toBe(frame.under);
    expect(again.under.count).toBe(frame.under.count);
  });
});

describe('the label packer', () => {
  it('fills rows left to right, then starts a new row, never overlapping', () => {
    const packer = new ShelfPacker(100, 40, 1);
    const a = packer.place(40, 10)!;
    const b = packer.place(40, 12)!;
    const c = packer.place(40, 10)!;
    expect([a.x, a.y, b.x, b.y]).toEqual([0, 0, 41, 0]);
    expect([c.x, c.y]).toEqual([0, 13]);
    expect(packer.place(200, 5)).toBeUndefined();
    expect(packer.place(30, 30)).toBeUndefined();
    packer.reset();
    expect(packer.place(10, 10)).toEqual({ x: 0, y: 0, width: 10, height: 10 });
  });
});

describe('the waveform texture', () => {
  it('places each sample once, one after another, and says when it is full', () => {
    const atlas = new PeakAtlasLayout(10, 3);
    expect(atlas.place('a', 7)).toEqual({ base: 0, isNew: true });
    expect(atlas.place('b', 5)).toEqual({ base: 7, isNew: true });
    expect(atlas.place('a', 7)).toEqual({ base: 0, isNew: false });
    expect(atlas.rows).toBe(2);
    expect(atlas.place('c', 19)).toBeUndefined();
    expect(atlas.place('d', 18)).toEqual({ base: 12, isNew: true });
    atlas.clear();
    expect(atlas.place('c', 19)).toEqual({ base: 0, isNew: true });
  });
});
