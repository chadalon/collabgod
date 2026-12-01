// SPDX-License-Identifier: GPL-3.0-or-later

import { TICKS_PER_QUARTER } from '@collabgod/session';
import { describe, expect, it } from 'vitest';
import {
  barTicks,
  beatTicks,
  gridLines,
  gridStep,
  gridSteps,
  MIN_GRID_SPACING_PX,
  rulerLabels,
  snapTick,
  snapToGrid,
} from '../src/timeline/grid';

const fourFour = { numerator: 4, denominator: 4 };
const sixEight = { numerator: 6, denominator: 8 };
const sevenFour = { numerator: 7, denominator: 4 };

describe('bars and beats', () => {
  it('follow the time signature', () => {
    expect(beatTicks(fourFour)).toBe(TICKS_PER_QUARTER);
    expect(barTicks(fourFour)).toBe(4 * TICKS_PER_QUARTER);
    expect(beatTicks(sixEight)).toBe(TICKS_PER_QUARTER / 2);
    expect(barTicks(sixEight)).toBe(3 * TICKS_PER_QUARTER);
  });

  it('give grid steps in whole ticks, smallest first, each dividing the bar or a multiple of it', () => {
    for (const ts of [fourFour, sixEight, sevenFour, { numerator: 5, denominator: 32 }]) {
      const steps = gridSteps(ts);
      const bar = barTicks(ts);
      expect([...steps].sort((a, b) => a - b)).toEqual(steps);
      expect(new Set(steps).size).toBe(steps.length);
      for (const step of steps) {
        expect(Number.isInteger(step)).toBe(true);
        expect(step < bar ? bar % step : step % bar).toBe(0);
      }
      expect(steps).toContain(beatTicks(ts));
      expect(steps).toContain(bar);
    }
  });

  it('skip beat groups that would not divide an odd bar', () => {
    const steps = gridSteps(sevenFour);
    expect(steps).not.toContain(2 * TICKS_PER_QUARTER);
    expect(steps).toContain(7 * TICKS_PER_QUARTER);
  });
});

describe('the grid at a zoom', () => {
  it('is the smallest step whose lines are far enough apart', () => {
    // 10 ticks a pixel: a sixteenth (240 ticks) is 24 px, a thirty-second 12 px.
    expect(gridStep(fourFour, 10)).toBe(120);
    expect(gridStep(fourFour, 10, 20)).toBe(240);
    // Zoomed far out: bars by powers of two.
    expect(gridStep(fourFour, 1000)).toBe(barTicks(fourFour) * 4);
    for (const tpp of [0.25, 1, 7, 50, 333, 4000, 30000]) {
      const step = gridStep(fourFour, tpp);
      expect(step / tpp).toBeGreaterThanOrEqual(Math.min(MIN_GRID_SPACING_PX, step / tpp));
    }
  });

  it('marks bars, beats and subdivisions', () => {
    const lines = gridLines(fourFour, 0, 2 * barTicks(fourFour), TICKS_PER_QUARTER / 2);
    expect(lines).toHaveLength(17);
    expect(lines[0]).toEqual({ tick: 0, weight: 'bar' });
    expect(lines[1]).toEqual({ tick: 480, weight: 'sub' });
    expect(lines[2]).toEqual({ tick: 960, weight: 'beat' });
    expect(lines[8]).toEqual({ tick: 3840, weight: 'bar' });
  });

  it('starts at the first line inside the range, and never before tick 0', () => {
    expect(gridLines(fourFour, 1000, 2000, 960).map((l) => l.tick)).toEqual([1920]);
    expect(gridLines(fourFour, -5000, 0, 960).map((l) => l.tick)).toEqual([0]);
  });
});

describe('ruler labels', () => {
  it('number bars from 1, and add beats once they have room', () => {
    // 4 ticks a pixel: a beat is 240 px, so beats are labelled.
    const close = rulerLabels(fourFour, 0, barTicks(fourFour), 4);
    expect(close.map((l) => l.text)).toEqual(['1', '1.2', '1.3', '1.4', '2']);
    expect(close[1]?.weight).toBe('beat');
    // 40 ticks a pixel: a beat is 24 px, a bar 96 px, so bars only.
    expect(rulerLabels(fourFour, 0, 3 * barTicks(fourFour), 40).map((l) => l.text)).toEqual(['1', '2', '3', '4']);
  });

  it('skip bars by powers of two when zoomed out, so labels never crowd', () => {
    const labels = rulerLabels(fourFour, 0, 64 * barTicks(fourFour), 400);
    const texts = labels.map((l) => l.text);
    expect(texts.slice(0, 3)).toEqual(['1', '9', '17']);
    for (let i = 1; i < labels.length; i++) {
      expect(((labels[i]?.tick ?? 0) - (labels[i - 1]?.tick ?? 0)) / 400).toBeGreaterThanOrEqual(56);
    }
  });

  it('count beats in the time signature’s own unit', () => {
    const labels = rulerLabels(sixEight, 0, barTicks(sixEight), 2);
    expect(labels.map((l) => l.text)).toEqual(['1', '1.2', '1.3', '1.4', '1.5', '1.6', '2']);
  });
});

describe('snapping', () => {
  it('goes to the nearest grid point, halfway going later, never before 0', () => {
    expect(snapToGrid(470, 960)).toBe(0);
    expect(snapToGrid(480, 960)).toBe(960);
    expect(snapToGrid(1500, 960)).toBe(1920);
    expect(snapToGrid(-300, 960)).toBe(0);
  });

  it('follows the grid on screen, so it lands on a line the person can see', () => {
    // 10 ticks a pixel: the grid is a thirty-second note, 120 ticks.
    expect(snapTick(1234, fourFour, 10, true)).toBe(1200);
    // Zoomed out to 1,000 ticks a pixel the grid is four bars.
    expect(snapTick(9000, fourFour, 1000, true)).toBe(3840 * 4);
  });

  it('only rounds to a whole tick when off', () => {
    expect(snapTick(1234.6, fourFour, 10, false)).toBe(1235);
    expect(snapTick(-2, fourFour, 10, false)).toBe(0);
  });

  it('survives nonsense', () => {
    expect(snapToGrid(Number.NaN, 960)).toBe(0);
    expect(snapToGrid(10.4, 0)).toBe(10);
  });
});
