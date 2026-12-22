// SPDX-License-Identifier: GPL-3.0-or-later
//
// The timeline benchmark without a display: its session, its camera script, how it
// judges a phase (in whole milliseconds), and a run driven by made-up frame timestamps.

import { describe, expect, it } from 'vitest';
import {
  type BenchmarkTarget,
  BenchmarkRun,
  benchmarkSession,
  formatReport,
  fullPlan,
  phaseCamera,
  quickPlan,
  summarisePhase,
} from '../src/timeline/benchmark';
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

describe('the camera script', () => {
  const bounds: Bounds = { endTick: 960 * 4 * 128, tracks: 16, width: 1200, height: 640 };
  const fit = fitAll(bounds);

  it('stays still in the still and relayout phases', () => {
    expect(phaseCamera('still', 0.5, fit, bounds)).toBe(fit);
    expect(phaseCamera('relayout', 0.3, fit, bounds)).toBe(fit);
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
    // again (one in ten here), 2 more calls and 100 KB more.
    const counts = { calls: 0, uploadBytes: 0, relayouts: 0, labelClears: 0, fontClears: 0 };
    let counted = -1;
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
        }
        return { ...counts };
      },
    };
    return { t, relayouts, tick: () => (frame += 1) };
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
    expect(run.phases.map((p) => p.name)).toEqual(['still', 'pan', 'zoom', 'tracks', 'relayout']);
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
    expect(frames).toBeGreaterThan(140);
    expect(frames).toBeLessThan(160);
    expect(run.phases.every((p) => !p.holds60)).toBe(true);
    const report = formatReport({
      clips: 1000,
      tracks: 16,
      missing: 20,
      peaksOffThread: true,
      gpu: 'ANGLE (Fake GPU)',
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
    expect(run.phases).toHaveLength(5);

    const stuck = target(Number.POSITIVE_INFINITY);
    const patient = new BenchmarkRun(stuck.t, quickPlan, 100);
    drive(patient, 16, stuck.tick);
    expect(patient.phases).toHaveLength(5);
  });

  it('puts the camera back where every clip shows when it ends', () => {
    const { t, tick } = target();
    const run = new BenchmarkRun(t, quickPlan);
    drive(run, 16, tick);
    expect(t.currentCamera).toEqual(fitAll(t.bounds()));
    expect(run.frame(99_999)).toBe(false);
  });
});
