// SPDX-License-Identifier: GPL-3.0-or-later
//
// Building peaks off the page's main thread. The work itself, `handlePeakRequest`, is
// plain code that tests call directly. `peakWorkerEntry.ts` runs it in a Web Worker,
// which `build.mjs` bundles into the page as text and the page starts from a blob URL,
// so it needs nothing served beside the page and works from JUCE's resource provider in
// every web view. If a worker cannot start, `startPeakComputer` falls back to the main
// thread and says so, rather than drawing no waveforms at all.

import { generateAudio, type GeneratedSpec } from './generated';
import { buildPeaks, FRAMES_PER_PEAK, type PeakPyramid, pyramidFromLevel0 } from './peaks';

export type PeakJob =
  /** Audio the page already has, as planar channels. */
  | { readonly kind: 'pcm'; readonly sampleRate: number; readonly channels: readonly Float32Array[] }
  /** Made-up audio for the benchmark, generated where the peaks are built. */
  | { readonly kind: 'generated'; readonly spec: GeneratedSpec }
  /** A sample's finest peaks as the app sends them (`samplePeaks`): base64, decoded where the levels are built. */
  | {
      readonly kind: 'level0';
      readonly base64: string;
      readonly sampleRate: number;
      readonly frames: number;
      readonly framesPerPeak: number;
    };

export interface PeakRequest {
  readonly id: number;
  readonly job: PeakJob;
}

export type PeakResponse =
  | { readonly id: number; readonly ok: true; readonly pyramid: PeakPyramid; readonly ms: number }
  | { readonly id: number; readonly ok: false; readonly error: string };

/** Does one job. Never throws: a bad job is an answer with the reason. */
export function handlePeakRequest(request: PeakRequest, now: () => number = () => Date.now()): PeakResponse {
  const started = now();
  try {
    const { job } = request;
    const pyramid =
      job.kind === 'pcm'
        ? buildPeaks(job.channels, job.sampleRate, FRAMES_PER_PEAK)
        : job.kind === 'level0'
          ? pyramidFromLevel0(fromBase64(job.base64), job.sampleRate, job.frames, job.framesPerPeak)
          : buildPeaks([generateAudio(job.spec)], job.spec.sampleRate, FRAMES_PER_PEAK);
    return { id: request.id, ok: true, pyramid, ms: now() - started };
  } catch (e) {
    return { id: request.id, ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Bytes from base64, as `atob` reads it in a worker and on the page alike. */
export function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Builds peaks somewhere, and says where. */
export interface PeakComputer {
  compute(job: PeakJob): Promise<PeakPyramid>;
  /** True when the work runs in a worker, off the page's main thread. */
  readonly offThread: boolean;
  dispose(): void;
}

/** The part of a Worker this uses, so tests can pass a fake. */
export interface WorkerLike {
  postMessage(message: unknown, transfer: Transferable[]): void;
  terminate(): void;
  onmessage: ((event: MessageEvent) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
}

/** The same work on the main thread, a job at a time, after the current task. Tests use it; the page only when no worker starts. */
export class InlinePeakComputer implements PeakComputer {
  readonly offThread = false;
  private queue: Promise<unknown> = Promise.resolve();

  compute(job: PeakJob): Promise<PeakPyramid> {
    const run = this.queue.then(
      () =>
        new Promise<PeakPyramid>((resolve, reject) => {
          setTimeout(() => {
            const response = handlePeakRequest({ id: 0, job });
            if (response.ok) resolve(response.pyramid);
            else reject(new Error(response.error));
          }, 0);
        }),
    );
    this.queue = run.catch(() => undefined);
    return run;
  }

  dispose(): void {
    // Nothing to stop.
  }
}

interface Waiting {
  readonly job: PeakJob;
  readonly resolve: (p: PeakPyramid) => void;
  readonly reject: (e: Error) => void;
}

/**
 * Jobs sent to a worker, answered in any order. If the worker fails, for instance
 * because its script would not load, every later job runs on the main thread instead,
 * and `offThread` says so.
 */
export class WorkerPeakComputer implements PeakComputer {
  private nextId = 0;
  private readonly pending = new Map<number, Waiting>();
  private failed = false;
  private stopped = false;
  private readonly fallback = new InlinePeakComputer();

  constructor(
    private readonly worker: WorkerLike,
    private readonly onError: (message: string) => void = () => undefined,
  ) {
    worker.onmessage = (event) => {
      const response = event.data as PeakResponse;
      const waiting = this.pending.get(response.id);
      if (waiting === undefined) return;
      this.pending.delete(response.id);
      if (response.ok) waiting.resolve(response.pyramid);
      else waiting.reject(new Error(response.error));
    };
    worker.onerror = (event) => {
      if (this.failed || this.stopped) return;
      this.failed = true;
      worker.terminate();
      const message = `peak worker: ${event.message || 'failed'}`;
      this.onError(`${message}; building waveform peaks on the main thread from now on`);
      // Jobs it had are done again here. Audio handed to it has gone with it.
      for (const waiting of this.pending.values()) {
        if (waiting.job.kind !== 'pcm') this.fallback.compute(waiting.job).then(waiting.resolve, waiting.reject);
        else waiting.reject(new Error(`${message}, with the audio it was given`));
      }
      this.pending.clear();
    };
  }

  get offThread(): boolean {
    return !this.failed;
  }

  compute(job: PeakJob): Promise<PeakPyramid> {
    if (this.stopped) return Promise.reject(new Error('peak worker stopped'));
    if (this.failed) return this.fallback.compute(job);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { job, resolve, reject });
      // Audio the page hands over is moved, not copied.
      const transfer = job.kind === 'pcm' ? job.channels.map((c) => c.buffer as ArrayBuffer) : [];
      this.worker.postMessage({ id, job } satisfies PeakRequest, transfer);
    });
  }

  dispose(): void {
    this.stopped = true;
    this.worker.terminate();
    for (const waiting of this.pending.values()) waiting.reject(new Error('peak worker stopped'));
    this.pending.clear();
  }
}

/**
 * A worker running `source` (the bundled `peakWorkerEntry.ts`), or the main thread if
 * there is no source or the worker will not start. `report` hears why.
 */
export function startPeakComputer(source: string | undefined, report: (message: string) => void): PeakComputer {
  if (source === undefined || source === '') {
    report('No peak worker is bundled; building waveform peaks on the main thread');
    return new InlinePeakComputer();
  }
  try {
    const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
    const worker = new Worker(url);
    // The worker has its own copy of the script once it starts; the URL is not needed after.
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    return new WorkerPeakComputer(worker, report);
  } catch (e) {
    report(
      `The peak worker did not start (${e instanceof Error ? e.message : String(e)}); building waveform peaks on the main thread`,
    );
    return new InlinePeakComputer();
  }
}
