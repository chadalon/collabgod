// SPDX-License-Identifier: GPL-3.0-or-later

import { describe, expect, it } from 'vitest';
import {
  ciede2000,
  contrast,
  cuspL,
  deltaE,
  hexToOklch,
  hexToRgba,
  hueDistance,
  inGamut,
  isHex,
  maxChroma,
  mix,
  oklchToHex,
  over,
  parseHex,
  simulateVision,
  toHex,
} from '../src';

describe('hex', () => {
  it('parses #rrggbb and #rgb, and refuses anything else', () => {
    expect(parseHex('#07080b')).toEqual([7, 8, 11]);
    expect(parseHex('#FFD84D')).toEqual([255, 216, 77]);
    expect(parseHex('#fa0')).toEqual([255, 170, 0]);
    for (const bad of ['07080b', '#07080', '#07080bb', 'rgb(1,2,3)', '#ggg'])
      expect(() => parseHex(bad)).toThrow(RangeError);
    expect(isHex('#abc')).toBe(true);
    expect(isHex('abc')).toBe(false);
  });

  it('writes lower-case #rrggbb, rounded and kept in range', () => {
    expect(toHex([7, 8, 11])).toBe('#07080b');
    expect(toHex([254.6, -3, 300])).toBe('#ff00ff');
  });

  it('gives straight RGBA from 0 to 1 for the GPU', () => {
    expect(hexToRgba('#ff0000', 0.5)).toEqual([1, 0, 0, 0.5]);
    expect(hexToRgba('#000000')).toEqual([0, 0, 0, 1]);
  });

  it('composites and mixes in sRGB', () => {
    expect(over('#ffffff', 0.5, '#000000')).toEqual([127.5, 127.5, 127.5]);
    expect(mix('#000000', '#ffffff', 0.25)).toEqual([63.75, 63.75, 63.75]);
  });
});

describe('WCAG contrast', () => {
  it('is 21 for black on white, 1 for a colour on itself, and symmetric', () => {
    expect(contrast('#000000', '#ffffff')).toBeCloseTo(21, 10);
    expect(contrast('#13161c', '#13161c')).toBe(1);
    expect(contrast('#ffd84d', '#0b0d12')).toBe(contrast('#0b0d12', '#ffd84d'));
  });

  it('matches published ratios', () => {
    // #767676 on white is the classic 4.54:1.
    expect(contrast('#767676', '#ffffff')).toBeCloseTo(4.54, 2);
  });
});

describe('OKLCH', () => {
  it('reads the published values for white, black and sRGB red', () => {
    const white = hexToOklch('#ffffff');
    expect(white.l).toBeCloseTo(1, 6);
    expect(white.c).toBeLessThan(1e-6);
    expect(hexToOklch('#000000').l).toBeCloseTo(0, 10);
    const red = hexToOklch('#ff0000');
    expect(red.l).toBeCloseTo(0.62796, 4);
    expect(red.c).toBeCloseTo(0.25768, 4);
    expect(red.h).toBeCloseTo(29.2339, 3);
  });

  it('comes back to the same hex through OKLCH when sRGB can show it', () => {
    for (const hex of ['#07080b', '#ffd84d', '#08abfb', '#4d7ebe', '#b26c57', '#f2f4f8']) {
      const o = hexToOklch(hex);
      expect(oklchToHex(o.l, o.c, o.h).hex).toBe(hex);
    }
  });

  it('maps a colour outside sRGB by lowering chroma only, keeping lightness and hue', () => {
    for (const h of [0, 60, 140, 200, 264, 320]) {
      const L = 0.8;
      expect(inGamut(L, 0.4, h)).toBe(false);
      const { hex, c } = oklchToHex(L, 0.4, h);
      expect(c).toBe(maxChroma(L, h));
      expect(inGamut(L, c, h)).toBe(true);
      const back = hexToOklch(hex);
      // 8-bit rounding moves the result a little.
      expect(back.l).toBeCloseTo(L, 2);
      expect(hueDistance(back.h, h)).toBeLessThan(2);
    }
  });

  it('finds the gamut cusp: the lightness of the most chromatic colour of a hue', () => {
    expect(cuspL(hexToOklch('#ff0000').h)).toBeCloseTo(hexToOklch('#ff0000').l, 6);
    expect(cuspL(hexToOklch('#00ffff').h)).toBeCloseTo(hexToOklch('#00ffff').l, 6);
    // Inside the fold just before pure blue, the cusp blends from one run to the next, so L is continuous.
    let prev = cuspL(263.5);
    for (let h = 263.5; h <= 264.6; h += 0.01) {
      const l = cuspL(h);
      expect(Math.abs(l - prev)).toBeLessThan(0.01);
      prev = l;
    }
  });

  it('measures hue distance round the circle', () => {
    expect(hueDistance(350, 10)).toBe(20);
    expect(hueDistance(10, 190)).toBe(180);
  });
});

describe('CIEDE2000', () => {
  // Sharma, Wu and Dalal (2005), test data pairs 1, 7, 17 and 34.
  const pairs: [[number, number, number], [number, number, number], number][] = [
    [[50, 2.6772, -79.7751], [50, 0, -82.7485], 2.0425],
    [[50, 0, 0], [50, -1, 2], 2.3669],
    [[50, 2.5, 0], [73, 25, -18], 27.1492],
    [[2.0776, 0.0795, -1.135], [0.9033, -0.0636, -0.5514], 0.9082],
  ];
  it.each(pairs)('matches the published test data for %j and %j', (a, b, expected) => {
    expect(ciede2000(a, b)).toBeCloseTo(expected, 4);
  });

  it('is 0 between a colour and itself, in every kind of vision', () => {
    for (const v of ['normal', 'protan', 'deutan', 'tritan'] as const) expect(deltaE('#ab812d', '#ab812d', v)).toBe(0);
  });
});

describe('colour-vision simulation', () => {
  it('leaves normal vision alone and keeps greys grey', () => {
    expect(simulateVision('#ab812d', 'normal')).toEqual([0xab, 0x81, 0x2d]);
    for (const v of ['protan', 'deutan', 'tritan'] as const) {
      const [r, g, b] = simulateVision('#ffffff', v);
      expect(Math.abs(r - 255) + Math.abs(g - 255) + Math.abs(b - 255)).toBeLessThan(1.5);
    }
  });

  it('brings red and green together for a deutan', () => {
    expect(deltaE('#d25577', '#92b677', 'deutan')).toBeLessThan(deltaE('#d25577', '#92b677', 'normal'));
  });
});
