// SPDX-License-Identifier: GPL-3.0-or-later
//
// Waveform peaks: the pyramid, reading it the way the clip shader does, the worker's
// handler and the two ways of running it, the cache, and the benchmark's made-up audio.

import { describe, expect, it } from 'vitest';
import { GeneratedSamples, generateAudio, generatedKinds, madeUpHash, random } from '../src/timeline/generated';
import {
  appSource,
  generatedSource,
  type Level0Peaks,
  noLocalSamples,
  PeakCache,
  type PeakSource,
} from '../src/timeline/peakCache';
import {
  buildPeaks,
  dequantise,
  levelCounts,
  levelFor,
  levelStart,
  peakAt,
  type PeakPyramid,
  pyramidFromLevel0,
  quantiseHigh,
  quantiseLow,
} from '../src/timeline/peaks';
import {
  fromBase64,
  handlePeakRequest,
  InlinePeakComputer,
  type PeakJob,
  type PeakRequest,
  type PeakResponse,
  WorkerPeakComputer,
  type WorkerLike,
} from '../src/timeline/peakWorker';

const rate = 1000;

/** A test signal whose true low and high over any range are easy to work out. */
function signal(frames: number, seed = 1): Float32Array {
  const next = random(seed);
  return Float32Array.from({ length: frames }, () => next() * 2 - 1);
}

function trueRange(channels: Float32Array[], from: number, to: number): { low: number; high: number } {
  let low = Infinity;
  let high = -Infinity;
  for (const c of channels)
    for (let i = Math.max(0, from); i < Math.min(c.length, to); i++) {
      low = Math.min(low, c[i]!);
      high = Math.max(high, c[i]!);
    }
  return { low, high };
}

describe('quantising', () => {
  it('maps -1 to 0 and +1 to 255, rounding lows down and highs up', () => {
    expect(quantiseLow(-1)).toBe(0);
    expect(quantiseHigh(1)).toBe(255);
    for (const v of [-0.73, -0.001, 0, 0.2, 0.999]) {
      expect(dequantise(quantiseLow(v))).toBeLessThanOrEqual(v + 1e-12);
      expect(dequantise(quantiseHigh(v))).toBeGreaterThanOrEqual(v - 1e-12);
      expect(dequantise(quantiseHigh(v)) - dequantise(quantiseLow(v))).toBeLessThanOrEqual(2 / 127.5 + 1e-12);
    }
  });

  it('clips what is out of range and treats what is not a number as silence', () => {
    expect(quantiseHigh(3)).toBe(255);
    expect(quantiseLow(-3)).toBe(0);
    expect(dequantise(quantiseLow(Number.NaN))).toBeLessThanOrEqual(0);
    expect(dequantise(quantiseHigh(Number.NaN))).toBeGreaterThanOrEqual(0);
  });
});

describe('the pyramid', () => {
  it('halves each level up to a single peak', () => {
    expect(levelCounts(256 * 10, 256)).toEqual([10, 5, 3, 2, 1]);
    expect(levelCounts(1, 256)).toEqual([1]);
    expect(levelCounts(0, 256)).toEqual([1]);
  });

  it('holds every level, and each peak covers the audio below it', () => {
    const channels = [signal(5000, 1), signal(4100, 2)];
    const p = buildPeaks(channels, rate, 64);
    expect(p.counts[0]).toBe(Math.ceil(5000 / 64));
    expect(p.data.length).toBe(p.counts.reduce((a, b) => a + b) * 2);
    for (let level = 0; level < p.counts.length; level++) {
      const width = 64 * 2 ** level;
      const start = levelStart(p, level);
      for (let i = 0; i < p.counts[level]!; i++) {
        const want = trueRange(channels, i * width, (i + 1) * width);
        expect(dequantise(p.data[(start + i) * 2]!)).toBeLessThanOrEqual(want.low + 1e-9);
        expect(dequantise(p.data[(start + i) * 2 + 1]!)).toBeGreaterThanOrEqual(want.high - 1e-9);
        expect(dequantise(p.data[(start + i) * 2]!)).toBeGreaterThan(want.low - 2 / 127.5);
        expect(dequantise(p.data[(start + i) * 2 + 1]!)).toBeLessThan(want.high + 2 / 127.5);
      }
    }
  });

  it('gives silence a flat line', () => {
    const p = buildPeaks([new Float32Array(1000)], rate, 100);
    expect(dequantise(p.data[0]!)).toBeLessThanOrEqual(0);
    expect(dequantise(p.data[1]!)).toBeGreaterThanOrEqual(0);
    expect(p.data[1]! - p.data[0]!).toBeLessThanOrEqual(1);
  });

  it('builds the same pyramid from the finest level, as the app reads it, as from the audio', () => {
    const channels = [signal(5000, 3), signal(5000, 4)];
    const whole = buildPeaks(channels, rate, 64);
    const level0 = whole.data.slice(0, whole.counts[0]! * 2);
    const built = pyramidFromLevel0(level0, rate, 5000, 64);
    expect(built.counts).toEqual(whole.counts);
    expect([...built.data]).toEqual([...whole.data]);
    expect(() => pyramidFromLevel0(level0.slice(2), rate, 5000, 64)).toThrow();
  });

  it('refuses a rate or bucket that makes no sense', () => {
    expect(() => buildPeaks([signal(10)], 0)).toThrow();
    expect(() => buildPeaks([signal(10)], rate, 0)).toThrow();
    expect(() => buildPeaks([signal(10)], rate, 1.5)).toThrow();
  });
});

describe('reading the pyramid as the shader does', () => {
  const channels = [signal(64 * 4096, 7)];
  const p = buildPeaks(channels, rate, 64);
  const perPeak = 64 / rate;

  it('picks the finest level whose peaks are at least a column wide', () => {
    expect(levelFor(10, 0.3)).toBe(0);
    expect(levelFor(10, 1)).toBe(0);
    expect(levelFor(10, 1.99)).toBe(0);
    expect(levelFor(10, 2)).toBe(1);
    expect(levelFor(10, 1000)).toBe(9);
    expect(levelFor(3, 1000)).toBe(2);
  });

  it('never draws a column quieter than its audio, at any zoom', () => {
    const next = random(3);
    for (let n = 0; n < 400; n++) {
      const span = perPeak * 2 ** (next() * 12 - 2); // from a quarter of a peak to 1,000 peaks a column
      const centre = next() * (p.frames / rate);
      const got = peakAt(p, centre, span)!;
      // Everything inside the column, in frames.
      const from = Math.floor((centre - span / 2) * rate);
      const to = Math.ceil((centre + span / 2) * rate);
      const want = trueRange(channels, from, to);
      if (want.low === Infinity) continue;
      expect(got.low).toBeLessThanOrEqual(want.low + 1e-9);
      expect(got.high).toBeGreaterThanOrEqual(want.high - 1e-9);
    }
  });

  it('reads at most three peaks a column, so it costs the same at every zoom', () => {
    // A column 1.5 peaks wide at level L reads three peaks at most; widening it moves up a level.
    for (const span of [1, 1.5, 1.99, 2, 3.9, 700]) {
      const level = levelFor(p.counts.length, span);
      expect(span / 2 ** level).toBeLessThan(2);
    }
  });

  it('shows nothing outside the file', () => {
    expect(peakAt(p, -1, perPeak)).toBeUndefined();
    expect(peakAt(p, p.frames / rate + 1, perPeak)).toBeUndefined();
    expect(peakAt(p, 0, perPeak)).toBeDefined();
  });
});

describe('the peak worker', () => {
  const spec = { kind: 'drums', seed: 4, seconds: 2, sampleRate: 8000, tempo: 120 } as const;

  it('builds peaks from audio or from a spec, and says how long it took', () => {
    const pcm = handlePeakRequest({ id: 3, job: { kind: 'pcm', sampleRate: rate, channels: [signal(2000)] } });
    expect(pcm).toMatchObject({ id: 3, ok: true });
    const generated = handlePeakRequest({ id: 4, job: { kind: 'generated', spec } });
    expect(generated.ok && generated.pyramid.frames).toBe(16000);
    expect(generated.ok && generated.ms >= 0).toBe(true);
  });

  it("builds peaks from the app's finest level, sent as base64", () => {
    const whole = buildPeaks([signal(3000)], rate, 256);
    const level0 = whole.data.slice(0, whole.counts[0]! * 2);
    const base64 = btoa(String.fromCharCode(...level0));
    expect([...fromBase64(base64)]).toEqual([...level0]);
    const answer = handlePeakRequest({
      id: 6,
      job: { kind: 'level0', base64, sampleRate: rate, frames: 3000, framesPerPeak: 256 },
    });
    expect(answer.ok && [...answer.pyramid.data]).toEqual([...whole.data]);
    expect(
      handlePeakRequest({
        id: 7,
        job: { kind: 'level0', base64: 'AAAA', sampleRate: rate, frames: 3000, framesPerPeak: 256 },
      }),
    ).toMatchObject({ ok: false });
  });

  it('answers a bad job with the reason instead of throwing', () => {
    expect(handlePeakRequest({ id: 5, job: { kind: 'pcm', sampleRate: -1, channels: [] } })).toMatchObject({
      id: 5,
      ok: false,
    });
  });

  it('matches answers to jobs in any order, and moves audio instead of copying it', async () => {
    const posted: { message: PeakRequest; transfer: Transferable[] }[] = [];
    const fake: WorkerLike = {
      postMessage: (message, transfer) => void posted.push({ message: message as PeakRequest, transfer }),
      terminate: () => undefined,
      onmessage: null,
      onerror: null,
    };
    const computer = new WorkerPeakComputer(fake);
    expect(computer.offThread).toBe(true);
    const audio = signal(1000);
    const a = computer.compute({ kind: 'pcm', sampleRate: rate, channels: [audio] });
    const b = computer.compute({ kind: 'generated', spec });
    expect(posted[0]!.transfer).toEqual([audio.buffer]);
    expect(posted[1]!.transfer).toEqual([]);
    const answer = (r: PeakRequest): void =>
      fake.onmessage?.({ data: handlePeakRequest(r) satisfies PeakResponse } as MessageEvent);
    answer(posted[1]!.message);
    answer(posted[0]!.message);
    expect((await a).frames).toBe(1000);
    expect((await b).frames).toBe(16000);
  });

  it('after the worker fails, does its jobs and every later one on the main thread, and tells', async () => {
    const errors: string[] = [];
    let terminated = 0;
    const fake: WorkerLike = {
      postMessage: () => undefined,
      terminate: () => void (terminated += 1),
      onmessage: null,
      onerror: null,
    };
    const computer = new WorkerPeakComputer(fake, (m) => errors.push(m));
    const generated = computer.compute({ kind: 'generated', spec });
    const handedOver = computer.compute({ kind: 'pcm', sampleRate: rate, channels: [signal(100)] });
    fake.onerror?.({ message: 'the script did not load' } as ErrorEvent);
    expect(computer.offThread).toBe(false);
    expect(terminated).toBe(1);
    expect(errors).toEqual([
      'peak worker: the script did not load; building waveform peaks on the main thread from now on',
    ]);
    // A job it had is done again here; audio it was given has gone with it.
    const gone = expect(handedOver).rejects.toThrow('with the audio it was given');
    expect((await generated).frames).toBe(16000);
    await gone;
    // Every later job settles, on the main thread.
    expect((await computer.compute({ kind: 'pcm', sampleRate: rate, channels: [signal(10)] })).frames).toBe(10);
    fake.onerror?.({ message: 'again' } as ErrorEvent);
    expect(errors).toHaveLength(1);
  });

  it('refuses jobs once stopped, so none waits for ever', async () => {
    const fake: WorkerLike = {
      postMessage: () => undefined,
      terminate: () => undefined,
      onmessage: null,
      onerror: null,
    };
    const computer = new WorkerPeakComputer(fake);
    const waiting = computer.compute({ kind: 'generated', spec });
    computer.dispose();
    await expect(waiting).rejects.toThrow('stopped');
    await expect(computer.compute({ kind: 'generated', spec })).rejects.toThrow('stopped');
  });

  it('runs on the main thread when it must, a job at a time, and says so', async () => {
    const computer = new InlinePeakComputer();
    expect(computer.offThread).toBe(false);
    const jobs: PeakJob[] = [
      { kind: 'generated', spec },
      { kind: 'pcm', sampleRate: 0, channels: [] },
      { kind: 'pcm', sampleRate: rate, channels: [signal(10)] },
    ];
    const [first, bad, third] = jobs.map((j) => computer.compute(j));
    expect((await first!).frames).toBe(16000);
    await expect(bad!).rejects.toThrow();
    expect((await third!).frames).toBe(10);
  });
});

describe('the peak cache', () => {
  const pyramid = (bytes: number): PeakPyramid => ({
    sampleRate: rate,
    frames: 1,
    framesPerPeak: 1,
    counts: [bytes / 2],
    data: new Uint8Array(bytes),
  });
  const ref = (n: number) => ({ fileHash: madeUpHash(n), name: `s${n}.wav` });
  const flush = () => new Promise((r) => setTimeout(r, 0));

  /** A source that answers every sample with `bytes` of peaks, except those listed as missing or broken, and counts calls. */
  function source(bytes = 100, missing: number[] = [], broken: number[] = []) {
    const calls: string[] = [];
    const s: PeakSource = {
      load: (sample) => {
        calls.push(sample.name);
        if (missing.some((n) => ref(n).fileHash === sample.fileHash)) return Promise.resolve(null);
        if (broken.some((n) => ref(n).fileHash === sample.fileHash)) return Promise.reject(new Error('unreadable'));
        return Promise.resolve(pyramid(bytes));
      },
    };
    return { s, calls };
  }

  it('loads a sample once, however many clips ask, and says when it is ready', async () => {
    const { s, calls } = source();
    let changes = 0;
    const cache = new PeakCache(s, { onChange: () => (changes += 1) });
    expect(cache.get(ref(1)).kind).toBe('loading');
    expect(cache.get({ ...ref(1), name: 'the same file, renamed.wav' }).kind).toBe('loading');
    await flush();
    expect(cache.get(ref(1)).kind).toBe('ready');
    expect(calls).toEqual(['s1.wav']);
    expect(changes).toBe(1);
    expect(cache.bytes).toBe(100);
  });

  it('marks a sample that is not here as missing, and one that cannot be read as unavailable', async () => {
    const { s } = source(100, [2], [3]);
    const errors: string[] = [];
    const cache = new PeakCache(s, { onError: (m) => errors.push(m) });
    cache.get(ref(2));
    cache.get(ref(3));
    await flush();
    expect(cache.get(ref(2)).kind).toBe('missing');
    expect(cache.get(ref(3))).toEqual({ kind: 'unavailable', reason: 'unreadable' });
    expect(errors).toEqual(['Peaks for s3.wav: unreadable']);
  });

  it('finds nothing on this machine until #32 gives it a way to', async () => {
    const cache = new PeakCache(noLocalSamples);
    cache.get(ref(1));
    await flush();
    expect(cache.get(ref(1)).kind).toBe('missing');
  });

  it('asks again after a sample is forgotten or the source changes', async () => {
    const first = source(100, [1]);
    const cache = new PeakCache(first.s);
    cache.get(ref(1));
    await flush();
    expect(cache.get(ref(1)).kind).toBe('missing');
    const second = source(100);
    cache.setSource(second.s);
    expect(cache.get(ref(1)).kind).toBe('loading');
    await flush();
    expect(cache.get(ref(1)).kind).toBe('ready');
    cache.forget(ref(1).fileHash);
    expect(cache.bytes).toBe(0);
    expect(cache.get(ref(1)).kind).toBe('loading');
    expect(second.calls).toEqual(['s1.wav', 's1.wav']);
  });

  it('ignores an answer the old source gives after the source changed', async () => {
    let answer: (p: PeakPyramid | null) => void = () => undefined;
    const slow: PeakSource = { load: () => new Promise((resolve) => (answer = resolve)) };
    const cache = new PeakCache(slow);
    cache.get(ref(1));
    cache.setSource(source(100).s);
    expect(cache.get(ref(1)).kind).toBe('loading');
    answer(null); // the old source, too late: it would have called the sample missing
    await flush();
    expect(cache.get(ref(1)).kind).toBe('ready');
  });

  it('ignores an answer for a sample forgotten while it loaded', async () => {
    const { s } = source();
    const cache = new PeakCache(s);
    cache.get(ref(1));
    cache.forget(ref(1).fileHash);
    await flush();
    expect(cache.bytes).toBe(0);
    expect(cache.size).toBe(0);
  });

  it('stays within its budget by dropping what was used longest ago, never what is on screen', async () => {
    const { s } = source(100);
    const cache = new PeakCache(s, { budgetBytes: 250 });
    for (const n of [1, 2]) cache.get(ref(n));
    await flush();
    cache.beginUse();
    cache.get(ref(2));
    cache.get(ref(3));
    await flush();
    // 1 was not asked for in this use, so it goes; 2 and 3 stay.
    expect(cache.bytes).toBe(200);
    cache.beginUse();
    for (const n of [4, 5, 6]) cache.get(ref(n));
    await flush();
    // All three are in use, so the budget gives way rather than drop what is drawn.
    expect(cache.bytes).toBe(300);
    expect(['ready', 'ready', 'ready']).toEqual([4, 5, 6].map((n) => cache.get(ref(n)).kind));
  });

  it('never drops peaks a use asked for, even over the budget', async () => {
    const { s, calls } = source(100);
    const cache = new PeakCache(s, { budgetBytes: 150 });
    for (const n of [1, 2]) cache.get(ref(n));
    await flush();
    // A layout that draws both: nothing it asked for goes, and nothing is loaded again.
    for (let i = 0; i < 3; i++) {
      cache.beginUse();
      expect([1, 2].map((n) => cache.get(ref(n)).kind)).toEqual(['ready', 'ready']);
      cache.endUse();
    }
    expect(cache.bytes).toBe(200);
    expect(calls).toEqual(['s1.wav', 's2.wav']);
    // A layout that draws only one lets the other go.
    cache.beginUse();
    cache.get(ref(2));
    cache.endUse();
    expect(cache.bytes).toBe(100);
  });

  it('builds made-up samples and passes others on', async () => {
    const samples = new GeneratedSamples();
    const made = samples.add({ kind: 'pad', seed: 9, seconds: 1, sampleRate: 4000, tempo: 100 });
    const cache = new PeakCache(generatedSource(samples, new InlinePeakComputer(), noLocalSamples));
    cache.get(made);
    cache.get(ref(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(cache.get(made).kind).toBe('ready');
    expect(cache.get(ref(1)).kind).toBe('missing');
  });
});

describe("the app's samples", () => {
  it('reads the file behind a sample on this machine, and finds nothing for one that is not here', async () => {
    const whole = buildPeaks([signal(2000)], rate, 256);
    const read: string[] = [];
    const source = appSource(
      (sample) => (sample.fileHash === 'a'.repeat(64) ? '/music/kick.wav' : undefined),
      (path, framesPerPeak): Promise<Level0Peaks> => {
        read.push(`${path} ${framesPerPeak}`);
        const level0 = whole.data.slice(0, whole.counts[0]! * 2);
        return Promise.resolve({
          sampleRate: rate,
          frames: 2000,
          framesPerPeak,
          peaks: btoa(String.fromCharCode(...level0)),
        });
      },
      new InlinePeakComputer(),
    );
    const pyramid = await source.load({ fileHash: 'a'.repeat(64), name: 'kick.wav' });
    expect(pyramid?.frames).toBe(2000);
    expect([...(pyramid?.data ?? [])]).toEqual([...whole.data]);
    expect(read).toEqual(['/music/kick.wav 256']);
    expect(await source.load({ fileHash: 'b'.repeat(64), name: 'snare.wav' })).toBeNull();
  });
});

describe('made-up audio', () => {
  it('is the same every run, and differs between seeds', () => {
    const spec = { kind: 'vocal', seed: 11, seconds: 0.5, sampleRate: 8000, tempo: 120 } as const;
    expect(generateAudio(spec)).toEqual(generateAudio(spec));
    expect(generateAudio({ ...spec, seed: 12 })).not.toEqual(generateAudio(spec));
  });

  it('stays in range and is not silent, in every kind', () => {
    for (const kind of generatedKinds) {
      const audio = generateAudio({ kind, seed: 1, seconds: 1, sampleRate: 8000, tempo: 120 });
      expect(audio.length).toBe(8000);
      expect(Math.max(...audio)).toBeLessThanOrEqual(1);
      expect(Math.min(...audio)).toBeGreaterThanOrEqual(-1);
      expect(Math.max(...audio.map(Math.abs))).toBeGreaterThan(0.1);
    }
  });

  it('names its samples as real ones are named: a 64-digit hash and a file name with no path', () => {
    const samples = new GeneratedSamples();
    const a = samples.add({ kind: 'bass', seed: 5, seconds: 1, sampleRate: 8000, tempo: 120 });
    expect(a.fileHash).toMatch(/^[0-9a-f]{64}$/);
    expect(a.name).toMatch(/^[^/\\]+\.wav$/);
    expect(samples.spec(a)?.kind).toBe('bass');
    expect(samples.spec({ fileHash: madeUpHash(6), name: 'x.wav' })).toBeUndefined();
    expect(madeUpHash(5)).not.toBe(madeUpHash(6));
  });
});
