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
  nameGlyph,
  nameIndex,
  MARK_FLOATS,
  MarkShape,
  type FrameMark,
  RECT_FLOATS,
} from '../src/timeline/layout';
import { createPalette, defaultPalette, trackColour } from '../src/timeline/palette';
import type { PeakState } from '../src/timeline/peakCache';
import { buildPeaks } from '../src/timeline/peaks';
import { PeakAtlasLayout } from '../src/timeline/renderer';
import { daylight, ink } from '@collabgod/design';

const { colours, metrics } = defaultPalette;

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

  it('makes room for a record for the caller to write, growing as it must', () => {
    const list = new FloatList(3, 1);
    for (let i = 0; i < 4; i++) {
      const at = list.add();
      list.data[at] = i;
      list.data[at + 1] = i + 0.5;
      list.data[at + 2] = -i;
    }
    expect(list.count).toBe(4);
    expect([...list.used]).toEqual([0, 0.5, -0, 1, 1.5, -1, 2, 2.5, -2, 3, 3.5, -3]);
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
    expect([r, g, b]).toEqual(trackColour(defaultPalette, 0).slice(0, 3).map(Math.fround));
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

  const label = (i: number) => [...layout.names.used.subarray(i * LABEL_FLOATS, (i + 1) * LABEL_FLOATS)];

  it('names every clip in its strip, shown once the clip is wide enough', () => {
    // Kick.wav, Soon.wav, then the missing clip's name and what is wrong.
    expect(layout.names.count).toBe(4);
    const kick = label(0);
    expect(kick.slice(0, 4)).toEqual([0, 0, 3840, ink.lod.name]);
    expect(kick[4]).toBe('Kick.wav'.length);
    expect(kick.slice(8, 12)).toEqual([...colours.clipText].map(Math.fround));
    // 1 px in from the clip's start, then its pad; the middle of the strip below the inset; a pad
    // from its end; and fading out over 12 px.
    expect(kick.slice(12)).toEqual([7, 3 + 8, 6, 12]);
  });

  it('says when a clip’s sample is not on this machine, in the clip’s corners, and nothing on it when narrow', () => {
    const [name, note] = [label(2), label(3)];
    expect(name.slice(0, 4)).toEqual([7680, 1, 8160, ink.lod.tag]);
    expect(name[4]).toBe('Gone.wav'.length);
    expect(note[4]).toBe('Not on this machine'.length);
    for (const l of [name, note]) expect(l.slice(8, 12)).toEqual([...colours.missingText].map(Math.fround));
    // The name at the top, its middle 3 + 6 + 6 below the lane's top; the note at the bottom,
    // its middle 1 + 3 + 6 + 5.5 above the lane's bottom.
    expect(name[13]).toBe(15);
    expect(note[13]).toBe(-15.5);
  });

  it('puts a warning glyph on a missing clip, beside its name, or alone in the middle when the clip is narrow', () => {
    const icons: string[] = [];
    const withIcons = layoutClips(session(), {
      peaks: (sample) => states[sample.fileHash] ?? { kind: 'loading' },
      place: () => 0,
      label: labelAt,
      icon: (name, size) => (icons.push(`${name} ${size}`), { x: 0, y: 0, width: 24, height: 24 }),
    });
    expect(icons).toEqual(['warn 12']);
    const lines = Array.from({ length: withIcons.names.count }, (_, i) => [
      ...withIcons.names.used.subarray(i * LABEL_FLOATS, (i + 1) * LABEL_FLOATS),
    ]);
    const warn = lines.filter((l) => l[6] === 24);
    // Beside the name when the clip is at least lod.tag wide; centred when narrower.
    expect(warn.map((l) => l[3])).toEqual([ink.lod.tag, -ink.lod.tag]);
    // The name moves right of the glyph: pad, glyph, a gap.
    const name = lines.find((l) => l[1] === 1 && l[3] === ink.lod.tag && l[4] === 'Gone.wav'.length);
    expect(name?.[12]).toBe(7 + 12 + 4);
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
    expect(named).toEqual(['Soon.wav', 'Gone.wav', 'Not on this machine']);
    // Still counted as it is: its peaks are ready, not loading.
    expect(near.loading).toBe(1);
  });

  it('records where each clip’s name is, so a selected one is hidden and placed by the frame, unless the clip is missing', () => {
    const deps = { peaks: (s: { fileHash: string }) => states[s.fileHash]!, place: () => 0, label: labelAt };
    const all = layoutClips(session(), deps);
    // Every name stays in the list: selecting a clip lays nothing out again.
    expect(all.names.count).toBe(4);
    const kick = nameIndex(all, 'c1');
    expect(kick).toBeDefined();
    expect(all.names.used[(kick ?? 0) * LABEL_FLOATS + 6]).toBe(labelAt('Kick.wav').width);
    expect(nameGlyph(all, kick)).toEqual(labelAt('Kick.wav'));
    // A missing clip's name and note stay where they are, in its corners.
    expect(nameIndex(all, 'c2')).toBeUndefined();
    expect(nameIndex(all, 'nowhere')).toBeUndefined();
    expect(nameIndex(all, undefined)).toBeUndefined();
    expect(nameGlyph(all, undefined)).toBeUndefined();
    // Laid out again into itself, as the timeline does, now with no room for Kick's name: the
    // records are written over in place, and no name is found where it no longer is.
    const again = layoutClips(
      session(),
      { ...deps, label: (text: string) => (text === 'Kick.wav' ? undefined : labelAt(text)) },
      all,
    );
    expect(again).not.toBe(all);
    expect(again.clipIds).toBe(all.clipIds);
    expect(nameIndex(again, 'c1')).toBeUndefined();
    for (const id of again.clipIds.slice(0, again.clips.count)) {
      const index = nameIndex(again, id);
      if (index !== undefined) expect(nameGlyph(again, index)?.width).toBe(again.names.used[index * LABEL_FLOATS + 6]);
    }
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
  const marks = (list: FloatList) =>
    Array.from({ length: list.count }, (_, i) => [...list.used.subarray(i * MARK_FLOATS, (i + 1) * MARK_FLOATS)]);

  const sameColour = (r: readonly number[], c: readonly number[]) =>
    r.slice(4, 8).every((v, i) => v === Math.fround(c[i] ?? 0));

  it('places the arrangement right of the headers and below the ruler, as wide and tall as the palette says', () => {
    expect(arrangementArea(size)).toEqual({ x: 184, y: 28, width: 984, height: 400 });
    expect(arrangementArea({ width: 100, height: 10, dpr: 1 })).toEqual({ x: 100, y: 10, width: 0, height: 0 });
    expect(arrangementArea(size, createPalette({ ...ink, size: { ...ink.size, header: 200 } })).x).toBe(200);
  });

  it('draws a lane per track on screen, a grid line a bar on the bars, and the grid only where there are lanes', () => {
    const under = rects(frame.under);
    const lanes = under.filter((r) => r[2] === 984 && r[3] === 100);
    expect(lanes).toHaveLength(2);
    expect(sameColour(lanes[0]!, colours.laneEven) && sameColour(lanes[1]!, colours.laneOdd)).toBe(true);
    // 40 ticks a pixel: the grid is a sixteenth (240 ticks, 6 px)... at least 12 px apart, so an eighth.
    expect(frame.gridStep).toBe(480);
    // One line wide; down the two lanes, 200 px, not into the space below them.
    const barLines = under.filter((r) => r[2] === 1 && r[3] === 200 && sameColour(r, colours.gridBar));
    expect(barLines.map((r) => r[0])).toEqual([184, 280, 376, 472, 568, 664, 760, 856, 952, 1048, 1144]);
    // Below the last lane: the surface where dropped files make a new track, and a hint saying so.
    expect(under.filter((r) => r[1]! >= 228 && sameColour(r, colours.below)).map((r) => r.slice(0, 4))).toEqual([
      [184, 228, 984, 200],
    ]);
    expect(texts).toContain('Drop audio files here to add a track');
  });

  it('puts grid lines and the playhead on whole device pixels', () => {
    for (const r of rects(frame.under)) expect((r[0]! * size.dpr) % 1).toBe(0);
    const [playhead] = rects(frame.over);
    // 2 px wide, centred on the playhead's tick, down to the bottom of the last lane.
    expect(playhead!.slice(0, 4)).toEqual([184 + 3840 / 40 - 1, 28, 2, 200]);
    expect(sameColour(playhead!, colours.playhead)).toBe(true);
  });

  it('labels bars on the ruler, numbers and names tracks, and shows the status', () => {
    expect(texts).toContain('1');
    expect(texts).toContain('2');
    expect(texts).toContain('01');
    expect(texts).toContain('02');
    expect(texts).toContain('Drums');
    expect(texts).toContain('Untitled');
    expect(texts).toContain('WebView2 · frames pull');
  });

  it('gives a track header its colour bar, rounded, and its number and name on one row', () => {
    const bars = marks(frame.chromeMarks).filter((m) => m[2] === ink.size.trackBar);
    // 6 px in from the header's left, top and bottom.
    expect(bars.map((m) => m.slice(0, 4))).toEqual([
      [6, 34, 3, 88],
      [6, 134, 3, 88],
    ]);
    expect(sameColour(bars[1]!, trackColour(defaultPalette, 1))).toBe(true);
    expect(bars[0]![12]).toBe(ink.radius.xs);
    // The number at the header's padding, the name after it; both centred on the top row, a
    // small control's height below a 6 px pad: 16 px down.
    const labels = Array.from({ length: frame.labels.count }, (_, i) => [
      ...frame.labels.used.subarray(i * LABEL_FLOATS, (i + 1) * LABEL_FLOATS),
    ]);
    // The first track's, in the header column: its number, then its name.
    const [number, name] = labels.filter((l) => l[0]! < 184 && l[1]! > 28 && l[1]! < 128);
    expect([number?.[6], name?.[6]]).toEqual(['01'.length * 10, 'Drums'.length * 10]);
    expect(number?.slice(0, 2)).toEqual([16, 28 + 16 - 12 / 2 / 2]);
    // The texture's pixels are device pixels: 20 of them is 10 CSS px, then a gap of 2 + 6.
    expect(name?.[0]).toBe(16 + 10 + 8);
  });

  it('says where to drop files when there are no tracks', () => {
    const empty: string[] = [];
    layoutFrame({ ...input, tracks: [] }, (t) => (empty.push(t), labelAt(t)));
    expect(empty).toContain('Drop audio files here to add a track');
    // Only where there is room for it.
    const crowded: string[] = [];
    layoutFrame({ ...input, size: { ...size, height: 28 + 200 + ink.lod.hint } }, (t) => (crowded.push(t), labelAt(t)));
    expect(crowded).not.toContain('Drop audio files here to add a track');
  });

  it('shows clip names only when tracks are tall enough for a name strip', () => {
    expect(frame.showClipNames).toBe(true);
    // A clip 40 px tall has a strip: 40 + 3 above + 3 below + the seam.
    expect(metrics.minTrackForNames).toBe(47);
    const short = layoutFrame({ ...input, camera: { ...camera, trackHeight: metrics.minTrackForNames - 1 } }, labelAt);
    expect(short.showClipNames).toBe(false);
  });

  it('draws the loop in the band on the ruler’s bottom line, with capped ends, and tints it in the lanes', () => {
    // The band sits on the ruler's bottom line: 28 - 1 - 8, where the ruler hit-tests it (ruler.ts).
    const band = 19;
    expect(metrics.loopBandTop).toBe(band);
    const looped = layoutFrame({ ...input, loop: { start: 960, end: 1920, on: true } }, labelAt);
    const chrome = rects(looped.chrome);
    const coloured = (list: number[][], c: readonly number[]) => list.filter((r) => sameColour(r, c));
    // 960 to 1920 ticks at 40 a pixel: x 208 to 232.
    expect(coloured(chrome, colours.loopBand).map((r) => r.slice(0, 4))).toEqual([[208, band, 24, 8]]);
    expect(coloured(chrome, colours.loopEnd).map((r) => r.slice(0, 4))).toEqual([
      [208, band, 2, 8],
      [208, band, 6, 2],
      [230, band, 2, 8],
      [226, band, 6, 2],
    ]);
    const under = rects(looped.under);
    expect(coloured(under, colours.loopLane).map((r) => r.slice(0, 4))).toEqual([[208, 28, 24, 200]]);
    expect(coloured(under, colours.loopLine).map((r) => r.slice(0, 4))).toEqual([
      [208, 28, 1, 200],
      [231, 28, 1, 200],
    ]);
    // Dim while it does not loop, with no lines in the lanes.
    const off = layoutFrame({ ...input, loop: { start: 960, end: 1920, on: false } }, labelAt);
    expect(coloured(rects(off.chrome), colours.loopBandOff)).toHaveLength(1);
    expect(coloured(rects(off.chrome), colours.loopEndOff)).toHaveLength(4);
    expect(coloured(rects(off.under), colours.loopLaneOff)).toHaveLength(1);
    expect(coloured(rects(off.under), colours.loopLine)).toHaveLength(0);
  });

  it('puts the playhead’s tab flush with the ruler’s bottom, cased in ink on three sides', () => {
    const tabs = marks(frame.chromeMarks).filter((m) => m[15 - 1] === MarkShape.tab);
    expect(tabs).toHaveLength(1);
    const [tab] = tabs;
    // 9 by 10, centred on the playhead at x 280, its bottom on the ruler's: y 18 to 28.
    expect(tab!.slice(0, 4)).toEqual([280 - 4.5, 18, 9, 10]);
    expect(sameColour(tab!, colours.playhead)).toBe(true);
    expect(tab!.slice(8, 12)).toEqual([...colours.keyline].map(Math.fround));
    expect(tab!.slice(12, 14)).toEqual([ink.radius.xs, ink.size.keyline]);
  });

  it('draws no playhead in the arrangement, and no tab, when it is off screen', () => {
    const later = layoutFrame({ ...input, playheadTick: 10_000_000 }, labelAt);
    expect(later.over.count).toBe(0);
    expect(marks(later.chromeMarks).filter((m) => m[14] === MarkShape.tab)).toHaveLength(0);
  });

  it('draws the selection over the clips and under the playhead, placed in the arrangement', () => {
    const marked = layoutFrame(
      {
        ...input,
        playheadTick: 10_000_000,
        marks: [
          { kind: 'selected', x: 10, y: 20, width: 30, height: 40, handles: true },
          { kind: 'gainHandle', x: 21, y: 20, width: 8, height: 8 },
        ],
      },
      labelAt,
    );
    expect(marked.over.count).toBe(0);
    const [band, trimIn, trimOut, gain] = marks(marked.overMarks);
    // The clip is drawn a line in from each end: x 195 to 223. The band is 1.5 px, centred a line outside it.
    expect(band!.slice(0, 4)).toEqual([194, 47, 30, 42]);
    expect(band!.slice(12, 15)).toEqual([ink.radius.clip + 1, ink.size.lineBold, MarkShape.ring]);
    expect(sameColour(band!, colours.selection)).toBe(true);
    // Trim bars, 3 px wide, inside both ends, 4 px in from the top and bottom.
    expect(trimIn!.slice(0, 4)).toEqual([195, 52, 3, 32]);
    expect(trimOut!.slice(0, 4)).toEqual([220, 52, 3, 32]);
    // The gain handle: a circle in the selection colour, cased in ink.
    expect(gain!.slice(0, 4)).toEqual([205, 48, 8, 8]);
    expect(gain!.slice(8, 12)).toEqual([...colours.keyline].map(Math.fround));
    expect(gain![14]).toBe(MarkShape.circle);
  });

  it('places the selected clip’s name clear of its fade-in handle and stopping before its gain handle', () => {
    const glyph = { x: 8, y: 0, width: 160, height: 12 };
    const selected = { kind: 'selected', x: 100, y: 20, width: 400, height: 80, handles: true, clipId: 'c1' } as const;
    // The fade-in handle centred 48 px in, the gain handle in the middle, both hit 8 px square.
    const fadeIn = { kind: 'fadeHandle', x: 144, y: 20, width: 8, height: 8 } as const;
    const fadeOut = { kind: 'fadeHandle', x: 496, y: 20, width: 8, height: 8 } as const;
    const gain = { kind: 'gainHandle', x: 296, y: 20, width: 8, height: 8 } as const;
    const named = (marks: readonly FrameMark[], extra: Partial<typeof input & { camera: Camera }> = {}) => {
      const f = layoutFrame({ ...input, ...extra, marks, selectedName: glyph }, labelAt);
      return Array.from({ length: f.selectedName.count }, (_, i) => [
        ...f.selectedName.used.subarray(i * LABEL_FLOATS, (i + 1) * LABEL_FLOATS),
      ]);
    };
    const [name] = named([selected, gain, fadeIn, fadeOut]);
    // From the handle's right side (148 + 4) and a gap of space-1 (4): 184 + 156. To a handle
    // before the gain handle's middle: 184 + 300 - 8. Its middle at the strip's: 28 + 20 + 8.
    expect(name!.slice(0, 4)).toEqual([340, 56 - 3, 476, 0]);
    expect(name!.slice(4, 8)).toEqual([8, 0, 160, 12]);
    expect(name!.slice(8, 12)).toEqual([...colours.clipText].map(Math.fround));
    expect(name![15]).toBe(ink.space[4]);
    // With no handles drawn, where any clip's name is: a line and a pad in, a pad before its end.
    const [plain] = named([{ ...selected, handles: false }]);
    expect(plain!.slice(0, 3)).toEqual([184 + 107, 53, 184 + 494]);
    // Scrolled past the arrangement's left edge, it keeps to that edge, as any clip's name does.
    const [left] = named([{ ...selected, x: -50, handles: false }]);
    expect(left![0]).toBe(184 + 7);
    // Not on a clip too narrow for a name, nor in tracks too short for a strip.
    expect(named([{ ...selected, width: ink.lod.name - 1 }])).toEqual([]);
    expect(named([selected], { camera: { ...camera, trackHeight: metrics.minTrackForNames - 1 } })).toEqual([]);
    // Nothing selected, nothing placed.
    expect(named([])).toEqual([]);
  });

  it('draws the fade and gain handles at the theme’s size, centred where a press takes them', () => {
    const f = layoutFrame(
      {
        ...input,
        playheadTick: 10_000_000,
        marks: [
          { kind: 'fadeHandle', x: 40, y: 20, width: 12, height: 12 },
          { kind: 'gainHandle', x: 80, y: 20, width: 12, height: 12 },
        ],
      },
      labelAt,
    );
    const [fade, gainMark] = marks(f.overMarks);
    const h = ink.size.handle;
    expect(fade!.slice(0, 4)).toEqual([184 + 46 - h / 2, 48, h, h]);
    expect(gainMark!.slice(0, 4)).toEqual([184 + 86 - h / 2, 48, h, h]);
  });

  it('takes every colour from its palette, so a theme swaps whole', () => {
    const light = createPalette(daylight);
    const lit = layoutFrame({ ...input, palette: light }, labelAt);
    const under = rects(lit.under);
    expect(under.some((r) => sameColour(r, light.colours.laneEven))).toBe(true);
    expect(under.some((r) => sameColour(r, colours.laneEven))).toBe(false);
    expect(rects(lit.chrome).some((r) => sameColour(r, light.colours.ruler))).toBe(true);
    expect(sameColour(rects(lit.over)[0]!, light.colours.playhead)).toBe(true);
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
