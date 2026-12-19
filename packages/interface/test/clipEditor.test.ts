// SPDX-License-Identifier: GPL-3.0-or-later
//
// The clip editor (#32): a press selects, a drag shows a preview while it moves and makes
// one operation when it ends, Escape makes none, and the keys edit the selected clip.

import {
  type Change,
  type Clip,
  type ClipId,
  canonical,
  Session,
  type SessionView,
  type TrackId,
} from '@collabgod/session';
import { describe, expect, it } from 'vitest';
import { ClipEditor, type ClipEditorHost } from '../src/clipEditor';
import { describeRejection } from '../src/editing';
import type { Camera } from '../src/timeline/camera';
import { sample } from './engineHelpers';

const camera: Camera = { originTick: 0, ticksPerPx: 10, scrollY: 0, trackHeight: 72 };
const none = { shift: false, alt: false };
const alt = { shift: false, alt: true };

/** A project of two tracks and clip `a` from tick 9600 to 19200 on the first, edited as the controller does. */
function setup() {
  const session = Session.empty('p');
  let ops = 0;
  const apply = (change: Change): ReturnType<Session['apply']> => {
    ops += 1;
    return session.apply({ id: `op:${ops}`, author: 'm1', change });
  };
  apply({ type: 'track.add', track: { id: 't1', name: 'One', position: 'i' } });
  apply({ type: 'track.add', track: { id: 't2', name: 'Two', position: 'r' } });
  apply({
    type: 'clip.add',
    clip: {
      id: 'a',
      trackId: 't1',
      start: 9600,
      length: 9600,
      offset: 0,
      gain: 0,
      fadeIn: 0,
      fadeOut: 0,
      fadeInCurve: 0,
      fadeOutCurve: 0,
      sample: sample(1),
    },
  });
  const submitted: Change[] = [];
  const shown: (SessionView | undefined)[] = [];
  const notices: string[] = [];
  let ids = 0;
  let playhead = 0;
  // Clip a's file is a minute long, unless a test says it is not known yet.
  let fileSeconds: number | undefined = 60;
  const lengthReads: ClipId[] = [];
  let lengthArrives: () => void = () => undefined;
  const host: ClipEditorHost = {
    view: session,
    camera: () => camera,
    snap: (tick, free) => (free ? Math.round(tick) : Math.round(tick / 960) * 960),
    playhead: () => playhead,
    fileSeconds: () => fileSeconds,
    readFileSeconds: (clip) => {
      lengthReads.push(clip.id);
      return new Promise<void>((resolve) => (lengthArrives = resolve));
    },
    newClipId: (): ClipId => `new${++ids}`,
    newTrackId: (): TrackId => `track${++ids}`,
    submit: (change) => {
      submitted.push(change);
      const result = apply(change);
      if (!result.applied) {
        const text = describeRejection(change, result.reason);
        if (text !== undefined) notices.push(text);
      }
      return Promise.resolve(result.applied);
    },
    showPreview: (view) => void shown.push(view),
    notice: (text) => void notices.push(text),
    redraw: () => undefined,
  };
  const editor = new ClipEditor(host);
  return {
    session,
    apply,
    editor,
    submitted,
    shown,
    notices,
    setPlayhead: (tick: number) => (playhead = tick),
    setFileSeconds: (seconds: number | undefined) => (fileSeconds = seconds),
    lengthReads,
    lengthArrives: () => lengthArrives(),
    clip: (id: string): Clip | undefined => session.clips.get(id),
  };
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe('the clip editor', () => {
  it('selects a clip on a press, and nothing on a press elsewhere', () => {
    const { editor, submitted } = setup();
    expect(editor.down(1200, 36, none)).toBe(true);
    editor.up(1201, 37, none);
    expect(editor.selected?.id).toBe('a');
    expect(submitted).toEqual([]);
    expect(editor.marks().length).toBeGreaterThan(4);
    expect(editor.down(100, 36, none)).toBe(false);
    expect(editor.selected).toBeUndefined();
    expect(editor.marks()).toEqual([]);
  });

  it('shows a drag on a preview while it moves, and makes one operation when it ends', async () => {
    const { editor, session, submitted, shown, clip } = setup();
    const before = canonical(session);
    editor.down(1200, 36, none);
    for (let x = 1210; x <= 1500; x += 10) editor.move(x, 36 + (x - 1200) / 3, none);
    expect(editor.dragging).toBe(true);
    expect(editor.status).toBe('Moving');
    // The session is untouched while the drag moves; the preview has the clip where it is dragged.
    expect(canonical(session)).toBe(before);
    expect(editor.preview?.clips.get('a')).toMatchObject({ trackId: 't2', start: 12_480 });
    expect(shown.every((view) => view === editor.preview)).toBe(true);

    editor.up(1500, 136, none);
    expect(submitted).toEqual([{ type: 'clip.move', clipId: 'a', trackId: 't2', start: 12_480 }]);
    expect(clip('a')).toMatchObject({ trackId: 't2', start: 12_480 });
    await settle();
    expect(editor.preview).toBeUndefined();
    expect(shown.at(-1)).toBeUndefined();
    expect(editor.status).toBeUndefined();
  });

  it('makes a new track for a clip dragged below the last one, in the same operation', async () => {
    const { editor, session, submitted, clip } = setup();
    editor.down(1200, 36, none);
    editor.move(1500, 230, none);
    expect(editor.status).toBe('Moving to a new track');
    // The preview has the new track, with the clip on it.
    expect(editor.preview?.trackOrder).toEqual(['t1', 't2', 'track1']);
    expect(editor.preview?.clips.get('a')?.trackId).toBe('track1');
    editor.up(1500, 230, none);
    expect(submitted).toHaveLength(1);
    expect(submitted[0]).toMatchObject({
      type: 'batch',
      changes: [
        { type: 'track.add', track: { id: 'track1', name: clip('a')?.sample.name.replace(/\.[^.]*$/, '') } },
        { type: 'clip.move', clipId: 'a', trackId: 'track1', start: 12_480 },
      ],
    });
    expect(session.trackOrder).toEqual(['t1', 't2', 'track1']);
    expect(clip('a')?.trackId).toBe('track1');
    await settle();

    // Copied there with Alt, the copy goes on another new track and the clip stays.
    editor.down(1500, 180, alt);
    editor.move(1500, 300, alt);
    expect(editor.status).toBe('Copying to a new track');
    editor.up(1500, 300, alt);
    expect(submitted[1]).toMatchObject({
      type: 'batch',
      changes: [{ type: 'track.add' }, { type: 'clip.add', clip: { id: 'new2', trackId: 'track3' } }],
    });
    expect(session.trackOrder).toHaveLength(4);
    expect(clip('a')?.trackId).toBe('track1');
  });

  it('copies with Alt, and selects the copy', async () => {
    const { editor, submitted, clip } = setup();
    editor.down(1200, 36, alt);
    editor.move(1600, 36, alt);
    editor.up(1600, 36, alt);
    expect(submitted).toEqual([
      expect.objectContaining({ type: 'clip.add', clip: expect.objectContaining({ id: 'new1', start: 13_440 }) }),
    ]);
    expect(clip('a')?.start).toBe(9600);
    await settle();
    expect(editor.selected?.id).toBe('new1');
  });

  it('lets Alt decide copy or move for as long as the drag lasts, with one copy id throughout', async () => {
    const { editor, submitted, shown, clip, session } = setup();
    // Begun with Alt: a copy, the clip itself where it was.
    editor.down(1200, 36, alt);
    editor.move(1600, 36, alt);
    expect(editor.status).toBe('Copying');
    expect(editor.preview?.clips.get('new1')?.start).toBe(13_440);
    expect(editor.preview?.clips.get('a')?.start).toBe(9600);
    // Alt let go: a move. The copy goes from the preview and the clip itself moves.
    editor.move(1650, 36, none);
    expect(editor.status).toBe('Moving');
    expect(editor.preview?.clips.has('new1')).toBe(false);
    expect(editor.preview?.clips.get('a')?.start).toBe(14_400);
    // Alt again: a copy again, with the same id.
    editor.move(1700, 36, alt);
    expect(editor.status).toBe('Copying');
    expect(editor.preview?.clips.get('new1')?.start).toBe(14_400);
    expect(editor.preview?.clips.get('a')?.start).toBe(9600);
    // Let go as a move: one operation, a move, and the clip stays selected.
    editor.up(1700, 36, none);
    expect(submitted).toEqual([{ type: 'clip.move', clipId: 'a', trackId: 't1', start: 14_400 }]);
    expect(session.clips.has('new1')).toBe(false);
    await settle();
    expect(editor.selected?.id).toBe('a');
    // Every preview shown was the drag's own; none showed a clip with another new id.
    expect(
      shown.every((view) => view === undefined || [...view.clips.keys()].every((id) => ['a', 'new1'].includes(id))),
    ).toBe(true);

    // Begun without Alt and let go with it: a copy, which is then selected.
    editor.down(1700, 36, none);
    editor.move(1800, 36, none);
    expect(editor.status).toBe('Moving');
    editor.move(1900, 36, alt);
    expect(editor.status).toBe('Copying');
    editor.up(1900, 36, alt);
    // The ids come from one counter: the new track's id the press reserves is 'track3'.
    expect(submitted[1]).toMatchObject({ type: 'clip.add', clip: { id: 'new4', start: 16_320 } });
    expect(clip('a')?.start).toBe(14_400);
    await settle();
    expect(editor.selected?.id).toBe('new4');
  });

  it('switches between copy and move when only Alt changes, with the pointer still, and below the last track too', async () => {
    const { editor, submitted, session } = setup();
    editor.down(1200, 36, none);
    editor.move(1500, 230, none);
    expect(editor.status).toBe('Moving to a new track');
    expect(editor.modifiersChanged(alt)).toBe(true);
    expect(editor.status).toBe('Copying to a new track');
    expect(editor.preview?.clips.get('a')?.trackId).toBe('t1');
    expect(editor.modifiersChanged(none)).toBe(true);
    expect(editor.status).toBe('Moving to a new track');
    expect(editor.preview?.clips.get('a')?.trackId).toBe('track1');
    expect(editor.modifiersChanged(alt)).toBe(true);
    editor.up(1500, 230, alt);
    expect(submitted[0]).toMatchObject({
      type: 'batch',
      changes: [
        { type: 'track.add', track: { id: 'track1' } },
        { type: 'clip.add', clip: { id: 'new2', trackId: 'track1' } },
      ],
    });
    expect(session.clips.get('a')?.trackId).toBe('t1');
    await settle();
    // With no drag, a change of keys is not the editor's.
    expect(editor.modifiersChanged(alt)).toBe(false);
  });

  it('lets Shift decide the grid for as long as the drag lasts, with the pointer still too', () => {
    const { editor, submitted } = setup();
    editor.down(1200, 36, none);
    // 2400 ticks from the clip's start was grabbed; at x 1605 its start would be 13,650.
    editor.move(1605, 36, none);
    expect(editor.preview?.clips.get('a')?.start).toBe(13_440);
    expect(editor.modifiersChanged({ shift: true, alt: false })).toBe(true);
    expect(editor.preview?.clips.get('a')?.start).toBe(13_650);
    expect(editor.modifiersChanged(none)).toBe(true);
    expect(editor.preview?.clips.get('a')?.start).toBe(13_440);
    editor.up(1605, 36, { shift: true, alt: false });
    expect(submitted).toEqual([{ type: 'clip.move', clipId: 'a', trackId: 't1', start: 13_650 }]);
  });

  it('follows Alt before the drag has begun, and makes nothing if it never does', async () => {
    const { editor, submitted, session } = setup();
    const before = canonical(session);
    // Pressed with Alt, let go of it before moving past the threshold: a move.
    editor.down(1200, 36, alt);
    editor.move(1201, 36, none);
    expect(editor.preview).toBeUndefined();
    editor.move(1600, 36, none);
    expect(editor.status).toBe('Moving');
    editor.up(1600, 36, none);
    expect(submitted).toEqual([{ type: 'clip.move', clipId: 'a', trackId: 't1', start: 13_440 }]);
    await settle();
    // Pressed without Alt, Alt pressed with the pointer still, then moved: a copy.
    editor.down(1600, 36, none);
    expect(editor.modifiersChanged(alt)).toBe(true);
    expect(editor.preview).toBeUndefined();
    editor.move(1700, 36, alt);
    expect(editor.status).toBe('Copying');
    editor.up(1700, 36, alt);
    expect(submitted[1]).toMatchObject({ type: 'clip.add', clip: { start: 14_400 } });
    await settle();
    // Switched back and forth without ever passing the threshold: nothing.
    const now = canonical(session);
    expect(now).not.toBe(before);
    editor.down(1700, 36, alt);
    editor.move(1701, 36, none);
    editor.move(1700, 37, alt);
    editor.up(1700, 37, none);
    expect(submitted).toHaveLength(2);
    expect(canonical(session)).toBe(now);
  });

  it('ignores Alt on a trim, a fade or a gain drag', async () => {
    const { editor, submitted, clip, session } = setup();
    // The left edge, 2 pixels in, with Alt down from the press and changed with the pointer still.
    editor.down(962, 36, alt);
    editor.move(1060, 36, alt);
    expect(editor.status).toBe('Trimming the start');
    expect(editor.modifiersChanged(none)).toBe(true);
    expect(editor.modifiersChanged(alt)).toBe(true);
    expect(editor.status).toBe('Trimming the start');
    expect(editor.preview?.clips.size).toBe(1);
    editor.up(1060, 36, alt);
    expect(submitted.map((c) => c.type)).toEqual(['clip.trim']);
    await settle();
    // The gain handle, top centre of the trimmed clip, dragged up with Alt.
    const centre = 1056 + 432;
    editor.down(centre, 4, alt);
    editor.move(centre, -16, alt);
    expect(editor.status).toBe('Gain +5.0 dB');
    editor.up(centre, -16, none);
    await settle();
    // The fade-in handle, top left, with Alt let go and pressed again.
    editor.down(1057, 4, alt);
    editor.move(1150, 4, none);
    expect(editor.modifiersChanged(alt)).toBe(true);
    expect(editor.status).toBe('Fade in 0.50 s, curve 0 (straight)');
    editor.up(1150, 4, alt);
    expect(submitted.map((c) => c.type)).toEqual(['clip.trim', 'clip.gain', 'clip.fade']);
    expect(clip('a')).toMatchObject({ gain: 5, fadeIn: 960 });
    expect([...session.clips.keys()]).toEqual(['a']);
  });

  it('leaves nothing behind, copy included, when a drag that switched is cancelled', async () => {
    const { editor, session, submitted, shown } = setup();
    const before = canonical(session);
    editor.down(1200, 36, alt);
    editor.move(1600, 36, alt);
    editor.move(1650, 36, none);
    editor.move(1700, 36, alt);
    expect(editor.preview?.clips.has('new1')).toBe(true);
    expect(editor.cancel()).toBe(true);
    expect(submitted).toEqual([]);
    expect(canonical(session)).toBe(before);
    expect(editor.preview).toBeUndefined();
    expect(shown.at(-1)).toBeUndefined();
    expect(editor.busy).toBe(false);
    expect(editor.modifiersChanged(none)).toBe(false);
    await settle();
    expect(editor.selected?.id).toBe('a');
  });

  it('trims, fades and changes gain through its handles, one operation each', async () => {
    const { editor, submitted, clip } = setup();
    // The left edge, 2 pixels in.
    editor.down(962, 36, none);
    editor.move(1060, 36, none);
    editor.up(1060, 36, none);
    expect(clip('a')).toMatchObject({ start: 10_560, length: 8640, offset: 0.5 });
    await settle();
    // The gain handle, top centre, dragged up 20 pixels.
    const centre = 1056 + 432;
    editor.down(centre, 4, none);
    editor.move(centre, -16, none);
    expect(editor.status).toBe('Gain +5.0 dB');
    editor.up(centre, -16, none);
    expect(clip('a')?.gain).toBe(5);
    await settle();
    // The fade-in handle, top left.
    editor.down(1057, 4, none);
    editor.move(1150, 4, none);
    editor.up(1150, 4, none);
    expect(clip('a')?.fadeIn).toBe(960);
    expect(submitted.map((c) => c.type)).toEqual(['clip.trim', 'clip.gain', 'clip.fade']);
  });

  it('bends a fade by dragging its curve up or down, as one operation and one undo step (#198)', async () => {
    const { editor, apply, session, submitted, clip } = setup();
    apply({ type: 'clip.fade', clipId: 'a', fadeIn: 960, fadeOut: 960 });
    editor.select('a');
    const before = canonical(session);
    // The fade in's curve, halfway through it at x 1008: halfway up the body under the name
    // strip, y 43. Dragged up 50 pixels, and sideways, which changes nothing; finely with Shift for a moment.
    expect(editor.cursorAt(1008, 43)).toBe('ns-resize');
    editor.down(1008, 43, none);
    editor.move(1100, -7, none);
    expect(editor.status).toBe('Fade in 0.50 s, curve +0.50 (bowed up)');
    expect(editor.preview?.clips.get('a')).toMatchObject({ fadeIn: 960, fadeInCurve: 0.5 });
    editor.modifiersChanged({ shift: true, alt: false });
    expect(editor.status).toBe('Fade in 0.50 s, curve +0.10 (bowed up)');
    editor.modifiersChanged({ shift: false, alt: false });
    // Nothing is made until it is let go.
    expect(canonical(session)).toBe(before);
    editor.up(1100, -7, none);
    await settle();
    expect(submitted).toEqual([{ type: 'clip.fade', clipId: 'a', fadeInCurve: 0.5 }]);
    expect(clip('a')).toMatchObject({ fadeIn: 960, fadeInCurve: 0.5, fadeOutCurve: 0 });
    // The fade out's curve, dragged down: the other way.
    editor.down(1872, 43, none);
    editor.move(1872, 69, none);
    editor.up(1872, 69, none);
    await settle();
    expect(clip('a')).toMatchObject({ fadeOut: 960, fadeOutCurve: -0.26 });
    // The handle only sets the length, however far up it goes.
    expect(editor.cursorAt(1056, 4)).toBe('col-resize');
    editor.down(1056, 4, none);
    editor.move(1152, -50, none);
    expect(editor.status).toBe('Fade in 1.00 s, curve +0.50 (bowed up)');
    editor.up(1152, -50, none);
    await settle();
    expect(submitted.at(-1)).toEqual({ type: 'clip.fade', clipId: 'a', fadeIn: 1920 });
  });

  it('straightens a fade on a double click on its curve, and nothing on its handle (#198)', async () => {
    const { editor, apply, submitted, clip } = setup();
    apply({ type: 'clip.fade', clipId: 'a', fadeIn: 960, fadeOut: 960, fadeOutCurve: -1 });
    // As a browser sends one: two presses, then the double click.
    const doubleClick = (x: number, y: number): boolean => {
      for (let press = 0; press < 2; press++) {
        editor.down(x, y, none);
        editor.up(x, y, none);
      }
      return editor.doubleClick(x, y);
    };
    editor.select('a');
    expect(doubleClick(1200, 36)).toBe(false);
    expect(doubleClick(1872, 4)).toBe(false);
    // The fade out bowed down to -1: nine tenths of the way from its silent end, x 1834, it is
    // 0.9^8, 0.43, of the way up, y 47.
    expect(doubleClick(1834, 47)).toBe(true);
    await settle();
    expect(submitted).toEqual([{ type: 'clip.fade', clipId: 'a', fadeOutCurve: 0 }]);
    expect(clip('a')).toMatchObject({ fadeIn: 960, fadeOut: 960, fadeOutCurve: 0 });
    // Already straight: nothing to make.
    expect(doubleClick(1872, 43)).toBe(true);
    await settle();
    expect(submitted).toHaveLength(1);
  });

  it("does nothing on a double click on the curve of a clip that wasn't selected (#198)", async () => {
    const { editor, apply, submitted, clip } = setup();
    apply({ type: 'clip.fade', clipId: 'a', fadeIn: 960, fadeOut: 960, fadeInCurve: 0.5 });
    // 0.5^(1/2.83), 0.78 of the way up halfway through the fade in: y 27.
    const [x, y] = [1008, 27];
    // No curve could be grabbed at the first press: it selects the clip, and the double click does nothing.
    editor.down(x, y, none);
    editor.up(x, y, none);
    expect(editor.selected?.id).toBe('a');
    editor.down(x, y, none);
    editor.up(x, y, none);
    expect(editor.doubleClick(x, y)).toBe(false);
    // A press on the curve, then one elsewhere, is not a double click on it either.
    editor.down(x, y, none);
    editor.up(x, y, none);
    editor.down(1200, 36, none);
    editor.up(1200, 36, none);
    expect(editor.doubleClick(x, y)).toBe(false);
    await settle();
    expect(submitted).toEqual([]);
    expect(clip('a')?.fadeInCurve).toBe(0.5);
    // Both presses on it, it straightens.
    editor.down(x, y, none);
    editor.up(x, y, none);
    editor.down(x, y, none);
    editor.up(x, y, none);
    expect(editor.doubleClick(x, y)).toBe(true);
    await settle();
    expect(clip('a')?.fadeInCurve).toBe(0);
  });

  it('where the fade handles meet, moves a fade only once the drag goes sideways, and grabs each curve on its own side (#198)', async () => {
    const { editor, apply, submitted, clip } = setup();
    apply({ type: 'clip.fade', clipId: 'a', fadeIn: 4800, fadeOut: 4800 });
    editor.select('a');
    // Straight up, drifting a pixel or two sideways: a handle does not move up, so nothing.
    editor.down(1440, 4, none);
    for (const [x, y] of [
      [1439, 3],
      [1439, 1],
      [1438, -30],
    ] as const)
      editor.move(x, y, none);
    editor.up(1438, -30, none);
    await settle();
    expect(submitted).toEqual([]);
    // Each curve is halfway up the body halfway through its own fade, apart from the other.
    editor.down(1200, 43, none);
    editor.move(1200, 23, none);
    editor.up(1200, 23, none);
    await settle();
    editor.down(1680, 43, none);
    editor.move(1680, 63, none);
    editor.up(1680, 63, none);
    await settle();
    expect(submitted).toEqual([
      { type: 'clip.fade', clipId: 'a', fadeInCurve: 0.2 },
      { type: 'clip.fade', clipId: 'a', fadeOutCurve: -0.2 },
    ]);
    expect(clip('a')).toMatchObject({ fadeIn: 4800, fadeOut: 4800, fadeInCurve: 0.2, fadeOutCurve: -0.2 });
  });

  it("changes a fade's length only once its handle goes sideways, never by moving it up or down (Chad's review)", async () => {
    const { editor, apply, submitted, clip } = setup();
    // Off the grid, as after a Shift drag: its handle is at x 1137.7.
    apply({ type: 'clip.fade', clipId: 'a', fadeIn: 1777 });
    editor.select('a');
    // Pressed 2 pixels right of the handle's centre, then down past the threshold with no more
    // than a pixel sideways: no length from the grid under the pointer, so nothing.
    editor.down(1139.7, 4, none);
    for (const [x, y] of [
      [1139.7, 7],
      [1140.5, 20],
      [1138.9, 40],
    ] as const)
      editor.move(x, y, none);
    editor.up(1138.9, 40, none);
    await settle();
    expect(submitted).toEqual([]);
    expect(clip('a')).toMatchObject({ fadeIn: 1777 });
    // Sideways, it moves as before, to the grid.
    editor.down(1139.7, 4, none);
    editor.move(1260, 30, none);
    editor.up(1260, 30, none);
    await settle();
    expect(submitted).toHaveLength(1);
    expect(submitted[0]).toMatchObject({ type: 'clip.fade', clipId: 'a' });
    expect(clip('a')?.fadeIn).not.toBe(1777);
  });

  it("moves a fade by as far as its handle is dragged, wherever on the handle it was pressed (Chad's review)", async () => {
    const { editor, apply, submitted, clip } = setup();
    const shift = { shift: true, alt: false };
    // 10 ticks a pixel: the fade in's handle is at x 1137.7.
    apply({ type: 'clip.fade', clipId: 'a', fadeIn: 1777 });
    editor.select('a');
    // With Shift, off the grid: pressed 4 pixels right of its centre and dragged 3 right, the
    // fade in is 3 pixels longer, not 7.
    editor.down(1141.7, 4, shift);
    editor.move(1144.7, 4, shift);
    editor.up(1144.7, 4, shift);
    await settle();
    expect(clip('a')?.fadeIn).toBe(1807);
    // The fade out's handle, pressed 3 pixels left of its centre and dragged 5 left: 5 longer.
    apply({ type: 'clip.fade', clipId: 'a', fadeOut: 1234 });
    const handle = 960 + (clip('a')?.length ?? 0) / 10 - 123.4;
    editor.down(handle - 3, 4, shift);
    editor.move(handle - 8, 4, shift);
    editor.up(handle - 8, 4, shift);
    await settle();
    expect(clip('a')?.fadeOut).toBe(1284);
    expect(submitted).toHaveLength(2);
  });

  it('makes nothing when a drag is cancelled, or never moved past the threshold', () => {
    const { editor, session, submitted, shown } = setup();
    const before = canonical(session);
    editor.down(1200, 36, none);
    editor.move(1201, 37, none);
    editor.up(1201, 37, none);
    editor.down(1200, 36, none);
    editor.move(1700, 36, none);
    expect(editor.cancel()).toBe(true);
    expect(editor.cancel()).toBe(false);
    editor.up(1700, 36, none);
    expect(submitted).toEqual([]);
    expect(canonical(session)).toBe(before);
    expect(shown.at(-1)).toBeUndefined();
  });

  it('shows a drag on the project as it changes, and tells the person when the clip went meanwhile', () => {
    const { editor, apply, submitted, notices } = setup();
    editor.down(1200, 36, none);
    editor.move(1300, 36, none);
    // Someone else's edit arrives mid-drag.
    apply({ type: 'clip.gain', clipId: 'a', gain: -6 });
    editor.projectChanged();
    expect(editor.preview?.clips.get('a')).toMatchObject({ gain: -6, start: 10_560 });
    // Then the clip is removed.
    apply({ type: 'clip.remove', clipId: 'a' });
    editor.projectChanged();
    editor.move(1400, 36, none);
    expect(editor.preview?.clips.has('a')).toBe(false);
    editor.up(1400, 36, none);
    expect(submitted).toHaveLength(1);
    expect(notices).toEqual(['The move had no effect: the clip is no longer there.']);
  });

  it('deletes, duplicates and splits the selected clip from the keyboard', async () => {
    const { editor, submitted, notices, clip, setPlayhead } = setup();
    expect(editor.deleteSelected()).toBe(false);
    editor.select('a');
    setPlayhead(0);
    expect(editor.splitSelected()).toBe(true);
    expect(notices).toEqual(['Put the playhead inside the clip to split it there.']);
    setPlayhead(12_000);
    editor.splitSelected();
    expect(clip('a')?.length).toBe(2400);
    expect(clip('new1')).toMatchObject({ start: 12_000, length: 7200 });
    editor.duplicateSelected();
    await settle();
    expect(clip('new2')).toMatchObject({ start: 12_000, length: 2400 });
    expect(editor.selected?.id).toBe('new2');
    editor.deleteSelected();
    expect(clip('new2')).toBeUndefined();
    expect(editor.selected).toBeUndefined();
    expect(submitted.map((c) => c.type)).toEqual(['clip.split', 'clip.add', 'clip.remove']);
  });

  it('takes no new drag while the last one is being made', async () => {
    const { editor, submitted, clip, session } = setup();
    let finish: (ok: boolean) => void = () => undefined;
    const shown: (SessionView | undefined)[] = [];
    const notices: string[] = [];
    let waitingFor: string | undefined = undefined;
    const slow = new ClipEditor({
      view: session,
      camera: () => camera,
      snap: (tick) => Math.round(tick / 960) * 960,
      playhead: () => 0,
      fileSeconds: () => undefined,
      readFileSeconds: () => Promise.resolve(),
      newClipId: () => 'n',
      newTrackId: () => 't',
      submit: (change) => {
        submitted.push(change);
        return new Promise((resolve) => (finish = resolve));
      },
      showPreview: (view) => void shown.push(view),
      waitingFor: () => waitingFor,
      notice: (text) => void notices.push(text),
      redraw: () => undefined,
    });
    slow.down(1200, 36, none);
    slow.move(1600, 36, none);
    slow.up(1600, 36, none);
    // The clip is drawn where it was dragged, but is still where it was in the session.
    expect(slow.preview?.clips.get('a')?.start).toBe(13_440);
    expect(clip('a')?.start).toBe(9600);
    // Nothing to say on the status line while the edit waits only for the edits before it.
    expect(slow.status).toBeUndefined();
    // A press where the clip used to be grabs nothing, and the timeline does nothing either;
    // the person is told why (#197).
    expect(slow.down(1200, 36, none)).toBe(true);
    slow.move(1700, 36, none);
    slow.up(1700, 36, none);
    expect(slow.cursorAt(1200, 36)).toBe('default');
    expect(submitted).toHaveLength(1);
    expect(notices).toEqual(['Your last edit is still being made: try again in a moment.']);
    // Waiting for a save, the status line and the notice say so.
    waitingFor = 'Saving "Song"';
    expect(slow.status).toBe('Saving "Song": your last edit is made when it is done.');
    expect(slow.explainWait()).toBe(true);
    expect(notices.at(-1)).toBe('Saving "Song": your last edit is made when it is done.');
    finish(true);
    await settle();
    expect(slow.preview).toBeUndefined();
    expect(shown.at(-1)).toBeUndefined();
    expect(editor.dragging).toBe(false);
    // Made: nothing waits, so there is nothing to explain.
    expect(slow.status).toBeUndefined();
    expect(slow.explainWait()).toBe(false);
  });

  it('tells the person when a key edit could not be made at all', async () => {
    const { session } = setup();
    const notices: string[] = [];
    const failing = new ClipEditor({
      view: session,
      camera: () => camera,
      snap: (tick) => tick,
      playhead: () => 0,
      fileSeconds: () => undefined,
      readFileSeconds: () => Promise.resolve(),
      newClipId: () => 'n',
      newTrackId: () => 't',
      submit: () => Promise.reject(new Error('the app is not answering')),
      showPreview: () => undefined,
      notice: (text) => void notices.push(text),
      redraw: () => undefined,
    });
    failing.select('a');
    failing.duplicateSelected();
    failing.deleteSelected();
    await settle();
    expect(notices).toEqual(['The edit failed: the app is not answering', 'The edit failed: the app is not answering']);
  });

  it('shows where dragged files would land', () => {
    const { editor } = setup();
    editor.setDropHint({ x: 500, y: 100 });
    expect(editor.marks()).toEqual([
      expect.objectContaining({ y: 72, height: 72 }),
      expect.objectContaining({ x: 479, y: 72, width: 2 }),
    ]);
    // Below the last track: where the new track would be.
    editor.setDropHint({ x: 500, y: 1000 });
    expect(editor.marks()).toEqual([
      expect.objectContaining({ y: 144, height: 72 }),
      expect.objectContaining({ x: 479, y: 144, width: 2 }),
    ]);
    editor.setDropHint({ x: 500, y: -10 });
    expect(editor.marks()).toEqual([]);
    editor.setDropHint(undefined);
    expect(editor.marks()).toEqual([]);
  });

  it('takes the fade a press where the fades meet moves from the way it is dragged', () => {
    const { editor, apply, clip } = setup();
    // The fades meet halfway: both handles at x 1440.
    apply({ type: 'clip.fade', clipId: 'a', fadeIn: 4800, fadeOut: 4800 });
    editor.select('a');
    editor.down(1440, 4, none);
    editor.move(1300, 4, none);
    editor.up(1300, 4, none);
    expect(clip('a')).toMatchObject({ fadeIn: 3840, fadeOut: 4800 });
  });

  it('moves the fade out when one where the fades meet is dragged right', async () => {
    const { editor, apply, clip } = setup();
    apply({ type: 'clip.fade', clipId: 'a', fadeIn: 4800, fadeOut: 4800 });
    editor.select('a');
    editor.down(1440, 4, none);
    editor.move(1600, 4, none);
    editor.up(1600, 4, none);
    await settle();
    expect(clip('a')).toMatchObject({ fadeIn: 4800, fadeOut: 2880 });
  });

  it('trims a clip too narrow for edges inside it from just outside it, so it can be made longer', async () => {
    const { editor, apply, clip } = setup();
    // 9600 to 9648 ticks: under 5 pixels wide at 10 ticks a pixel.
    apply({ type: 'clip.trim', clipId: 'a', to: 0.025 });
    expect(clip('a')?.length).toBe(48);
    expect(editor.cursorAt(962, 36)).toBe('grab');
    expect(editor.cursorAt(966, 36)).toBe('ew-resize');
    expect(editor.cursorAt(957, 36)).toBe('ew-resize');
    editor.down(966, 36, none);
    editor.move(1200, 36, none);
    editor.up(1200, 36, none);
    await settle();
    // To the grid line nearest tick 12000.
    expect(clip('a')).toMatchObject({ start: 9600, length: 2880 });
  });

  it("stops a right edge where the clip ends until its file's length is known, then at the end of the audio (#195)", async () => {
    const { editor, submitted, setFileSeconds, lengthReads, lengthArrives } = setup();
    // Known already: nothing to ask.
    editor.select('a');
    editor.down(1918, 36, none);
    editor.cancel();
    expect(lengthReads).toEqual([]);

    // A project just opened: the waveform has not been read, so the length is asked for.
    setFileSeconds(undefined);
    editor.down(1918, 36, none);
    expect(lengthReads).toEqual(['a']);
    editor.move(2500, 36, none);
    expect(editor.status).toBe('Trimming the end');
    // Not lengthened meanwhile, but shortened all the same.
    expect(editor.preview?.clips.get('a')?.length).toBe(9600);
    editor.move(1500, 36, none);
    expect(editor.preview?.clips.get('a')?.length).toBe(5760);
    editor.move(2500, 36, none);
    expect(editor.preview?.clips.get('a')?.length).toBe(9600);

    // The length arrives with the pointer still: the edge goes on to it, and stops at the end of the audio.
    setFileSeconds(10);
    lengthArrives();
    await settle();
    expect(editor.preview?.clips.get('a')?.length).toBe(15_360);
    editor.move(3500, 36, none);
    expect(editor.preview?.clips.get('a')?.length).toBe(19_200);
    editor.up(3500, 36, none);
    expect(submitted).toEqual([{ type: 'clip.trim', clipId: 'a', to: 10 }]);
    await settle();

    // Let go before the length arrives: it changes nothing afterwards.
    setFileSeconds(undefined);
    editor.down(2878, 36, none);
    editor.move(2000, 36, none);
    editor.up(2000, 36, none);
    expect(lengthReads).toEqual(['a', 'a']);
    setFileSeconds(60);
    lengthArrives();
    await settle();
    expect(submitted).toHaveLength(2);
    expect(editor.preview).toBeUndefined();
  });

  it('selects what an undo or redo brought back or changed', () => {
    const { editor, session } = setup();
    editor.select('a');
    // A delete undone puts the clip back: it is selected again.
    editor.followHistory([{ type: 'clip.remove', clipId: 'a' }]);
    const a = session.clips.get('a');
    if (a === undefined) throw new Error('no clip');
    expect(editor.selected?.id).toBe('a');
    editor.select(undefined);
    editor.followHistory([{ type: 'clip.add', clip: a }]);
    expect(editor.selected?.id).toBe('a');
    // A change to a track selects nothing new, and one to a clip that is gone keeps nothing.
    editor.followHistory([{ type: 'track.rename', trackId: 't1', name: 'x' }]);
    expect(editor.selected?.id).toBe('a');
    editor.followHistory([{ type: 'clip.gain', clipId: 'gone', gain: 1 }]);
    expect(editor.selected?.id).toBe('a');
  });

  it('gives the cursor for what a press would do', () => {
    const { editor } = setup();
    expect(editor.cursorAt(1200, 36)).toBe('grab');
    expect(editor.cursorAt(962, 36)).toBe('ew-resize');
    // Handles only on the selected clip, where they are drawn.
    expect(editor.cursorAt(1440, 4)).toBe('grab');
    editor.select('a');
    expect(editor.cursorAt(1440, 4)).toBe('ns-resize');
    expect(editor.cursorAt(100, 36)).toBe('default');
    editor.down(1200, 36, none);
    editor.move(1300, 36, none);
    expect(editor.cursorAt(5000, 500)).toBe('grabbing');
  });
});
