// SPDX-License-Identifier: GPL-3.0-or-later
//
// The transport (#30): the commands it sends, a tempo change keeping the playhead and the
// loop in place in the music, the playhead clock and the position readout. None of it is
// an operation: the transport never touches the session.

import { type Command, CommandBatchError } from '@collabgod/bridge';
import { Session, secondsToTicks } from '@collabgod/session';
import { describe, expect, it } from 'vitest';
import { EngineProjector } from '../src/engine/projector';
import {
  DEFAULT_LOOP_BARS,
  EASE,
  formatBarBeat,
  formatLoopRange,
  formatPosition,
  idleTransport,
  JUMP_SECONDS,
  PlayheadClock,
  positionParts,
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

/** A transport with probes, numbered from 41. */
function probing() {
  const sent: Command[] = [];
  let requests = 0;
  let probes = 40;
  const t = new Transport({ push: (c) => sent.push(c), request: () => (requests += 1), probe: () => ++probes });
  return { t, sent, requests: () => requests };
}

/** The playhead clock shows `seconds` for a frame that carries every probe sent so far. */
function observe(t: Transport, seconds: number): void {
  t.produceProbe();
  t.shownPlayhead(seconds, Number.MAX_SAFE_INTEGER);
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
    observe(t, 2.5);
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
    observe(t, 3); // Bar 2, beat 3, at 120.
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
    const { t, sent } = probing();
    t.reset(at120);
    t.produceProbe(); // The reset's seek, probe 41.
    t.shownPlayhead(3, 41); // Bar 2, beat 3, at 120.
    sent.length = 0;

    t.setTimeline({ ...at120, tempo: 60 });
    t.produce();
    t.produceProbe();
    // The playhead's new place, then a probe: the first frame that carries it is at 60.
    expect(sent).toEqual([
      { type: 'transportSeek', args: { position: 6 } },
      { type: 'transportLoop', args: { looping: false, start: 0, end: 16 } },
      { type: 'probe', args: { id: 42 } },
    ]);
    // A frame from before the batch: 3.1 s at 120 is still bar 2, beat 3 and a bit.
    expect(t.frameSeen(41)).toBeUndefined();
    expect(t.frameTicks(3.1)).toBeCloseTo(secondsToTicks(3.1, 120), 9);
    // The frame with the probe: from here, seconds are at 60, twice as many for the same place.
    expect(t.frameSeen(42)).toBe(2);
    expect(t.frameTicks(6.2)).toBeCloseTo(secondsToTicks(6.2, 60), 9);
    expect(t.frameSeen(43)).toBeUndefined();
  });

  it('steps through two tempo changes sent before a frame carries the first (#187)', () => {
    const { t } = probing();
    t.reset(at120);
    t.produceProbe(); // 41
    t.setTimeline({ ...at120, tempo: 60 });
    t.produce();
    t.produceProbe(); // 42
    t.setTimeline({ ...at120, tempo: 30 });
    t.produce();
    t.produceProbe(); // 43
    // Frames between the two batches are at 60, not 30.
    expect(t.frameSeen(42)).toBe(2);
    expect(t.framesTempo).toBe(60);
    expect(t.frameSeen(43)).toBe(2);
    expect(t.framesTempo).toBe(30);
  });

  it('goes straight to the last tempo when a frame carries both probes at once', () => {
    const { t } = probing();
    t.reset(at120);
    t.produceProbe();
    for (const tempo of [60, 30]) {
      t.setTimeline({ ...at120, tempo });
      t.produce();
      t.produceProbe();
    }
    expect(t.frameSeen(43)).toBe(4);
    expect(t.framesTempo).toBe(30);
  });

  it('holds the playhead at a seek until a frame made after it comes (#187)', () => {
    const { t, sent } = probing();
    t.reset(at120);
    observe(t, 0);
    t.seek(2 * BAR);
    // Before the batch is made, and after it, frames still at the old place show the seek.
    expect(t.shownPlayhead(0.5, 41)).toBe(2 * BAR);
    t.produceProbe();
    expect(sent.at(-1)).toEqual({ type: 'probe', args: { id: 42 } });
    expect(t.shownPlayhead(0.52, 41)).toBe(2 * BAR);
    // The frame with the probe: from here, frames say where the playhead is.
    expect(t.shownPlayhead(4.01, 42)).toBeCloseTo(secondsToTicks(4.01, 120), 9);
    expect(t.playhead).toBeCloseTo(secondsToTicks(4.01, 120), 9);
  });

  it('after a refused clip, still moves the playhead and the loop, and probes again (#187)', () => {
    const { t, sent, requests } = probing();
    t.reset(at120);
    t.produceProbe(); // 41
    t.shownPlayhead(3, 41);
    sent.length = 0;
    t.setTimeline({ ...at120, tempo: 60 });
    t.produce();
    sent.push({ type: 'clipSet', args: { id: 'c1', start: 0 } } as unknown as Command);
    t.produceProbe(); // 42
    const batch = [...sent];
    expect(batch.map((c) => c.type)).toEqual(['transportSeek', 'transportLoop', 'clipSet', 'probe']);
    const before = requests();
    // The clip is refused: the seek and the loop before it were carried out, the probe was not.
    t.batchRefused(batch, 2);
    expect(requests()).toBe(before + 1);
    expect(t.frameSeen(42)).toBeUndefined();
    sent.length = 0;
    t.produceProbe();
    expect(sent).toEqual([{ type: 'probe', args: { id: 43 } }]);
    expect(t.frameSeen(43)).toBe(2);
  });

  it('sends again what a refused batch left out after the refused command', () => {
    const { t, sent } = probing();
    t.reset(at120);
    observe(t, 0);
    t.play();
    t.setMetronome(true);
    t.setLoop({ start: 0, end: BAR });
    t.seek(BAR);
    const batch: Command[] = [
      { type: 'clipSet', args: { id: 'c1', start: 0 } } as unknown as Command,
      ...sent.slice(-4),
    ];
    sent.length = 0;
    t.batchRefused(batch, 0);
    expect(sent).toEqual([
      { type: 'transportPlay', args: {} },
      { type: 'transportSeek', args: { position: 2 } },
      { type: 'transportLoop', args: { looping: true, start: 0, end: 2 } },
      { type: 'metronome', args: { on: true } },
    ]);
    // The refused command itself, if it was the transport's, is not sent again.
    sent.length = 0;
    t.batchRefused([{ type: 'transportLoop', args: { looping: true, start: 0, end: 2 } }], 0);
    expect(sent).toEqual([]);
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
    // The metronome too: the engine may still hold what an earlier page asked for (#187).
    expect(sent).toEqual([
      { type: 'transportStop', args: {} },
      { type: 'transportSeek', args: { position: 0 } },
      { type: 'transportLoop', args: { looping: false, start: 0, end: (4 * 4 * 60) / 90 } },
      { type: 'metronome', args: { on: true } },
    ]);
    // No tempo change waits to be sent: the reset was at the new tempo.
    t.produce();
    expect(sent).toHaveLength(4);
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
    t.produceProbe();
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
    const clip = { offset: 0, gain: 0, fadeIn: 0, fadeOut: 0, fadeInCurve: 0, fadeOutCurve: 0, length: 960 };
    for (const [id, start] of [
      ['c1', 0],
      ['c2', 960],
      ['c3', 1920],
    ] as const)
      apply({ type: 'clip.add', clip: { id, trackId: 'a', start, sample: sample(1), ...clip } });

    const link = new FakeLink();
    const p = new EngineProjector(link, resolver, () => undefined);
    const t = new Transport(link);
    // In the shell's order: the transport's, the projector's, then the probe.
    link.produce = () => {
      t.produce();
      p.produce();
      t.produceProbe();
    };
    p.setSession(session);
    t.reset(session.timeline);
    t.setLoop({ start: 0, end: BAR });
    observe(t, 1);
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

  it('moves the playhead and the loop even when the engine refuses a clip (#187)', () => {
    const session = Session.empty('p');
    let n = 0;
    const apply = (change: Parameters<Session['apply']>[0]['change']): void => {
      const result = session.apply({ id: `e${(n += 1)}`, author: 'm1', change });
      if (!result.applied) throw new Error(`${change.type}: ${result.reason}`);
    };
    apply({ type: 'track.add', track: { id: 'a', name: 'A', position: 'i' } });
    const clip = { offset: 0, gain: 0, fadeIn: 0, fadeOut: 0, fadeInCurve: 0, fadeOutCurve: 0, length: 960 };
    apply({ type: 'clip.add', clip: { id: 'c1', trackId: 'a', start: 960, sample: sample(1), ...clip } });

    const link = new FakeLink();
    const p = new EngineProjector(link, resolver, () => undefined);
    let probes = 0;
    const t = new Transport({ push: (c) => link.push(c), request: () => link.request(), probe: () => ++probes });
    link.produce = () => {
      t.produce();
      p.produce();
      t.produceProbe();
    };
    link.onRefused = (e, batch) => {
      p.batchRefused(e, batch);
      t.batchRefused(batch, e instanceof CommandBatchError ? e.failedAt : undefined);
    };
    p.setSession(session);
    t.reset(session.timeline);
    t.setLoop({ start: 0, end: BAR });
    observe(t, 1);
    link.frame();

    link.engine.refuse = (c) => (c.type === 'clipSet' ? 'no' : undefined);
    apply({ type: 'tempo.set', tempo: 60 });
    p.sessionChanged();
    t.setTimeline(session.timeline);
    link.frame();
    // The seek and the loop come before the refused clip, so they were carried out.
    const batch = link.engine.batches.at(-1) ?? [];
    const refusedAt = batch.findIndex((c) => c.type === 'clipSet');
    expect(batch.findIndex((c) => c.type === 'transportSeek')).toBeLessThan(refusedAt);
    expect(batch.findIndex((c) => c.type === 'transportLoop')).toBeLessThan(refusedAt);
    expect(batch).toContainEqual({ type: 'transportSeek', args: { position: 2 } });
    expect(batch).toContainEqual({ type: 'transportLoop', args: { looping: true, start: 0, end: 4 } });
    // The probe after it was not: the next batch sends one again.
    link.frame();
    expect(link.engine.batches.at(-1)?.some((c) => c.type === 'probe')).toBe(true);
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

  it('moves on steadily while an end of the loop is dragged, after it has gone round', () => {
    const clock = new PlayheadClock();
    // Round a loop of 1 to 2 s once already, at 1.2 s: frames every 10 ms, drawn 6 ms later.
    // Each frame has the loop a little further dragged, the end out and then the start in.
    let previous = clock.position(playing(1.2, { looping: true, loopStart: 1, loopEnd: 2 }), 0, 6);
    for (let i = 1; i <= 60; i += 1) {
      const loop =
        i <= 30
          ? { looping: true, loopStart: 1, loopEnd: 2 + i * 0.02 }
          : { looping: true, loopStart: 1 + (i - 30) * 0.005, loopEnd: 2.6 };
      const shown = clock.position(playing(1.2 + i * 0.01, loop), i * 10, i * 10 + 6);
      expect(shown - previous).toBeCloseTo(0.01, 6);
      previous = shown;
    }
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

describe('positionParts', () => {
  it('gives the readout its parts, which formatPosition joins', () => {
    expect(positionParts(2.75, at120)).toEqual({ bar: '2', beat: '2', sixteenth: '3', clock: '0:02.750' });
    expect(positionParts(-1, at120)).toEqual({ bar: '1', beat: '1', sixteenth: '1', clock: '0:00.000' });
  });
});

describe('formatLoopRange', () => {
  const fourFour = { numerator: 4, denominator: 4 };
  const bar = secondsToTicks(2, 120);

  it('shows a loop from bar and beat to bar and beat, the end being where it goes back', () => {
    expect(formatLoopRange({ start: 4 * bar, end: 8 * bar }, fourFour)).toBe('5.1 – 9.1');
    expect(formatLoopRange({ start: bar + bar / 4, end: 2 * bar + bar / 2 }, fourFour)).toBe('2.2 – 3.3');
  });

  it('counts beats in the time signature', () => {
    // 6/8: a beat is an eighth note, so half a quarter.
    const eighth = secondsToTicks(0.25, 120);
    expect(formatBarBeat(7 * eighth, { numerator: 6, denominator: 8 })).toBe('2.2');
  });
});
