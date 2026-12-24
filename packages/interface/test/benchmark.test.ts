// SPDX-License-Identifier: GPL-3.0-or-later
//
// The timeline benchmark without a display: its session, its camera script, how it
// judges a phase (in whole milliseconds), and a run driven by made-up frame timestamps.

import { describe, expect, it } from 'vitest';
import {
  AfterPageProbe,
  type BenchmarkTarget,
  BenchmarkRun,
  benchmarkSession,
  formatReport,
  FrameTimes,
  fullPlan,
  pageParts,
  phaseCamera,
  quickPlan,
  summarisePhase,
} from '../src/timeline/benchmark';
import { Stamp, STAMPS } from '../src/timeline/renderer';
import { type Bounds, type Camera, fitAll } from '../src/timeline/camera';
import { GeneratedSamples } from '../src/timeline/generated';

describe('the benchmark session', () => {
  const samples = new GeneratedSamples();
  const session = benchmarkSession(samples);

  it('has 1,000 clips on 16 tracks, and keeps every rule of the model', () => {
    expect(session.clips.size).toBe(1000);
    expect(session.trackOrder).toHaveLength(16);
    expect(session.checkInvariants()).toEqual([]);
  });

  it('has 20 clips whose samples are on no machine, and the rest made up here', () => {
    const clips = [...session.clips.values()];
    expect(clips.filter((c) => samples.spec(c.sample) === undefined)).toHaveLength(20);
    expect(samples.size).toBe(30);
  });

  it('is the same every run', () => {
    const again = benchmarkSession(new GeneratedSamples());
    expect(again.snapshot()).toEqual(session.snapshot());
  });

  it('lays clips one after another on each track, never overlapping', () => {
    for (const trackId of session.trackOrder) {
      const clips = session.clipsOnTrack(trackId);
      for (let i = 1; i < clips.length; i++) {
        expect(clips[i]!.start).toBeGreaterThanOrEqual(clips[i - 1]!.start + clips[i - 1]!.length);
      }
    }
  });
});

describe('judging a phase', () => {
  it('rounds every interval to whole milliseconds, as WebKit gives them', () => {
    // 60 frames 16.7 ms apart: WebView2's fractions; WebKit would give 17 and 16.
    const stamps = Array.from({ length: 61 }, (_, i) => i * 16.7);
    const r = summarisePhase('still', stamps, [0.4, 0.6, 1.4], [1000]);
    expect(r.frames).toBe(60);
    expect(r.intervalMedianMs).toBe(17);
    expect(Number.isInteger(r.intervalP95Ms)).toBe(true);
    expect(r.drawMedianMs).toBe(1);
    expect(r.fps).toBeCloseTo(59.9, 1);
    expect(r.holds60).toBe(true);
  });

  it('counts a frame as slow only when its whole milliseconds are over 25', () => {
    // 25.4 rounds to 25: not slow. 25.6 rounds to 26: slow.
    const stamps = [0, 16, 32, 57.4, 73, 98.6];
    const r = summarisePhase('pan', stamps, [], []);
    expect(r.slowFrames).toBe(1);
  });

  it('holds 60 fps only at 57 or more a second with under 1% of frames slow', () => {
    const steady = Array.from({ length: 241 }, (_, i) => i * (1000 / 60));
    expect(summarisePhase('pan', steady, [], []).holds60).toBe(true);
    const oneHitch = [...steady.slice(0, 120), ...steady.slice(120).map((t) => t + 30)];
    expect(summarisePhase('pan', oneHitch, [], []).holds60).toBe(true); // 1 of 240 is under 1%
    const threeHitches = steady.map((t, i) => t + (i >= 60 ? 30 : 0) + (i >= 120 ? 30 : 0) + (i >= 180 ? 30 : 0));
    expect(summarisePhase('pan', threeHitches, [], []).holds60).toBe(false); // 3 of 240 is over 1%
    const fifty = Array.from({ length: 101 }, (_, i) => i * 20);
    expect(summarisePhase('pan', fifty, [], []).holds60).toBe(false);
    expect(summarisePhase('pan', [], [], []).holds60).toBe(false);
  });

  it('reports clips on screen as the fewest and the most', () => {
    const r = summarisePhase('pan', [0, 16], [], [1000, 916, 990]);
    expect([r.clipsOnScreenMin, r.clipsOnScreenMax]).toEqual([916, 1000]);
  });
});

describe('where a frame went', () => {
  /** Stamps for a frame drawn at `start`, each part's milliseconds after the one before. */
  function stampsOf(start: number, parts: readonly number[]): Float64Array {
    const stamps = new Float64Array(STAMPS);
    let at = start;
    stamps[Stamp.start] = at;
    parts.forEach((ms, i) => (stamps[i + 1] = at += ms));
    return stamps;
  }

  /** A probe's reading, as `AfterPageProbe` gives it. */
  function reading(afterPageMs: number, callbackMs = NaN, lateStartMs = NaN, afterPageCutShort = false) {
    return { afterPageMs, afterPageCutShort, lateStartMs, callbackMs };
  }

  it('adds each part as the time from one stamp to the next, and counts those of 3 whole ms or more', () => {
    const times = new FrameTimes();
    // layout 2.6 (rounds to 3: counted), upload 0, frame layout 1, labels 2.4 (rounds to 2), the rest 0.
    const parts = [2.6, 0, 1, 2.4, 0, 0, 0, 0];
    times.addFrame(stampsOf(100, parts), undefined);
    times.addFrame(stampsOf(116, parts), undefined);
    const r = summarisePhase('still', [0, 16, 32], [], [], [], times);
    expect(r.parts.map((p) => [p.name, p.meanMs, p.slowFrames])).toEqual([
      ['layout', 2.6, 2],
      ['upload', 0, 0],
      ['frame layout', 1, 0],
      ['labels', 2.4, 0],
      ['lists', 0, 0],
      ['clear', 0, 0],
      ['clips', 0, 0],
      ['rest', 0, 0],
    ]);
  });

  it('counts a frame whose stamps have not changed as not drawn, not as the last one again', () => {
    const times = new FrameTimes();
    const stamps = stampsOf(100, [0, 0, 1, 0, 0, 0, 4, 1]);
    times.addFrame(stamps, reading(2, 7));
    // The context was lost, or the canvas had no size: the timeline did not draw, and its
    // stamps still hold the frame before.
    times.addFrame(stamps, reading(2, 1));
    const r = summarisePhase('still', [0, 16, 32], [], [], [], times);
    expect(r.parts.find((p) => p.name === 'clips')).toEqual({ name: 'clips', meanMs: 4, slowFrames: 1 });
    expect(times.pageMs).toEqual([6, 0]);
    // The callback less the draw: 1 of 7, and all of the 1 that drew nothing.
    expect(r.restOfCallbackMeanMs).toBe(1);
  });

  it('leaves out frames not drawn yet, and times after the page not measured, and counts over the phase’s intervals', () => {
    const times = new FrameTimes();
    times.addFrame(new Float64Array(STAMPS), reading(NaN));
    times.addFrame(new Float64Array(STAMPS), reading(7.6, NaN, 1));
    times.addFrame(new Float64Array(STAMPS), reading(3, NaN, NaN, true));
    // A frame past the phase's last timestamp: it begins no interval, so it is not counted.
    times.addFrame(new Float64Array(STAMPS), reading(50, NaN, 9, true));
    const r = summarisePhase('pan', [0, 16, 32, 48], [], [], [], times);
    expect(r.frames).toBe(3);
    expect(r.parts.every((p) => p.meanMs === 0 && p.slowFrames === 0)).toBe(true);
    expect([
      r.afterPageFrames,
      r.afterPageMeanMs,
      r.afterPageSlowFrames,
      r.afterPageCutShort,
      r.lateStartMeanMs,
    ]).toEqual([2, 5.3, 1, 1, 1]);
  });

  it('says which share of each frame over 25 ms took 8 ms or more', () => {
    const times = new FrameTimes();
    const quick = [0, 0, 0.5, 0, 0, 0, 0.5, 0];
    times.addFrame(stampsOf(0, quick), reading(2, 1.5)); // 16 ms
    times.addFrame(stampsOf(16, [0, 0, 1, 0, 0, 0, 8, 0]), reading(2, 9.5)); // 30 ms: page work 9
    times.addFrame(stampsOf(46, quick), reading(14, 1, 0, true)); // 30 ms: after the page, cut short
    times.addFrame(stampsOf(76, quick), reading(2, 1)); // 30 ms: none of them
    times.addFrame(stampsOf(106, quick), reading(2, 10)); // 30 ms: the rest of the callback, 9
    times.addFrame(stampsOf(136, quick), reading(2, 1)); // the last timestamp: no interval
    const r = summarisePhase('tracks', [0, 16, 46, 76, 106, 136], [], [], [], times);
    expect(r.slowFrames).toBe(4);
    expect(r.slowShares).toEqual({ frames: 4, page: 1, restOfCallback: 1, afterPage: 1, cutShort: 1, neither: 1 });
    expect(r.restOfCallbackSlowFrames).toBe(1);
  });

  /** A window whose messages come a moment later, as a browser's do. */
  function fakeWindow() {
    const listeners = new Set<(e: MessageEvent) => void>();
    const win = {
      postMessage: (data: unknown) => {
        setTimeout(() => listeners.forEach((l) => l({ data, source: win } as unknown as MessageEvent)), 0);
      },
      addEventListener: (_: 'message', l: (e: MessageEvent) => void) => listeners.add(l),
      removeEventListener: (_: 'message', l: (e: MessageEvent) => void) => listeners.delete(l),
      /** A message from somewhere else, as another frame or a script would send. */
      foreign: (data: unknown) => listeners.forEach((l) => l({ data, source: null } as unknown as MessageEvent)),
      listeners,
    };
    return win;
  }

  it('times the browser’s work after the page by a message posted to the window as the frame ends', async () => {
    let now = 0;
    const win = fakeWindow();
    const probe = new AfterPageProbe(win, () => now);
    try {
      now = 1000.5;
      probe.frameStarted(1000);
      now = 1004;
      probe.frameEnded();
      expect(probe.callbackMs).toBe(3.5);
      expect(probe.afterPageMs).toBeNaN();
      // Another window's message, or one that is not the probe's, changes nothing.
      win.foreign({ collabgodAfterPageProbe: 1 });
      expect(probe.afterPageMs).toBeNaN();
      now = 1009;
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(probe.afterPageMs).toBe(5);
      expect(probe.afterPageCutShort).toBe(false);
      expect(probe.lateStartMs).toBe(0.5);
      // The next frame begins before its message comes: the gap is taken up to then, marked
      // cut short, and the message, when it comes, changes nothing.
      now = 1016;
      probe.frameStarted(1016);
      now = 1020;
      probe.frameEnded();
      expect(probe.afterPageMs).toBeNaN();
      now = 1032;
      probe.frameStarted(1032);
      expect(probe.afterPageMs).toBe(12);
      expect(probe.afterPageCutShort).toBe(true);
      expect(probe.lateStartMs).toBe(0);
      now = 1040;
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(probe.afterPageMs).toBe(12);
    } finally {
      probe.close();
    }
    expect(win.listeners.size).toBe(0);
  });
});

describe('the camera script', () => {
  const bounds: Bounds = { endTick: 960 * 4 * 128, tracks: 16, width: 1200, height: 640 };
  const fit = fitAll(bounds);

  it('stays still in the still, relayout and still again phases', () => {
    expect(phaseCamera('still', 0.5, fit, bounds)).toBe(fit);
    expect(phaseCamera('relayout', 0.3, fit, bounds)).toBe(fit);
    expect(phaseCamera('still again', 0.7, fit, bounds)).toBe(fit);
  });

  it('runs still again last, as long as still, after every other phase', () => {
    expect(fullPlan.map((p) => p.name)).toEqual(['still', 'pan', 'zoom', 'tracks', 'relayout', 'still again']);
    expect(fullPlan[fullPlan.length - 1]?.seconds).toBe(fullPlan[0]?.seconds);
  });

  it('starts and ends every phase where it began', () => {
    for (const p of fullPlan) {
      for (const t of [0, 1]) {
        const c = phaseCamera(p.name, t, fit, bounds);
        expect(c.ticksPerPx).toBeCloseTo(fit.ticksPerPx, 6);
        expect(c.trackHeight).toBeCloseTo(fit.trackHeight, 6);
        expect(c.originTick).toBeCloseTo(fit.originTick, 3);
      }
    }
  });

  it('zooms in to about two bars, and makes tracks four times as tall, halfway through', () => {
    const deepest = phaseCamera('zoom', 0.5, fit, bounds);
    expect(deepest.ticksPerPx * bounds.width).toBeCloseTo(2 * 3840, 0);
    expect(phaseCamera('tracks', 0.5, fit, bounds).trackHeight).toBeCloseTo(fit.trackHeight * 4, 6);
  });

  it('pans only a little, so the clips stay on screen', () => {
    for (let t = 0; t <= 1; t += 0.05) {
      const c = phaseCamera('pan', t, fit, bounds);
      expect(Math.abs(c.originTick - fit.originTick)).toBeLessThanOrEqual(0.08 * bounds.width * fit.ticksPerPx + 1e-6);
    }
  });
});

describe('a run', () => {
  function target(loadingFrames = 0) {
    const bounds: Bounds = { endTick: 960 * 4 * 64, tracks: 16, width: 1000, height: 600 };
    let camera: Camera = fitAll(bounds);
    let loading = loadingFrames;
    const relayouts: number[] = [];
    let frame = 0;
    // As a timeline counts: 25 calls and 1 KB a frame, and on frames that lay clips out
    // again (one in ten here), 2 more calls and 100 KB more, and a label read back.
    const counts = { calls: 0, uploadBytes: 0, relayouts: 0, labelClears: 0, fontClears: 0, readbacks: 0 };
    let counted = -1;
    // The last draw's stamps: frame layout 1 ms, labels 0.2, lists 0.3, the rest 0.5, and
    // the clips 0.5, or 4 ms on frames that lay clips out again, which take 2 ms to.
    const stamps = new Float64Array(STAMPS);
    const parts = (relayout: boolean): number[] => [relayout ? 2 : 0, 0, 1, 0.2, 0.3, 0, relayout ? 4 : 0.5, 0.5];
    const rounds: number[] = [];
    const t: BenchmarkTarget = {
      setCamera: (c) => (camera = c),
      fit: () => (camera = fitAll(bounds)),
      get currentCamera() {
        return camera;
      },
      bounds: () => bounds,
      relayoutNextFrame: () => relayouts.push(frame),
      clipsOnScreen: () => 1000,
      lastDrawMs: () => 0.7,
      loading: () => Math.max(0, loading--),
      counters: () => {
        // Each frame drawn since the last call adds its own.
        for (; counted < frame; counted++) {
          const relayout = (counted + 1) % 10 === 0;
          counts.calls += relayout ? 27 : 25;
          counts.uploadBytes += relayout ? 1024 + 102_400 : 1024;
          counts.relayouts += relayout ? 1 : 0;
          counts.readbacks += relayout ? 1 : 0;
        }
        return { ...counts };
      },
      frameStamps: () => {
        let at = 1000 + frame * 16;
        stamps[Stamp.start] = at;
        parts(frame > 0 && frame % 10 === 0).forEach((ms, i) => (stamps[i + 1] = at += ms));
        return stamps;
      },
      // After the page 9 ms on one frame in twenty, 2 otherwise; the callback half a
      // millisecond late, and 1 ms more than the draw.
      afterPage: () => {
        const relayout = frame > 0 && frame % 10 === 0;
        return {
          afterPageMs: frame % 20 === 0 ? 9 : 2,
          afterPageCutShort: false,
          lateStartMs: 0.5,
          callbackMs: (relayout ? 8 : 2.5) + 1,
        };
      },
      glRoundTripMicros: (calls) => {
        rounds.push(frame);
        expect(calls).toBe(1000);
        return 48.25;
      },
    };
    return { t, relayouts, rounds, tick: () => (frame += 1) };
  }

  /** Drives a run at a steady rate until it ends; returns the frames it took. */
  function drive(run: BenchmarkRun, msPerFrame: number, tick: () => void): number {
    let t = 1000;
    let frames = 0;
    while (run.frame(t) && frames < 100_000) {
      tick();
      t += msPerFrame;
      frames += 1;
    }
    return frames;
  }

  it('runs every phase for its time, by the frames’ timestamps, and reports each', () => {
    const { t, relayouts, tick } = target();
    const run = new BenchmarkRun(t, quickPlan);
    drive(run, 1000 / 60, tick);
    expect(run.done).toBe(true);
    expect(run.phases.map((p) => p.name)).toEqual(['still', 'pan', 'zoom', 'tracks', 'relayout', 'still again']);
    for (const p of run.phases) {
      expect(p.frames).toBeGreaterThanOrEqual(58);
      expect(p.frames).toBeLessThanOrEqual(61);
      expect(p.holds60).toBe(true);
      expect(p.drawMedianMs).toBe(1);
    }
    expect(relayouts.length).toBeGreaterThanOrEqual(59);
  });

  it('reports what each phase asked of WebGL, frame by frame', () => {
    const { t, tick } = target();
    const run = new BenchmarkRun(t, quickPlan);
    drive(run, 1000 / 60, tick);
    for (const p of run.phases) {
      expect(p.glCallsMedian).toBe(25);
      expect(p.glCallsMax).toBe(27);
      expect(p.uploadBytesMedian).toBe(1024);
      // One frame in ten laid every clip out again.
      expect(p.relayouts).toBeGreaterThanOrEqual(5);
      expect(p.relayouts).toBeLessThanOrEqual(7);
      // Every frame drawn in the phase, the one after its last timestamp included.
      expect(p.uploadBytesTotal - p.relayouts * 102_400).toBe((p.frames + 1) * 1024);
      expect(p.labelClears).toBe(0);
      expect(p.fontClears).toBe(0);
    }
    expect(
      formatReport({
        clips: 1,
        tracks: 1,
        missing: 0,
        peaksOffThread: true,
        gpu: 'x',
        glRoundTripMicros: undefined,
        firstVertex: true,
        canvas: undefined,
        phases: run.phases,
        holds60: true,
      }),
    ).toMatch(
      /WebGL calls a frame p50 25 \/ max 27, uploaded p50 1\.0 KB a frame and [\d.]+ KB in all, \d relayouts, 0 label clears \(0 for fonts\)/,
    );
  });

  it('takes the same time whatever the frame rate, and judges a slow one', () => {
    const { t, tick } = target();
    const run = new BenchmarkRun(t, quickPlan);
    const frames = drive(run, 1000 / 30, tick);
    // Six phases of a second, and half a second or a little more of settling before each still phase.
    expect(frames).toBeGreaterThan(205);
    expect(frames).toBeLessThan(225);
    expect(run.phases.every((p) => !p.holds60)).toBe(true);
    const report = formatReport({
      clips: 1000,
      tracks: 16,
      missing: 20,
      peaksOffThread: true,
      gpu: 'ANGLE (Fake GPU)',
      glRoundTripMicros: run.glRoundTripMicros,
      firstVertex: true,
      canvas: undefined,
      phases: run.phases,
      holds60: false,
    });
    expect(report).toContain('did NOT hold 60 fps');
    expect(report).toContain('misses');
    expect(report).toContain('Drawn by ANGLE (Fake GPU)');
  });

  it('waits for the peaks before it starts timing, but not for ever', () => {
    const { t, tick } = target(10);
    const run = new BenchmarkRun(t, quickPlan);
    expect(run.phaseName).toBe('waiting');
    for (let i = 0; i < 5; i++) run.frame(1000 + i * 16);
    expect(run.phaseName).toBe('waiting');
    drive(run, 16, tick);
    expect(run.phases).toHaveLength(6);

    const stuck = target(Number.POSITIVE_INFINITY);
    const patient = new BenchmarkRun(stuck.t, quickPlan, 100);
    drive(patient, 16, stuck.tick);
    expect(patient.phases).toHaveLength(6);
  });

  it('reports where each phase’s frames went: page work in parts, and the time after the page', () => {
    const { t, tick } = target();
    const run = new BenchmarkRun(t, quickPlan);
    drive(run, 1000 / 60, tick);
    for (const p of run.phases) {
      expect(p.parts.map((part) => part.name)).toEqual([...pageParts]);
      const part = (name: string) => p.parts.find((x) => x.name === name);
      // Means over the phase, to 0.1 ms: one frame in ten lays out in 2 ms and draws clips in 4.
      expect(part('layout')?.meanMs).toBe(0.2);
      expect(part('upload')?.meanMs).toBe(0);
      expect(part('frame layout')?.meanMs).toBe(1);
      expect(part('labels')?.meanMs).toBe(0.2);
      expect(part('lists')?.meanMs).toBe(0.3);
      expect(part('clips')?.meanMs).toBeGreaterThanOrEqual(0.8);
      expect(part('clips')?.meanMs).toBeLessThanOrEqual(0.9);
      expect(part('rest')?.meanMs).toBe(0.5);
      // Frames at 3 ms or more: only the clips, on the frames that laid out again.
      expect(part('clips')?.slowFrames).toBe(p.relayouts);
      expect(p.parts.filter((x) => x.name !== 'clips').every((x) => x.slowFrames === 0)).toBe(true);
      expect(p.readbacks).toBe(p.relayouts);
      // Every frame measured; 9 ms on one in twenty.
      expect(p.afterPageFrames).toBe(p.frames);
      expect(p.afterPageCutShort).toBe(0);
      expect(p.afterPageSlowFrames).toBeGreaterThanOrEqual(2);
      expect(p.afterPageSlowFrames).toBeLessThanOrEqual(4);
      expect(p.afterPageMeanMs).toBeGreaterThanOrEqual(2.2);
      expect(p.afterPageMeanMs).toBeLessThanOrEqual(2.5);
      expect(p.lateStartMeanMs).toBe(0.5);
      // The callback is 1 ms more than the draw in every frame.
      expect(p.restOfCallbackMeanMs).toBe(1);
      expect(p.restOfCallbackSlowFrames).toBe(0);
      // A steady 60 fps: no frame over 25 ms.
      expect(p.slowShares).toEqual({ frames: 0, page: 0, restOfCallback: 0, afterPage: 0, cutShort: 0, neither: 0 });
    }
    const report = formatReport({
      clips: 1000,
      tracks: 16,
      missing: 20,
      peaksOffThread: true,
      gpu: 'x',
      glRoundTripMicros: run.glRoundTripMicros,
      firstVertex: true,
      canvas: { cssWidth: 1512, cssHeight: 945, deviceWidth: 3024, deviceHeight: 1890, pixelRatio: 2 },
      phases: run.phases,
      holds60: true,
    });
    const lines = report.split('\n');
    expect(lines[3]).toBe('Canvas 1512 x 945 CSS px, 3024 x 1890 device px at ratio 2');
    expect(lines[4]).toBe(
      "WebGL round trip 48 microseconds a call: tens of microseconds or more means WebGL runs in another process (the GPU process), about 1 in the page's own",
    );
    expect(lines[5]).toBe('Flat outputs taken from the first vertex: yes');
    // Each phase's first line as before, padded to 8, then three more, indented, with where the time went.
    const still = lines.findIndex((l) => l.startsWith('  still    holds'));
    expect(lines[still + 1]).toMatch(
      /^ {4}page work mean layout 0\.2, upload 0\.0, frame layout 1\.0, labels 0\.2, lists 0\.3, clear 0\.0, clips 0\.\d, rest 0\.5 ms; at 3 ms or more: \d in clips; \d label readbacks$/,
    );
    expect(lines[still + 2]).toMatch(
      /^ {4}after the page mean 2\.\d ms in \d+ frames, \d at 8 ms or more, 0 cut short by the next frame; rest of the callback mean 1\.0 ms, 0 at 3 ms or more; late start mean 0\.5 ms$/,
    );
    expect(lines[still + 3]).toBe('    over 25 ms: none');
    expect(lines.some((l) => l.startsWith('  relayout holds'))).toBe(true);
    expect(lines.some((l) => l.startsWith('  still again holds'))).toBe(true);
  });

  it('says a round trip too quick for the clock was under its share of a millisecond', () => {
    const report = (glRoundTripMicros: number | undefined): string =>
      formatReport({
        clips: 1,
        tracks: 1,
        missing: 0,
        peaksOffThread: true,
        gpu: 'x',
        glRoundTripMicros,
        firstVertex: true,
        canvas: undefined,
        phases: [],
        holds60: false,
      });
    expect(report(0)).toContain(
      'WebGL round trip under 1 microsecond a call (1000 took less than a tick of the clock): tens',
    );
    // WebView2's clock has fractions: a call that took less than one still did not take none.
    expect(report(0.3)).toContain('WebGL round trip under 1 microsecond a call: tens');
    expect(report(19.6)).toContain('WebGL round trip 20 microseconds a call: tens');
    // One is singular, as the maintainer's Mac measured it (#171).
    expect(report(1)).toContain('WebGL round trip 1 microsecond a call: tens');
    expect(report(1.4)).toContain('WebGL round trip 1 microsecond a call: tens');
    expect(report(1.5)).toContain('WebGL round trip 2 microseconds a call: tens');
    expect(report(0.5)).toContain('WebGL round trip 1 microsecond a call: tens');
    expect(report(undefined)).toContain('WebGL round trip not measured');
    expect(report(undefined)).toContain('Canvas size not known');
  });

  it('says whether flat outputs came from the first vertex, on a line of its own after the round trip', () => {
    const report = (firstVertex: boolean | undefined): string[] =>
      formatReport({
        clips: 1,
        tracks: 1,
        missing: 0,
        peaksOffThread: true,
        gpu: 'x',
        glRoundTripMicros: 1,
        firstVertex,
        canvas: undefined,
        phases: [],
        holds60: false,
      }).split('\n');
    for (const value of [true, false, undefined]) {
      expect(report(value)[4]).toMatch(/^WebGL round trip /);
      expect(report(value)).toHaveLength(6);
    }
    expect(report(true)[5]).toBe('Flat outputs taken from the first vertex: yes');
    expect(report(false)[5]).toBe(
      'Flat outputs taken from the first vertex: no, WEBGL_provoking_vertex is missing; in WebKit 613.2 to 614 (Safari 15.5 to 16.3) every clip, name and mark draw then waits for the GPU',
    );
    expect(report(undefined)[5]).toBe(
      'Flat outputs taken from the first vertex: not known, the timeline was not drawn',
    );
  });

  it('measures WebGL’s round trip once, in a frame of its own before any phase', () => {
    const { t, rounds, tick } = target();
    const run = new BenchmarkRun(t, quickPlan);
    expect(run.frame(1000)).toBe(true);
    expect(rounds).toEqual([0]);
    expect(run.phaseName).toBe('waiting');
    tick();
    run.frame(1016);
    expect(run.phaseName).toBe('still');
    drive(run, 16, tick);
    expect(rounds).toEqual([0]);
    expect(run.glRoundTripMicros).toBe(48.3);
  });

  it('starts both still phases laid out, uploaded and idle, so they do the same work', () => {
    // As the timeline does: clips are laid out again when something changed, in the draw or
    // in `fit`; peaks come from a worker between frames, the last of them as the wait ends.
    const bounds: Bounds = { endTick: 960 * 4 * 64, tracks: 16, width: 1000, height: 600 };
    let camera: Camera = fitAll(bounds);
    let peaksToCome = 3;
    let dirty = true;
    let frame = 0;
    const counts = { calls: 0, uploadBytes: 0, relayouts: 0, labelClears: 0, fontClears: 0, readbacks: 0 };
    const stamps = new Float64Array(STAMPS);
    const layOut = (): void => {
      if (!dirty) return;
      dirty = false;
      counts.relayouts += 1;
      counts.calls += 2;
      counts.uploadBytes += 102_400;
    };
    const t: BenchmarkTarget = {
      setCamera: (c) => (camera = c),
      fit: () => {
        layOut();
        camera = fitAll(bounds);
      },
      get currentCamera() {
        return camera;
      },
      bounds: () => bounds,
      relayoutNextFrame: () => (dirty = true),
      clipsOnScreen: () => 1000,
      lastDrawMs: () => 1,
      loading: () => peaksToCome,
      counters: () => ({ ...counts }),
      frameStamps: () => stamps,
    };
    const draw = (): void => {
      frame += 1;
      stamps.fill(1000 + frame * 16);
      layOut();
      counts.calls += 25;
      counts.uploadBytes += 1024;
      // A peak arrives after the draw.
      if (peaksToCome > 0) {
        peaksToCome -= 1;
        dirty = true;
      }
    };
    const run = new BenchmarkRun(t, quickPlan);
    drive(run, 1000 / 60, draw);
    const still = run.phases.find((p) => p.name === 'still');
    const again = run.phases.find((p) => p.name === 'still again');
    expect(still).toBeDefined();
    expect(again).toBeDefined();
    for (const p of [still, again]) {
      expect(p?.relayouts).toBe(0);
      expect(p?.uploadBytesMedian).toBe(1024);
      expect(p?.uploadBytesTotal).toBe(((p?.frames ?? 0) + 1) * 1024);
      expect([p?.glCallsMedian, p?.glCallsMax]).toEqual([25, 25]);
    }
    // `relayout` laid out every frame, and the frames just after it were not judged.
    expect(run.phases.find((p) => p.name === 'relayout')?.relayouts).toBeGreaterThan(50);
  });

  it('judges a still phase even if its frames never stop laying out, after a while', () => {
    const { t, tick } = target();
    const always: BenchmarkTarget = {
      ...t,
      get currentCamera() {
        return t.currentCamera;
      },
      // Every frame lays out again.
      counters: (() => {
        let relayouts = 0;
        return () => ({ ...t.counters(), relayouts: (relayouts += 1) });
      })(),
    };
    const run = new BenchmarkRun(always, quickPlan);
    const frames = drive(run, 1000 / 60, tick);
    expect(run.phases).toHaveLength(6);
    // Six phases of a second, and two of settling for at most two seconds each.
    expect(frames).toBeGreaterThan(590);
    expect(frames).toBeLessThan(610);
  });

  it('puts the camera back where every clip shows when it ends', () => {
    const { t, tick } = target();
    const run = new BenchmarkRun(t, quickPlan);
    drive(run, 16, tick);
    expect(t.currentCamera).toEqual(fitAll(t.bounds()));
    expect(run.frame(99_999)).toBe(false);
  });
});
