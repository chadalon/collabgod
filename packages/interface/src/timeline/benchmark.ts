// SPDX-License-Identifier: GPL-3.0-or-later
//
// The timeline's 60 fps check (UX-2, #31): a session of 1,000 clips on 16 tracks with
// made-up audio, then a scripted run of phases, each timed frame by frame. A phase
// holds 60 fps if it averages at least 57 frames a second and fewer than 1% of its
// frames take over 25 ms (a frame shown twice at 60 Hz), the rule the webview-ui spike
// used.
//
// Every timing is rounded to whole milliseconds before it is compared or reported,
// because WebKit gives `performance.now()` and frame timestamps in whole milliseconds
// (webview-ui finding 14): a fraction from WebView2 would compare unlike with unlike.
//
// The check is judged on the maintainers' machines only. CI runners draw in software,
// so the self-check runs a short version there and logs it, and never fails on it (#20).

import { type Operation, Session, trackPositionAt } from '@collabgod/session';
import { type Bounds, type Camera, clampCamera, zoomTime, zoomTracks } from './camera';
import { GeneratedSamples, type GeneratedKind, generatedKinds, madeUpHash, random } from './generated';
import type { DrawCounters } from './renderer';

export interface BenchmarkSessionOptions {
  readonly clips?: number;
  readonly tracks?: number;
  /** Every this many clips refers to a sample that is on no machine, drawn as a placeholder. */
  readonly missingEvery?: number;
  readonly seed?: number;
}

const trackNames: Record<GeneratedKind, string> = {
  drums: 'Drums',
  bass: 'Bass',
  pad: 'Keys',
  percussion: 'Percussion',
  vocal: 'Vocals',
};

/** A session for the benchmark, the same every run. Its samples are added to `samples`. */
export function benchmarkSession(samples: GeneratedSamples, options: BenchmarkSessionOptions = {}): Session {
  const clipCount = options.clips ?? 1000;
  const trackCount = options.tracks ?? 16;
  const missingEvery = options.missingEvery ?? 50;
  const next = random(options.seed ?? 1);
  const session = Session.empty('benchmark');
  const author = 'benchmark';
  let op = 0;
  const apply = (change: Operation['change']): void => {
    const result = session.apply({ id: `benchmark:${op++}`, author, change });
    if (!result.applied) throw new Error(`the benchmark session refused ${change.type}: ${result.reason}`);
  };

  const beat = 960;
  const tempo = 120;
  const perKind = 6;
  const refs = new Map<GeneratedKind, { fileHash: string; name: string; seconds: number }[]>();
  let seed = 1000 * (options.seed ?? 1);
  for (const kind of generatedKinds) {
    const list = [];
    for (let i = 0; i < perKind; i++) {
      const seconds = 4 + Math.floor(next() * 5);
      list.push({ ...samples.add({ kind, seed: seed++, seconds, sampleRate: 44100, tempo }), seconds });
    }
    refs.set(kind, list);
  }

  for (let t = 0; t < trackCount; t++) {
    const kind = generatedKinds[t % generatedKinds.length] ?? 'drums';
    const id = `track-${t}`;
    apply({
      type: 'track.add',
      track: {
        id,
        name: `${trackNames[kind]} ${Math.floor(t / generatedKinds.length) + 1}`,
        position: trackPositionAt(session, t),
      },
    });
  }

  for (let c = 0; c < clipCount; c++) {
    const row = c % trackCount;
    const kind = generatedKinds[row % generatedKinds.length] ?? 'drums';
    const list = refs.get(kind) ?? [];
    const pick = list[Math.floor(next() * list.length)] ?? list[0];
    if (pick === undefined) continue;
    const trackId = `track-${row}`;
    const existing = session.clipsOnTrack(trackId);
    const last = existing[existing.length - 1];
    const gap = next() < 0.3 ? beat * 4 * Math.floor(next() * 2 + 1) : 0;
    const start = last === undefined ? beat * 4 * Math.floor(next() * 4) : last.start + last.length + gap;
    const beats = 4 * (1 + Math.floor(next() * 2));
    const length = beat * beats;
    const sample =
      missingEvery > 0 && c % missingEvery === missingEvery - 1
        ? { fileHash: madeUpHash(900_000 + c), name: `Missing ${String(c).padStart(4, '0')}.wav` }
        : { fileHash: pick.fileHash, name: pick.name };
    const fade = next() < 0.25 ? beat : 0;
    apply({
      type: 'clip.add',
      clip: {
        id: `clip-${c}`,
        trackId,
        start,
        length,
        offset: Math.max(0, Math.min(pick.seconds - beats * 0.5, Math.floor(next() * 4) * 0.5)),
        gain: -Math.floor(next() * 7),
        fadeIn: fade,
        fadeOut: next() < 0.25 ? beat * 2 : 0,
        fadeInCurve: 0,
        fadeOutCurve: 0,
        sample,
      },
    });
  }
  return session;
}

// ---------------------------------------------------------------------------- phases

export type PhaseName = 'still' | 'pan' | 'zoom' | 'tracks' | 'relayout';

export interface PhasePlan {
  readonly name: PhaseName;
  readonly seconds: number;
  readonly what: string;
}

export const fullPlan: readonly PhasePlan[] = [
  { name: 'still', seconds: 4, what: 'every clip on screen, the camera still' },
  { name: 'pan', seconds: 6, what: 'every clip on screen, panning to and fro' },
  { name: 'zoom', seconds: 6, what: 'zooming from every clip into two bars and back' },
  { name: 'tracks', seconds: 4, what: 'track height growing to four times and back' },
  { name: 'relayout', seconds: 4, what: 'every clip on screen, all laid out and uploaded again every frame' },
];

/** The same phases, a second each: for CI's self-check, where the result is only logged. */
export const quickPlan: readonly PhasePlan[] = fullPlan.map((p) => ({ ...p, seconds: 1 }));

/** Where the camera is `t` (0 to 1) of the way through a phase, starting from `fit`. */
export function phaseCamera(name: PhaseName, t: number, fit: Camera, bounds: Bounds): Camera {
  const there = 1 - Math.abs(1 - 2 * t); // 0, up to 1 halfway, back to 0
  switch (name) {
    case 'still':
    case 'relayout':
      return fit;
    case 'pan': {
      // A small sway, so every clip stays on screen or nearly.
      const sway = 0.04 * bounds.width * fit.ticksPerPx;
      return { ...fit, originTick: Math.max(0, fit.originTick + sway * (1 - Math.cos(2 * Math.PI * t))) };
    }
    case 'zoom': {
      const deepest = (2 * 4 * 960) / Math.max(1, bounds.width); // two bars of 4/4 across the width
      const factor = (fit.ticksPerPx / deepest) ** there;
      return zoomTime(fit, factor, bounds.width / 2, bounds);
    }
    case 'tracks':
      return zoomTracks(fit, 4 ** there, 0, bounds);
  }
}

// ---------------------------------------------------------------------------- results

export interface PhaseResult {
  readonly name: PhaseName;
  readonly frames: number;
  readonly fps: number;
  /** Frame intervals in whole milliseconds. */
  readonly intervalMedianMs: number;
  readonly intervalP95Ms: number;
  readonly intervalMaxMs: number;
  /** Frames whose interval was over 25 ms. */
  readonly slowFrames: number;
  /** The page's own work per frame, laying out and drawing, in whole milliseconds. */
  readonly drawMedianMs: number;
  readonly drawP95Ms: number;
  readonly clipsOnScreenMin: number;
  readonly clipsOnScreenMax: number;
  /**
   * What the frames asked of WebGL (#171): calls a frame at the median and the most, bytes
   * uploaded a frame at the median and in all, and over the whole phase, how many times
   * every clip was laid out again and the label texture cleared, and of those clears, how
   * many because a font had arrived.
   */
  readonly glCallsMedian: number;
  readonly glCallsMax: number;
  readonly uploadBytesMedian: number;
  readonly uploadBytesTotal: number;
  readonly relayouts: number;
  readonly labelClears: number;
  readonly fontClears: number;
  readonly holds60: boolean;
}

export interface BenchmarkReport {
  readonly clips: number;
  readonly tracks: number;
  readonly missing: number;
  /** Whether waveform peaks were built off the main thread. */
  readonly peaksOffThread: boolean;
  /** The GPU that drew it, as the web view names it: WebKit says only "Apple GPU". */
  readonly gpu: string;
  readonly phases: readonly PhaseResult[];
  /** Every phase held 60 fps. */
  readonly holds60: boolean;
}

/** What one frame asked of WebGL: the difference between the counters after it and before it. */
export type FrameCounters = Readonly<DrawCounters>;

/**
 * One phase's numbers from what was measured: frame timestamps, draw times, clips on screen
 * and what each frame asked of WebGL, one per frame.
 */
export function summarisePhase(
  name: PhaseName,
  timestamps: readonly number[],
  drawMs: readonly number[],
  onScreen: readonly number[],
  counters: readonly FrameCounters[] = [],
): PhaseResult {
  const whole = (v: number): number => Math.round(v);
  const intervals: number[] = [];
  for (let i = 1; i < timestamps.length; i++) intervals.push(whole((timestamps[i] ?? 0) - (timestamps[i - 1] ?? 0)));
  const spanMs = whole((timestamps[timestamps.length - 1] ?? 0) - (timestamps[0] ?? 0));
  const frames = intervals.length;
  const fps = spanMs > 0 ? Math.round((frames * 1000 * 10) / spanMs) / 10 : 0;
  const slowFrames = intervals.filter((ms) => ms > 25).length;
  const draws = drawMs.map(whole);
  const calls = counters.map((c) => c.calls);
  const uploads = counters.map((c) => c.uploadBytes);
  const sum = (key: keyof DrawCounters): number => counters.reduce((total, c) => total + c[key], 0);
  return {
    name,
    frames,
    fps,
    intervalMedianMs: quantile(intervals, 0.5),
    intervalP95Ms: quantile(intervals, 0.95),
    intervalMaxMs: intervals.length === 0 ? 0 : Math.max(...intervals),
    slowFrames,
    drawMedianMs: quantile(draws, 0.5),
    drawP95Ms: quantile(draws, 0.95),
    clipsOnScreenMin: onScreen.length === 0 ? 0 : Math.min(...onScreen),
    clipsOnScreenMax: onScreen.length === 0 ? 0 : Math.max(...onScreen),
    glCallsMedian: quantile(calls, 0.5),
    glCallsMax: calls.length === 0 ? 0 : Math.max(...calls),
    uploadBytesMedian: quantile(uploads, 0.5),
    uploadBytesTotal: sum('uploadBytes'),
    relayouts: sum('relayouts'),
    labelClears: sum('labelClears'),
    fontClears: sum('fontClears'),
    holds60: frames > 0 && fps >= 57 && slowFrames < frames * 0.01,
  };
}

function difference(after: DrawCounters, before: DrawCounters): FrameCounters {
  return {
    calls: after.calls - before.calls,
    uploadBytes: after.uploadBytes - before.uploadBytes,
    relayouts: after.relayouts - before.relayouts,
    labelClears: after.labelClears - before.labelClears,
    fontClears: after.fontClears - before.fontClears,
  };
}

function quantile(values: readonly number[], q: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))] ?? 0;
}

/** The report as lines for the diagnostics panel and the log. */
export function formatReport(report: BenchmarkReport): string {
  const lines = [
    `Timeline benchmark: ${report.holds60 ? 'held 60 fps in every phase' : 'did NOT hold 60 fps in every phase'}`,
    `${report.clips} clips on ${report.tracks} tracks, ${report.missing} missing; peaks built ${report.peaksOffThread ? 'in a worker' : 'on the main thread'}`,
    `Drawn by ${report.gpu}`,
  ];
  for (const p of report.phases) {
    lines.push(
      `  ${p.name.padEnd(8)} ${p.holds60 ? 'holds ' : 'misses'}  ${p.fps.toFixed(1)} fps, frame p50 ${p.intervalMedianMs} / p95 ${p.intervalP95Ms} / max ${p.intervalMaxMs} ms, ${p.slowFrames} of ${p.frames} over 25 ms, page work p50 ${p.drawMedianMs} / p95 ${p.drawP95Ms} ms, ${p.clipsOnScreenMin} to ${p.clipsOnScreenMax} clips on screen; WebGL calls a frame p50 ${p.glCallsMedian} / max ${p.glCallsMax}, uploaded p50 ${kb(p.uploadBytesMedian)} a frame and ${kb(p.uploadBytesTotal)} in all, ${p.relayouts} relayouts, ${p.labelClears} label clears (${p.fontClears} for fonts)`,
    );
  }
  return lines.join('\n');
}

/** Bytes as kilobytes, one decimal. */
function kb(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

// ---------------------------------------------------------------------------- running it

/** What the benchmark drives. The timeline itself, or a fake in tests. */
export interface BenchmarkTarget {
  setCamera(camera: Camera): void;
  fit(): void;
  readonly currentCamera: Camera;
  bounds(): Bounds;
  relayoutNextFrame(): void;
  clipsOnScreen(): number;
  /** Milliseconds the last draw took. */
  lastDrawMs(): number;
  /** Clips still waiting for their peaks. */
  loading(): number;
  /** What drawing has asked of WebGL so far; the run takes the difference each frame. */
  counters(): DrawCounters;
}

/**
 * Runs a plan, one call to `frame` per drawn frame, before the frame is drawn. Timing
 * comes from the frames' own timestamps, never from counting them (webview-ui finding 6).
 */
export class BenchmarkRun {
  private phase = -1;
  private phaseStart = 0;
  private fitCamera: Camera | undefined;
  private timestamps: number[] = [];
  private draws: number[] = [];
  private onScreen: number[] = [];
  private frameCounters: FrameCounters[] = [];
  private lastCounters: DrawCounters | undefined;
  private readonly results: PhaseResult[] = [];
  private waitingSince: number | undefined;
  private finished = false;

  constructor(
    private readonly target: BenchmarkTarget,
    private readonly plan: readonly PhasePlan[] = fullPlan,
    /** How long to wait for peaks before starting anyway. */
    private readonly peakWaitMs = 10_000,
  ) {}

  get done(): boolean {
    return this.finished;
  }

  get phaseName(): PhaseName | 'waiting' | 'done' {
    if (this.finished) return 'done';
    return this.plan[this.phase]?.name ?? 'waiting';
  }

  /** Called with each frame's timestamp before it is drawn. Returns false once the run is over. */
  frame(timestamp: number): boolean {
    if (this.finished) return false;
    const t = this.target;
    // The frame drawn since the last call belongs to the phase that timed it.
    const counters = t.counters();
    if (this.phase >= 0 && this.timestamps.length > 0) {
      this.draws.push(t.lastDrawMs());
      if (this.lastCounters !== undefined) this.frameCounters.push(difference(counters, this.lastCounters));
    }
    this.lastCounters = counters;

    if (this.phase < 0) {
      this.waitingSince ??= timestamp;
      t.fit();
      if (t.loading() > 0 && timestamp - this.waitingSince < this.peakWaitMs) return true;
      this.fitCamera = t.currentCamera;
      this.startPhase(0, timestamp);
    }

    let plan = this.plan[this.phase];
    if (plan === undefined) return this.finish();
    let elapsed = (timestamp - this.phaseStart) / 1000;
    if (elapsed >= plan.seconds) {
      this.results.push(summarisePhase(plan.name, this.timestamps, this.draws, this.onScreen, this.frameCounters));
      this.startPhase(this.phase + 1, timestamp);
      plan = this.plan[this.phase];
      if (plan === undefined) return this.finish();
      elapsed = 0;
    }

    const fit = this.fitCamera ?? t.currentCamera;
    const bounds = t.bounds();
    t.setCamera(clampCamera(phaseCamera(plan.name, Math.min(1, elapsed / plan.seconds), fit, bounds), bounds));
    if (plan.name === 'relayout') t.relayoutNextFrame();
    this.timestamps.push(timestamp);
    this.onScreen.push(t.clipsOnScreen());
    return true;
  }

  /** The phases finished so far. */
  get phases(): readonly PhaseResult[] {
    return this.results;
  }

  private startPhase(index: number, timestamp: number): void {
    this.phase = index;
    this.phaseStart = timestamp;
    this.timestamps = [];
    this.draws = [];
    this.onScreen = [];
    this.frameCounters = [];
  }

  private finish(): boolean {
    this.finished = true;
    if (this.fitCamera !== undefined) this.target.setCamera(this.fitCamera);
    return false;
  }
}
