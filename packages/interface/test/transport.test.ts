// SPDX-License-Identifier: GPL-3.0-or-later
//
// The transport (#30): the commands it sends, a tempo change keeping the playhead and the
// loop in place in the music, the playhead clock and the position readout. None of it is
// an operation: the transport never touches the session.

import type { Command } from '@collabgod/bridge';
import { Session, secondsToTicks } from '@collabgod/session';
import { describe, expect, it } from 'vitest';
import { EngineProjector } from '../src/engine/projector';
import {
  DEFAULT_LOOP_BARS,
  EASE,
  formatPosition,
  idleTransport,
  JUMP_SECONDS,
  PlayheadClock,
  Transport,
  type TransportState,
} from '../src/transport';
import { FakeLink, resolver, sample } from './engineHelpers';

const at120 = { tempo: 120, timeSignature: { numerator: 4, denominator: 4 } };
const BAR = 3840;

function transport() {
  const sent: Command[] = [];
  let requests = 0;
  const t = new Transport({ push: (c) => sent.push(c), request: () => (requests += 1) });
  return { t, sent, requests: () => requests };
}

describe('Transport', () => {
  it('sends play, stop, seek and the metronome as commands, in seconds', () => {
    const { t, sent } = transport();
    t.play();
    t.seek(1920);
    t.setMetronome(true);
    t.stop();
    expect(sent).toEqual([
      { type: 'transportPlay', args: {} },
      { type: 'transportSeek', args: { position: 1 } },
      { type: 'metronome', args: { on: true } },
      // Stopped where the page shows the playhead, not where the audio is when it arrives (#187).
      { type: 'transportStop', args: {} },
      { type: 'transportSeek', args: { position: 1 } },
    ]);
    expect(t.playing).toBe(false);
    expect(t.metronome).toBe(true);
    expect(t.playhead).toBe(1920);
  });

  it('toggles play and the metronome', () => {
    const { t, sent } = transport();
    t.toggle();
    t.toggle();
    t.toggleMetronome();
    expect(sent.map((c) => c.type)).toEqual(['transportPlay', 'transportStop', 'transportSeek', 'metronome']);
  });

  it('stops where the playhead was last shown, and sends no seek when already stopped (#187)', () => {
    const { t, sent } = transport();
    t.play();
    // The playhead clock's position for the latest drawn frame: 2.5 s at 120 BPM.
    t.observe(2.5);
    t.stop();
    expect(sent.slice(1)).toEqual([
      { type: 'transportStop', args: {} },
      { type: 'transportSeek', args: { position: 2.5 } },
    ]);
    t.stop();
    expect(sent.slice(3)).toEqual([{ type: 'transportStop', args: {} }]);
  });

  it('never seeks before the start', () => {
    const { t, sent } = transport();
    t.seek(-500);
    expect(sent).toEqual([{ type: 'transportSeek', args: { position: 0 } }]);
  });

  it('sets a loop either way round, and ignores one with no length', () => {
    const { t, sent } = transport();
    t.setLoop({ start: 2 * BAR, end: BAR });
    expect(t.loopRange).toEqual({ start: BAR, end: 2 * BAR });
    expect(t.isLooping).toBe(true);
    expect(sent).toEqual([{ type: 'transportLoop', args: { looping: true, start: 2, end: 4 } }]);
    t.setLoop({ start: BAR, end: BAR });
    expect(sent).toHaveLength(1);
  });

  it('turned on with no range, loops four bars from the bar the playhead is in', () => {
    const { t, sent } = transport();
    t.setTimeline({ tempo: 120, timeSignature: { numerator: 3, denominator: 4 } });
    const bar = 2880;
    t.seek(bar * 2 + 100);
    t.toggleLoop();
    expect(t.loopRange).toEqual({ start: bar * 2, end: bar * (2 + DEFAULT_LOOP_BARS) });
    expect(sent.at(-1)).toEqual({ type: 'transportLoop', args: { looping: true, start: 3, end: 9 } });
    t.toggleLoop();
    expect(sent.at(-1)).toEqual({ type: 'transportLoop', args: { looping: false, start: 3, end: 9 } });
    expect(t.loopRange).toEqual({ start: bar * 2, end: bar * 6 });
  });

  it('after a tempo change, sends the playhead and the loop at their new places in seconds, once', () => {
    const { t, sent, requests } = transport();
    t.reset(at120);
    t.setLoop({ start: BAR, end: 2 * BAR });
    t.observe(3); // Bar 2, beat 3, at 120.
    sent.length = 0;

    t.setTimeline({ ...at120, tempo: 60 });
    expect(requests()).toBe(1);
    t.produce();
    expect(sent).toEqual([
      { type: 'transportSeek', args: { position: 6 } },
      { type: 'transportLoop', args: { looping: true, start: 4, end: 8 } },
    ]);
    t.produce();
    expect(sent).toHaveLength(2);
  });

  it('reads frames at the tempo they were made at until the frame with the new tempo comes (#187)', () => {
    const sent: Command[] = [];
    let probes = 40;
    const t = new Transport({ push: (c) => sent.push(c), request: () => undefined, probe: () => ++probes });
    t.reset(at120);
    t.observe(3); // Bar 2, beat 3, at 120.
    sent.length = 0;

    t.setTimeline({ ...at120, tempo: 60 });
    t.produce();
    // The playhead's new place, then a probe: the first frame that carries it is at 60.
    expect(sent).toEqual([
      { type: 'transportSeek', args: { position: 6 } },
      { type: 'transportLoop', args: { looping: false, start: 0, end: 16 } },
      { type: 'probe', args: { id: 41 } },
    ]);
    // A frame from before the batch: 3.1 s at 120 is still bar 2, beat 3 and a bit.
    expect(t.frameSeen(40)).toBeUndefined();
    expect(t.frameTicks(3.1)).toBeCloseTo(secondsToTicks(3.1, 120), 9);
    // The frame with the probe: from here, seconds are at 60, twice as many for the same place.
    expect(t.frameSeen(41)).toBe(2);
    expect(t.frameTicks(6.2)).toBeCloseTo(secondsToTicks(6.2, 60), 9);
    expect(t.frameSeen(42)).toBeUndefined();
  });

  it('asks for no batch when only the time signature changes', () => {
    const { t, sent, requests } = transport();
    t.setTimeline({ tempo: 120, timeSignature: { numerator: 7, denominator: 8 } });
    t.produce();
    expect(requests()).toBe(0);
    expect(sent).toEqual([]);
  });

  it('on another project, stops at the start with no loop and keeps the metronome', () => {
    const { t, sent } = transport();
    t.setMetronome(true);
    t.play();
    t.setLoop({ start: 0, end: BAR });
    sent.length = 0;
    t.reset({ tempo: 90, timeSignature: { numerator: 4, denominator: 4 } });
    expect(t.playing).toBe(false);
    expect(t.isLooping).toBe(false);
    expect(t.loopRange).toBeUndefined();
    expect(t.metronome).toBe(true);
    expect(sent.map((c) => c.type)).toEqual(['transportStop', 'transportSeek', 'transportLoop']);
    // No tempo change waits to be sent: the reset was at the new tempo.
    t.produce();
    expect(sent).toHaveLength(3);
  });

  it('resends what the person asked for', () => {
    const { t, sent } = transport();
    t.play();
    t.setMetronome(true);
    sent.length = 0;
    t.resend();
    expect(sent.map((c) => c.type)).toEqual(['transportPlay', 'transportLoop', 'metronome']);
  });

  it('never changes the session', () => {
    const session = Session.empty('p');
    const before = JSON.stringify(session.snapshot());
    const { t } = transport();
    t.reset(session.timeline);
    t.play();
    t.seek(960);
    t.setLoop({ start: 0, end: BAR });
    t.setMetronome(true);
    t.setTimeline({ ...session.timeline, tempo: 140 });
    t.produce();
    t.stop();
    expect(JSON.stringify(session.snapshot())).toBe(before);
  });
});

describe('a tempo change', () => {
  it('moves every clip, the playhead and the loop in one batch with the new tempo', () => {
    const session = Session.empty('p');
    let n = 0;
    const apply = (change: Parameters<Session['apply']>[0]['change']): void => {
      const result = session.apply({ id: `e${(n += 1)}`, author: 'm1', change });
      if (!result.applied) throw new Error(`${change.type}: ${result.reason}`);
    };
    apply({ type: 'track.add', track: { id: 'a', name: 'A', position: 'i' } });
    const clip = { offset: 0, gain: 0, fadeIn: 0, fadeOut: 0, length: 960 };
    for (const [id, start] of [
      ['c1', 0],
      ['c2', 960],
      ['c3', 1920],
    ] as const)
      apply({ type: 'clip.add', clip: { id, trackId: 'a', start, sample: sample(1), ...clip } });

    const link = new FakeLink();
    const p = new EngineProjector(link, resolver, () => undefined);
    const t = new Transport(link);
    link.produce = () => {
      p.produce();
      t.produce();
    };
    p.setSession(session);
    t.reset(session.timeline);
    t.setLoop({ start: 0, end: BAR });
    t.observe(1);
    link.frame();
    const before = link.engine.batches.length;

    apply({ type: 'tempo.set', tempo: 60 });
    p.sessionChanged();
    t.setTimeline(session.timeline);
    link.frame();

    expect(link.engine.batches).toHaveLength(before + 1);
    const batch = link.engine.batches.at(-1) ?? [];
    expect(batch.map((c) => `${c.type}${'id' in c.args ? ` ${String(c.args.id)}` : ''}`).sort()).toEqual([
      'clipSet c1',
      'clipSet c2',
      'clipSet c3',
      'timelineSet',
      'transportLoop',
      'transportSeek',
    ]);
    expect(batch).toContainEqual({ type: 'timelineSet', args: { tempo: 60, numerator: 4, denominator: 4 } });
    expect(batch).toContainEqual({ type: 'transportSeek', args: { position: 2 } });
    expect(batch).toContainEqual({ type: 'transportLoop', args: { looping: true, start: 0, end: 4 } });
    expect(link.engine.document.timeline.tempo).toBe(60);
    expect(link.engine.document.tracks[0]?.clips.map((c) => c.start)).toEqual([0, 1, 2]);
  });
});

describe('PlayheadClock', () => {
  const playing = (position: number, extra: Partial<TransportState> = {}): TransportState => ({
    ...idleTransport,
    playing: true,
    position,
    ...extra,
  });

  it('stopped, shows the frame position as it is', () => {
    const clock = new PlayheadClock();
    expect(clock.position({ ...idleTransport, position: 2 }, 0, 500)).toBe(2);
  });

  it('moves on by the clock from the frame position and timestamp, not by counting frames', () => {
    const clock = new PlayheadClock();
    expect(clock.position(playing(1), 1000, 1000)).toBe(1);
    // The same frame, drawn 250 ms later: a quarter of a second on.
    expect(clock.position(playing(1), 1000, 1250)).toBeCloseTo(1.25, 9);
    // Drawn twice in the same millisecond: the same place.
    expect(clock.position(playing(1), 1000, 1250)).toBeCloseTo(1.25, 9);
  });

  it('eases in a small difference from a new frame, and jumps on a large one', () => {
    const clock = new PlayheadClock();
    clock.position(playing(1), 0, 0);
    // A frame 20 ms ahead of the clock: only part of the difference is taken up.
    const eased = clock.position(playing(1.12), 100, 100);
    expect(eased).toBeCloseTo(1.1 + 0.02 * EASE, 9);
    // A seek: far more than JUMP_SECONDS away, taken at once.
    expect(clock.position(playing(5), 116, 116)).toBe(5);
    expect(5 - 1.1).toBeGreaterThan(JUMP_SECONDS);
  });

  it('wraps at the loop end, and eases across it without a jump', () => {
    const loop = { looping: true, loopStart: 1, loopEnd: 2 };
    const clock = new PlayheadClock();
    expect(clock.position(playing(1.9, loop), 0, 0)).toBeCloseTo(1.9, 9);
    // 200 ms on from 1.9 is 2.1: back to 1.1.
    expect(clock.position(playing(1.9, loop), 0, 200)).toBeCloseTo(1.1, 9);
    // A new frame from after the wrap, close to what the clock says: eased, not a loop away.
    const shown = clock.position(playing(1.12, loop), 216, 216);
    expect(shown).toBeGreaterThan(1.1);
    expect(shown).toBeLessThan(1.13);
  });

  it('held at a stop, stays where it was shown until a stopped frame comes, through the loop end (#187)', () => {
    const loop = { looping: true, loopStart: 1, loopEnd: 2 };
    const clock = new PlayheadClock();
    expect(clock.position(playing(1.98, loop), 0, 0)).toBeCloseTo(1.98, 9);
    clock.hold();
    // Frames from before the stop reached the engine: still playing, and past the loop end by now.
    expect(clock.position(playing(1.98, loop), 0, 40)).toBeCloseTo(1.98, 9);
    expect(clock.position(playing(1.01, loop), 50, 60)).toBeCloseTo(1.98, 9);
    // The stopped frame, at the seek the stop came with: shown as it is, and no longer held.
    expect(clock.position({ ...idleTransport, ...loop, position: 1.98 }, 80, 80)).toBeCloseTo(1.98, 9);
  });

  it('let go of when play comes first, or after a second with no stopped frame', () => {
    const clock = new PlayheadClock();
    clock.position(playing(1), 0, 0);
    clock.hold();
    expect(clock.position(playing(1), 0, 100)).toBe(1);
    clock.release();
    expect(clock.position(playing(1), 0, 200)).toBeCloseTo(1.2, 9);

    clock.hold();
    expect(clock.position(playing(1), 0, 900)).toBeCloseTo(1.2, 9);
    expect(clock.position(playing(2.5), 1300, 1300)).toBe(2.5);
  });

  it('changes its seconds by a tempo change, so the playhead stays where it is in the music (#187)', () => {
    const clock = new PlayheadClock();
    clock.position(playing(3), 0, 0);
    // 120 to 60: what was 3.1 s is 6.2 s, and the new frame, at 6.2, is no jump.
    clock.retime(2);
    expect(clock.position(playing(6.2), 100, 100)).toBeCloseTo(6.2, 9);
  });

  it('lets a playhead already past the loop play on', () => {
    const clock = new PlayheadClock();
    const loop = { looping: true, loopStart: 0, loopEnd: 2 };
    expect(clock.position(playing(3, loop), 0, 500)).toBeCloseTo(3.5, 9);
  });
});

describe('formatPosition', () => {
  it('counts bars, beats and sixteenths from 1, then minutes and seconds', () => {
    expect(formatPosition(0, at120)).toBe('1.1.1 · 0:00.000');
    // 2.75 s at 120 is 5.5 quarters: bar 2, beat 2, third sixteenth.
    expect(formatPosition(2.75, at120)).toBe('2.2.3 · 0:02.750');
    expect(formatPosition(61.5, at120)).toBe('31.4.1 · 1:01.500');
  });

  it('counts beats in the time signature', () => {
    // 6/8: a beat is an eighth note, a bar three quarters. 1.75 s at 120 is 3.5 quarters.
    expect(formatPosition(1.75, { tempo: 120, timeSignature: { numerator: 6, denominator: 8 } })).toBe(
      '2.2.1 · 0:01.750',
    );
  });

  it('never shows a negative position', () => {
    expect(formatPosition(-1, at120)).toBe('1.1.1 · 0:00.000');
  });
});
