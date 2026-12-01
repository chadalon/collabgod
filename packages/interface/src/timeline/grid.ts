// SPDX-License-Identifier: GPL-3.0-or-later
//
// Musical time on the timeline: bars and beats from the project's one time signature,
// the grid the timeline draws at the current zoom, the ruler's labels, and snapping to
// that grid. Pure: no DOM, no WebGL, so it is tested on its own.
//
// Positions are whole ticks, 960 to a quarter note (`@collabgod/session`). The grid is
// adaptive: its step follows the zoom, so snapping lands on what the person can see.

import { TICKS_PER_QUARTER, type TimeSignature } from '@collabgod/session';

/** Ticks in one beat: a quarter note in 4/4, an eighth in 6/8. */
export function beatTicks(ts: TimeSignature): number {
  return (TICKS_PER_QUARTER * 4) / ts.denominator;
}

/** Ticks in one bar. */
export function barTicks(ts: TimeSignature): number {
  return beatTicks(ts) * ts.numerator;
}

/**
 * Every step the grid can take, smallest first: whole-tick divisions of a beat by
 * powers of two, the beat, beat multiples that divide the bar, the bar, then bars by
 * powers of two.
 */
export function gridSteps(ts: TimeSignature): number[] {
  const beat = beatTicks(ts);
  const bar = barTicks(ts);
  const steps: number[] = [];
  for (let d = 64; d >= 2; d /= 2) {
    const step = beat / d;
    if (Number.isInteger(step)) steps.push(step);
  }
  steps.push(beat);
  for (let k = 2; k < ts.numerator; k *= 2) if (ts.numerator % k === 0) steps.push(beat * k);
  if (bar !== beat) steps.push(bar);
  for (let k = 2; k <= 1024; k *= 2) steps.push(bar * k);
  return steps;
}

/** Grid lines at least this far apart, in CSS pixels. */
export const MIN_GRID_SPACING_PX = 12;

/** The smallest grid step whose lines are at least `minPx` CSS pixels apart at this zoom. */
export function gridStep(ts: TimeSignature, ticksPerPx: number, minPx = MIN_GRID_SPACING_PX): number {
  const steps = gridSteps(ts);
  for (const step of steps) if (step / ticksPerPx >= minPx) return step;
  return steps[steps.length - 1] ?? barTicks(ts);
}

/** How strongly a grid line is drawn. */
export type LineWeight = 'bar' | 'beat' | 'sub';

export interface GridLine {
  readonly tick: number;
  readonly weight: LineWeight;
}

/** The grid lines from `fromTick` to `toTick`, both included, `step` apart from tick 0. */
export function gridLines(ts: TimeSignature, fromTick: number, toTick: number, step: number): GridLine[] {
  const bar = barTicks(ts);
  const beat = beatTicks(ts);
  const lines: GridLine[] = [];
  const first = Math.max(0, Math.ceil(fromTick / step) * step);
  for (let tick = first; tick <= toTick; tick += step) {
    lines.push({ tick, weight: tick % bar === 0 ? 'bar' : tick % beat === 0 ? 'beat' : 'sub' });
  }
  return lines;
}

/** Ruler labels at least this far apart, in CSS pixels. */
export const MIN_LABEL_SPACING_PX = 56;

export interface RulerLabel {
  readonly tick: number;
  /** `17` for bar 17, `17.3` for its third beat. Bars and beats count from 1. */
  readonly text: string;
  readonly weight: 'bar' | 'beat';
}

/**
 * Labels for the ruler between two ticks: bar numbers, every so many bars when zoomed
 * out, and beats as well once they are far enough apart to read.
 */
export function rulerLabels(
  ts: TimeSignature,
  fromTick: number,
  toTick: number,
  ticksPerPx: number,
  minPx = MIN_LABEL_SPACING_PX,
): RulerLabel[] {
  const bar = barTicks(ts);
  const beat = beatTicks(ts);
  const labels: RulerLabel[] = [];
  let barsPerLabel = 1;
  while ((barsPerLabel * bar) / ticksPerPx < minPx && barsPerLabel < 1 << 20) barsPerLabel *= 2;
  const showBeats = barsPerLabel === 1 && beat / ticksPerPx >= minPx;
  const step = showBeats ? beat : bar * barsPerLabel;
  const first = Math.max(0, Math.ceil(fromTick / step) * step);
  for (let tick = first; tick <= toTick; tick += step) {
    const barIndex = Math.floor(tick / bar);
    const beatIndex = Math.round((tick - barIndex * bar) / beat);
    labels.push(
      beatIndex === 0
        ? { tick, text: String(barIndex + 1), weight: 'bar' }
        : { tick, text: `${barIndex + 1}.${beatIndex + 1}`, weight: 'beat' },
    );
  }
  return labels;
}

/**
 * The nearest grid point to `tick`, `step` apart from tick 0, never before tick 0.
 * Halfway between two points goes to the later one.
 */
export function snapToGrid(tick: number, step: number): number {
  if (!Number.isFinite(tick)) return 0;
  if (!(step > 0)) return Math.max(0, Math.round(tick));
  return Math.max(0, Math.round(tick / step) * step);
}

/** Snapping as the timeline does it: to the grid on screen, or to the nearest whole tick when off. */
export function snapTick(tick: number, ts: TimeSignature, ticksPerPx: number, enabled: boolean): number {
  return enabled ? snapToGrid(tick, gridStep(ts, ticksPerPx)) : Math.max(0, Math.round(tick));
}
