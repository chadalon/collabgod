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
// The parts of a frame's page work, and the time after the page, are often well under a
// millisecond, so a median of them would say nothing in WebKit. They are reported as means
// over a phase, to a tenth of a millisecond, which hundreds of frames make meaningful, and
// as counts of frames whose part was at or over a threshold, in whole milliseconds.
// Under a whole-millisecond clock a part reads floor(end) - floor(start): a count at 3 ms
// or more also takes in parts of just over 2 ms that cross a tick, and since 16.7 ms puts a
// frame's start on only about three places within the millisecond, a mean of a part under
// a millisecond can be off by about 0.3 ms. Compare means only when they differ by more.
//
// The check is judged on the maintainers' machines only. CI runners draw in software,
// so the self-check runs a short version there and logs it, and never fails on it (#20).

import { type Operation, Session, trackPositionAt } from '@collabgod/session';
import { type Bounds, type Camera, clampCamera, zoomTime, zoomTracks } from './camera';
import { GeneratedSamples, type GeneratedKind, generatedKinds, madeUpHash, random } from './generated';
import { type DrawCounters, STAMPS } from './renderer';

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

export type PhaseName = 'still' | 'pan' | 'zoom' | 'tracks' | 'relayout' | 'still again';

export interface PhasePlan {
  readonly name: PhaseName;
  readonly seconds: number;
  readonly what: string;
  /**
   * Draw unjudged frames at the phase's first camera first, for `SETTLE_MS` and until a
   * frame lays nothing out (at most `SETTLE_MAX_MS`), so the phase starts laid out, uploaded
   * and idle: the still phases, which judge a camera that does not move.
   */
  readonly settle?: boolean;
}

/** The least time a phase with `settle` waits before it is judged. */
export const SETTLE_MS = 500;
/** The most: past it, the phase is judged even if frames still lay clips out. */
export const SETTLE_MAX_MS = 2000;

export const fullPlan: readonly PhasePlan[] = [
  // Both still phases settle first. Without it, `still` began in the frame that laid out
  // every clip once the last peaks came, and its numbers held that frame; runs before the
  // settle can differ from later ones for that reason alone.
  { name: 'still', seconds: 4, what: 'every clip on screen, the camera still', settle: true },
  { name: 'pan', seconds: 6, what: 'every clip on screen, panning to and fro' },
  { name: 'zoom', seconds: 6, what: 'zooming from every clip into two bars and back' },
  { name: 'tracks', seconds: 4, what: 'track height growing to four times and back' },
  { name: 'relayout', seconds: 4, what: 'every clip on screen, all laid out and uploaded again every frame' },
  // `still` runs first, right after the session is made, while the page's collector and
  // JIT may still be settling. This is the same work at the end, after `relayout`'s garbage,
  // so a difference between the two is the order, not the work. It is judged like every
  // other phase: same work, same rule.
  {
    name: 'still again',
    seconds: 4,
    what: 'as still, at the end: the same work after every other phase',
    settle: true,
  },
];

/** The same phases, a second each: for CI's self-check, where the result is only logged. */
export const quickPlan: readonly PhasePlan[] = fullPlan.map((p) => ({ ...p, seconds: 1 }));

/** Where the camera is `t` (0 to 1) of the way through a phase, starting from `fit`. */
export function phaseCamera(name: PhaseName, t: number, fit: Camera, bounds: Bounds): Camera {
  const there = 1 - Math.abs(1 - 2 * t); // 0, up to 1 halfway, back to 0
  switch (name) {
    case 'still':
    case 'still again':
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

// ---------------------------------------------------------------------------- where frames went

/**
 * The parts of the page's work in a frame, in the order they run: each the time between two
 * of the timeline's stamps (`Stamp` in `renderer.ts`). `layout` is the checks before layout
 * (the pixel ratio and fonts, the camera, the overflow guard), a clear of the label texture
 * when one is due, and every clip laid out again when it is; `upload` sends the clips and
 * names, `frame layout` is `layoutFrame`, `labels` uploads new labels and peaks after reading
 * the label pixels back, `lists` uploads the per-frame lists, `clear` clears the canvas,
 * `clips` draws the lanes and clips, and `rest` the other draws.
 */
export const pageParts = ['layout', 'upload', 'frame layout', 'labels', 'lists', 'clear', 'clips', 'rest'] as const;

export type PagePartName = (typeof pageParts)[number];

export interface PagePart {
  readonly name: PagePartName;
  /** Its mean a frame over the phase's drawn frames, to 0.1 ms. */
  readonly meanMs: number;
  /** Frames in which it took `SLOW_PART_MS` or more, in whole milliseconds. */
  readonly slowFrames: number;
}

/**
 * How many WebGL calls that wait for an answer are timed, as one interval, before the phases.
 * In another process, at about 20 microseconds each, 1,000 take about 20 ms, so WebKit's
 * whole-millisecond clock leaves about 5% error, in a frame that is not judged. In the page's
 * own, as on the maintainer's Mac, they take a millisecond or less.
 */
export const ROUND_TRIP_CALLS = 1000;
/** A part of the page's work, or the rest of the callback, this long or longer, in whole milliseconds, is counted. */
export const SLOW_PART_MS = 3;
/**
 * A share of a frame this long or longer, in whole milliseconds, is counted: the time after
 * the page in any frame, and in a frame over 25 ms, each of its shares. A frame over 25 ms
 * is about 8 ms past its 16.7, so a share this long can account for it.
 */
export const SLOW_SHARE_MS = 8;

/** What the page's frame callback measured of a frame's time outside its own drawing. */
export interface AfterPageReading {
  /** From the end of the frame callback to its probe's message; NaN until measured. */
  readonly afterPageMs: number;
  /** The next frame's callback came before the message, so `afterPageMs` was taken up to it. */
  readonly afterPageCutShort: boolean;
  /** From the frame's timestamp to the start of its callback; NaN as `afterPageMs`. */
  readonly lateStartMs: number;
  /** The whole frame callback, drawing included; NaN until the callback ends. */
  readonly callbackMs: number;
}

/**
 * Where a phase's frames went, one entry a frame in the order drawn, so that entry `k`
 * belongs to the interval from the phase's timestamp `k` to `k + 1`. Not measured is NaN.
 * The arrays grow as the run's own timestamps do; nothing is made per frame beyond that.
 */
export class FrameTimes {
  /** Each frame's parts (`pageParts`), one after another; NaN for a frame not drawn. */
  readonly parts: number[] = [];
  /** Each frame's page work from its stamps; 0 for a frame not drawn. */
  readonly pageMs: number[] = [];
  readonly afterPageMs: number[] = [];
  /** 1 where the time after the page was cut short by the next frame's callback. */
  readonly cutShort: number[] = [];
  readonly lateStartMs: number[] = [];
  /** The frame callback less the page's drawing: the shell's own work in the callback. */
  readonly restOfCallbackMs: number[] = [];
  /** The start stamp last added: the same again means the timeline did not draw since. */
  private lastStart = -1;

  /**
   * One frame: the timeline's stamps after it (`Stamp`) and what the probe read, if there is
   * one. A frame whose stamps have not changed was not drawn (the context lost, or the
   * canvas of size 0): its parts are NaN and its page work 0.
   */
  addFrame(stamps: ArrayLike<number>, reading: AfterPageReading | undefined): void {
    const start = stamps[0] ?? 0;
    const end = stamps[STAMPS - 1] ?? 0;
    const drawn = stamps.length >= STAMPS && end > 0 && start !== this.lastStart;
    if (drawn) this.lastStart = start;
    for (let i = 0; i < pageParts.length; i++) {
      this.parts.push(drawn ? Math.max(0, (stamps[i + 1] ?? 0) - (stamps[i] ?? 0)) : NaN);
    }
    const page = drawn ? Math.max(0, end - start) : 0;
    this.pageMs.push(page);
    this.afterPageMs.push(reading?.afterPageMs ?? NaN);
    this.cutShort.push(reading?.afterPageCutShort === true ? 1 : 0);
    this.lateStartMs.push(reading?.lateStartMs ?? NaN);
    this.restOfCallbackMs.push(Math.max(0, (reading?.callbackMs ?? NaN) - page));
  }
}

/** The mean, to 0.1, of the first `count` finite values, and how many there were. */
function meanOf(values: readonly number[], count: number, stride = 1, offset = 0): { mean: number; n: number } {
  let sum = 0;
  let n = 0;
  for (let k = 0; k < count; k++) {
    const v = values[k * stride + offset] ?? NaN;
    if (Number.isFinite(v)) {
      sum += v;
      n += 1;
    }
  }
  return { mean: n > 0 ? Math.round((sum / n) * 10) / 10 : 0, n };
}

/** How many of the first `count` values are, in whole milliseconds, `ms` or more. */
function countAtLeast(values: readonly number[], count: number, ms: number, stride = 1, offset = 0): number {
  let n = 0;
  for (let k = 0; k < count; k++) if (Math.round(values[k * stride + offset] ?? NaN) >= ms) n += 1;
  return n;
}

/** The probe's key in the messages it posts to its window. */
const PROBE_KEY = 'collabgodAfterPageProbe';

/** What `AfterPageProbe` needs of a window. */
export interface ProbeWindow {
  postMessage(message: unknown, targetOrigin: string): void;
  addEventListener(type: 'message', listener: (e: MessageEvent) => void): void;
  removeEventListener(type: 'message', listener: (e: MessageEvent) => void): void;
}

/**
 * Where the browser's work after the page's goes, while the benchmark runs. As the frame
 * callback ends it posts a message to the window itself, which queues one task and makes no
 * call to another process, in WebKit 615 (`DOMWindow::postMessage`) as in Chromium. That
 * task runs once the browser's rendering update after the callback is done, and after any
 * task queued ahead of it: style, layout, the canvas handed to the compositor (in WebKit 615
 * a wait for the GPU's frame 3 before, `GraphicsContextGLCocoa::prepareForDisplay`, in the
 * page's own process when WebGL runs there, as on the maintainer's Mac) and the layers
 * sent. So the gap from the end of the callback to the message is the rendering update plus
 * any task queued ahead of it. A `MessageChannel` would not do: in WebKit a port's messages
 * are fetched from the network process, a round trip after the update. If the next frame's
 * callback comes first, the gap is taken up to then and marked cut short, so every frame
 * has one and a slow one is not left out, but such a gap may include idle time. Also how
 * late the callback started after the frame's timestamp, and how long the callback took.
 * One listener for a run, added when it starts; a frame allocates only its message.
 */
export class AfterPageProbe implements AfterPageReading {
  private sequence = 0;
  private started = NaN;
  private ended = 0;
  private waiting = false;
  private late = NaN;
  private endedLate = NaN;
  afterPageMs = NaN;
  afterPageCutShort = false;
  lateStartMs = NaN;
  callbackMs = NaN;

  constructor(
    /** The window the page runs in; a fake in tests. */
    private readonly target: ProbeWindow = window,
    private readonly now: () => number = () => performance.now(),
  ) {
    target.addEventListener('message', this.listener);
  }

  /** First thing in a frame callback, with the frame's timestamp. */
  frameStarted(timestamp: number): void {
    const now = this.now();
    if (this.waiting) this.arrived(now, true);
    this.started = now;
    this.late = now - timestamp;
  }

  /** Last thing in a frame callback, once the page's work is done. */
  frameEnded(): void {
    this.afterPageMs = NaN;
    this.afterPageCutShort = false;
    this.lateStartMs = NaN;
    this.sequence += 1;
    this.waiting = true;
    this.endedLate = this.late;
    this.ended = this.now();
    this.callbackMs = this.ended - this.started;
    this.target.postMessage({ [PROBE_KEY]: this.sequence }, '*');
  }

  close(): void {
    this.target.removeEventListener('message', this.listener);
    this.waiting = false;
  }

  private readonly listener = (e: MessageEvent): void => {
    // Only the probe's own message, from this window, for the frame that last ended. One that
    // comes after the next frame began is not that frame's: it was timed then.
    if (e.source !== (this.target as unknown) || !this.waiting) return;
    const data: unknown = e.data;
    if (typeof data === 'object' && data !== null && (data as Record<string, unknown>)[PROBE_KEY] === this.sequence) {
      this.arrived(this.now(), false);
    }
  };

  private arrived(now: number, cutShort: boolean): void {
    this.waiting = false;
    this.afterPageMs = now - this.ended;
    this.afterPageCutShort = cutShort;
    this.lateStartMs = this.endedLate;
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
  /** Over the whole phase, regions of label pixels read back from the label canvas to upload them. */
  readonly readbacks: number;
  /**
   * The page's work in parts, each a mean over the phase's drawn frames and a count of frames
   * at `SLOW_PART_MS` or more. Every per-frame number below is over the same frames as
   * `frames`: the frames that began an interval of the phase.
   */
  readonly parts: readonly PagePart[];
  /**
   * From the end of the page's frame callback to a message it posted to its window then
   * (`AfterPageProbe`): the browser's rendering update after the page's work (style, layout,
   * the canvas handed to the compositor, which in WebKit waits for the GPU's frame 3 before)
   * plus any task queued ahead of the message. Its mean, the frames at `SLOW_SHARE_MS` or
   * more, how many frames were measured (none outside the app's page), and of those how many
   * were cut short by the next frame's callback, so may include idle time.
   */
  readonly afterPageMeanMs: number;
  readonly afterPageSlowFrames: number;
  readonly afterPageFrames: number;
  readonly afterPageCutShort: number;
  /**
   * The rest of the frame callback, outside the timeline's draw: the command queue, the
   * transport bar, the status and the diagnostics panel. Its mean and the frames at
   * `SLOW_PART_MS` or more.
   */
  readonly restOfCallbackMeanMs: number;
  readonly restOfCallbackSlowFrames: number;
  /**
   * The mean time from the frame's timestamp to the start of the page's frame callback. In
   * WebView2 the timestamp is when the frame began, so this includes the main thread being
   * busy with something else then. In WebKit it is when the rendering update began, so it is
   * 0 by construction and says nothing.
   */
  readonly lateStartMeanMs: number;
  /** The frames over 25 ms, by which share of them took `SLOW_SHARE_MS` or more. */
  readonly slowShares: SlowShares;
  readonly holds60: boolean;
}

/**
 * The frames whose interval was over 25 ms, each counted under every share of it that took
 * `SLOW_SHARE_MS` or more: the page's drawing, the rest of the callback, and the time after
 * the page (`cutShort` of those cut short by the next frame). `neither` had none: the time
 * went before the callback (a late start, a busy main thread) or nowhere measured.
 */
export interface SlowShares {
  readonly frames: number;
  readonly page: number;
  readonly restOfCallback: number;
  readonly afterPage: number;
  readonly cutShort: number;
  readonly neither: number;
}

/** The canvas the benchmark drew on. */
export interface BenchmarkCanvas {
  readonly cssWidth: number;
  readonly cssHeight: number;
  readonly deviceWidth: number;
  readonly deviceHeight: number;
  readonly pixelRatio: number;
}

export interface BenchmarkReport {
  readonly clips: number;
  readonly tracks: number;
  readonly missing: number;
  /** Whether waveform peaks were built off the main thread. */
  readonly peaksOffThread: boolean;
  /** The GPU that drew it, as the web view names it: WebKit says only "Apple GPU". */
  readonly gpu: string;
  /**
   * The mean time of one WebGL call that waits for an answer, in microseconds, measured once
   * before the phases (`TimelineRenderer.roundTripMicros`); undefined if not measured.
   */
  readonly glRoundTripMicros: number | undefined;
  /**
   * Whether `flat` outputs were taken from the first vertex (`TimelineRenderer.firstVertex`):
   * if not, in WebKit 613.2 to 614 (Safari 15.5 to 16.3) every clip, name and mark draw waits
   * for the GPU in ANGLE on Metal (ADR-0021). Undefined if the timeline was not drawn.
   */
  readonly firstVertex: boolean | undefined;
  /** The canvas's size, which the frame time grows with; undefined if not known. */
  readonly canvas: BenchmarkCanvas | undefined;
  readonly phases: readonly PhaseResult[];
  /** Every phase held 60 fps. */
  readonly holds60: boolean;
}

/** What one frame asked of WebGL: the difference between the counters after it and before it. */
export type FrameCounters = Readonly<DrawCounters>;

/**
 * One phase's numbers from what was measured: frame timestamps, draw times, clips on screen
 * and what each frame asked of WebGL, one per frame, and where the frames' time went.
 */
export function summarisePhase(
  name: PhaseName,
  timestamps: readonly number[],
  drawMs: readonly number[],
  onScreen: readonly number[],
  counters: readonly FrameCounters[] = [],
  times: FrameTimes = new FrameTimes(),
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
  const after = meanOf(times.afterPageMs, frames);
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
    readbacks: sum('readbacks'),
    parts: pageParts.map((part, i) => ({
      name: part,
      meanMs: meanOf(times.parts, frames, pageParts.length, i).mean,
      slowFrames: countAtLeast(times.parts, frames, SLOW_PART_MS, pageParts.length, i),
    })),
    afterPageMeanMs: after.mean,
    afterPageSlowFrames: countAtLeast(times.afterPageMs, frames, SLOW_SHARE_MS),
    afterPageFrames: after.n,
    afterPageCutShort: countAtLeast(times.cutShort, frames, 1),
    restOfCallbackMeanMs: meanOf(times.restOfCallbackMs, frames).mean,
    restOfCallbackSlowFrames: countAtLeast(times.restOfCallbackMs, frames, SLOW_PART_MS),
    lateStartMeanMs: meanOf(times.lateStartMs, frames).mean,
    slowShares: slowShares(intervals, times),
    holds60: frames > 0 && fps >= 57 && slowFrames < frames * 0.01,
  };
}

/** The intervals over 25 ms by their shares; entry `k` of `times` is interval `k`'s frame. */
function slowShares(intervals: readonly number[], times: FrameTimes): SlowShares {
  const at = (values: readonly number[], k: number): boolean => Math.round(values[k] ?? NaN) >= SLOW_SHARE_MS;
  let frames = 0;
  let page = 0;
  let restOfCallback = 0;
  let afterPage = 0;
  let cutShort = 0;
  let neither = 0;
  intervals.forEach((ms, k) => {
    if (ms <= 25) return;
    frames += 1;
    const p = at(times.pageMs, k);
    const r = at(times.restOfCallbackMs, k);
    const a = at(times.afterPageMs, k);
    if (p) page += 1;
    if (r) restOfCallback += 1;
    if (a) {
      afterPage += 1;
      if (times.cutShort[k] === 1) cutShort += 1;
    }
    if (!p && !r && !a) neither += 1;
  });
  return { frames, page, restOfCallback, afterPage, cutShort, neither };
}

function difference(after: DrawCounters, before: DrawCounters): FrameCounters {
  return {
    calls: after.calls - before.calls,
    uploadBytes: after.uploadBytes - before.uploadBytes,
    relayouts: after.relayouts - before.relayouts,
    labelClears: after.labelClears - before.labelClears,
    fontClears: after.fontClears - before.fontClears,
    readbacks: after.readbacks - before.readbacks,
  };
}

function quantile(values: readonly number[], q: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))] ?? 0;
}

/** The report as lines for the diagnostics panel and the log. */
export function formatReport(report: BenchmarkReport): string {
  const c = report.canvas;
  const lines = [
    `Timeline benchmark: ${report.holds60 ? 'held 60 fps in every phase' : 'did NOT hold 60 fps in every phase'}`,
    `${report.clips} clips on ${report.tracks} tracks, ${report.missing} missing; peaks built ${report.peaksOffThread ? 'in a worker' : 'on the main thread'}`,
    `Drawn by ${report.gpu}`,
    c === undefined
      ? 'Canvas size not known'
      : `Canvas ${Math.round(c.cssWidth)} x ${Math.round(c.cssHeight)} CSS px, ${c.deviceWidth} x ${c.deviceHeight} device px at ratio ${Number(c.pixelRatio.toFixed(2))}`,
    report.glRoundTripMicros === undefined
      ? 'WebGL round trip not measured'
      : `WebGL round trip ${roundTrip(report.glRoundTripMicros)}: tens of microseconds or more means WebGL runs in another process (the GPU process), about 1 in the page's own`,
    `Flat outputs taken from the first vertex: ${firstVertex(report.firstVertex)}`,
  ];
  for (const p of report.phases) {
    // The first line as it always was, so runs compare line for line; `still again` is
    // longer than the 8 it is padded to, and only its own line moves.
    lines.push(
      `  ${p.name.padEnd(8)} ${p.holds60 ? 'holds ' : 'misses'}  ${p.fps.toFixed(1)} fps, frame p50 ${p.intervalMedianMs} / p95 ${p.intervalP95Ms} / max ${p.intervalMaxMs} ms, ${p.slowFrames} of ${p.frames} over 25 ms, page work p50 ${p.drawMedianMs} / p95 ${p.drawP95Ms} ms, ${p.clipsOnScreenMin} to ${p.clipsOnScreenMax} clips on screen; WebGL calls a frame p50 ${p.glCallsMedian} / max ${p.glCallsMax}, uploaded p50 ${kb(p.uploadBytesMedian)} a frame and ${kb(p.uploadBytesTotal)} in all, ${p.relayouts} relayouts, ${p.labelClears} label clears (${p.fontClears} for fonts)`,
      `    ${pageLine(p)}`,
      `    ${afterPageLine(p)}`,
      `    ${slowLine(p.slowShares)}`,
    );
  }
  return lines.join('\n');
}

/**
 * The round trip in words, in whole microseconds. Under WebKit's whole-millisecond clock,
 * `ROUND_TRIP_CALLS` calls that took under a millisecond read as 0: all that is known is
 * that each took less than its share of one.
 */
function roundTrip(micros: number): string {
  if (micros >= 0.5) {
    const whole = Math.round(micros);
    return `${whole} microsecond${whole === 1 ? '' : 's'} a call`;
  }
  const share = 1000 / ROUND_TRIP_CALLS;
  const under = `under ${share} microsecond${share === 1 ? '' : 's'} a call`;
  return micros > 0 ? under : `${under} (${ROUND_TRIP_CALLS} took less than a tick of the clock)`;
}

/** Whether flat outputs came from the first vertex, in words. */
function firstVertex(on: boolean | undefined): string {
  if (on === undefined) return 'not known, the timeline was not drawn';
  return on
    ? 'yes'
    : 'no, WEBGL_provoking_vertex is missing; in WebKit 613.2 to 614 (Safari 15.5 to 16.3) every clip, name and mark draw then waits for the GPU';
}

/** A phase's page work in parts. */
function pageLine(p: PhaseResult): string {
  const means = p.parts.map((part) => `${part.name} ${part.meanMs.toFixed(1)}`).join(', ');
  const slow = p.parts.filter((part) => part.slowFrames > 0).map((part) => `${part.slowFrames} in ${part.name}`);
  return `page work mean ${means} ms; at ${SLOW_PART_MS} ms or more: ${slow.length === 0 ? 'none' : slow.join(', ')}; ${p.readbacks} label readbacks`;
}

/** A phase's time outside the timeline's draw. */
function afterPageLine(p: PhaseResult): string {
  if (p.afterPageFrames === 0) return 'after the page and the rest of the callback not measured';
  return (
    `after the page mean ${p.afterPageMeanMs.toFixed(1)} ms in ${p.afterPageFrames} frames, ${p.afterPageSlowFrames} at ${SLOW_SHARE_MS} ms or more, ${p.afterPageCutShort} cut short by the next frame; ` +
    `rest of the callback mean ${p.restOfCallbackMeanMs.toFixed(1)} ms, ${p.restOfCallbackSlowFrames} at ${SLOW_PART_MS} ms or more; late start mean ${p.lateStartMeanMs.toFixed(1)} ms`
  );
}

/** A phase's frames over 25 ms, by which share took `SLOW_SHARE_MS` or more. */
function slowLine(s: SlowShares): string {
  if (s.frames === 0) return 'over 25 ms: none';
  return `over 25 ms: ${s.frames}, with ${SLOW_SHARE_MS} ms or more in page work ${s.page}, rest of the callback ${s.restOfCallback}, after the page ${s.afterPage} (${s.cutShort} cut short), none of them ${s.neither}`;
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
  /** The last draw's stamps (`Stamp` in `renderer.ts`), read before the next draw. */
  frameStamps(): ArrayLike<number>;
  /** The last frame's time outside its draw (`AfterPageProbe`); undefined if not measured. */
  afterPage?(): AfterPageReading | undefined;
  /** One WebGL call that waits for an answer, in microseconds, timed over `calls` (`Timeline.glRoundTripMicros`). */
  glRoundTripMicros?(calls: number): number | undefined;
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
  private times = new FrameTimes();
  private roundTrip: number | undefined;
  private probed = false;
  private readonly results: PhaseResult[] = [];
  private waitingSince: number | undefined;
  /** When the settling before this phase began (`PhasePlan.settle`); undefined once judged. */
  private settlingSince: number | undefined;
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
      this.times.addFrame(t.frameStamps(), t.afterPage?.());
    }
    // Whether the frame drawn since the last call laid every clip out again.
    const laidOut = this.lastCounters !== undefined && counters.relayouts !== this.lastCounters.relayouts;
    this.lastCounters = counters;

    if (this.phase < 0) {
      // WebGL's round trip, once, in a frame of its own before any phase: it waits for an
      // answer `ROUND_TRIP_CALLS` times, which would make a judged frame late.
      if (!this.probed) {
        this.probed = true;
        this.roundTrip = t.glRoundTripMicros?.(ROUND_TRIP_CALLS);
        return true;
      }
      this.waitingSince ??= timestamp;
      t.fit();
      if (t.loading() > 0 && timestamp - this.waitingSince < this.peakWaitMs) return true;
      this.fitCamera = t.currentCamera;
      this.startPhase(0, timestamp);
    }

    let plan = this.plan[this.phase];
    if (plan === undefined) return this.finish();
    let elapsed = (timestamp - this.phaseStart) / 1000;
    if (this.settlingSince === undefined && elapsed >= plan.seconds) {
      this.results.push(
        summarisePhase(plan.name, this.timestamps, this.draws, this.onScreen, this.frameCounters, this.times),
      );
      this.startPhase(this.phase + 1, timestamp);
      plan = this.plan[this.phase];
      if (plan === undefined) return this.finish();
      elapsed = 0;
    }

    const fit = this.fitCamera ?? t.currentCamera;
    const bounds = t.bounds();
    if (this.settlingSince !== undefined) {
      // Unjudged frames before the phase, at its first camera, until it has run for
      // `SETTLE_MS` and the frame just drawn laid nothing out (`PhasePlan.settle`).
      const settling = timestamp - this.settlingSince;
      if ((settling < SETTLE_MS || laidOut) && settling < SETTLE_MAX_MS) {
        t.setCamera(clampCamera(phaseCamera(plan.name, 0, fit, bounds), bounds));
        return true;
      }
      this.settlingSince = undefined;
      this.phaseStart = timestamp;
      elapsed = 0;
    }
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

  /** WebGL's round trip in microseconds, measured before the first phase; undefined if not. */
  get glRoundTripMicros(): number | undefined {
    return this.roundTrip === undefined ? undefined : Math.round(this.roundTrip * 10) / 10;
  }

  private startPhase(index: number, timestamp: number): void {
    this.phase = index;
    this.phaseStart = timestamp;
    this.settlingSince = this.plan[index]?.settle === true ? timestamp : undefined;
    this.timestamps = [];
    this.draws = [];
    this.onScreen = [];
    this.frameCounters = [];
    this.times = new FrameTimes();
  }

  private finish(): boolean {
    this.finished = true;
    if (this.fitCamera !== undefined) this.target.setCamera(this.fitCamera);
    return false;
  }
}
