// SPDX-License-Identifier: GPL-3.0-or-later

import { describe, expect, it } from 'vitest';
import {
  checkPresenceGolden,
  cuspL,
  daylight,
  deriveFrom,
  derivePresence,
  hexToOklch,
  hueDistance,
  identityHue,
  ink,
  oklchToHex,
  presenceDefaults,
  presenceGolden,
  presenceInputs,
  presenceTestColours,
  themes,
  velvet,
} from '../src';

describe('presence golden values', () => {
  it.each(themes.map((t) => [t.id, t] as const))("%s draws the page's twelve stored colours exactly", (id, theme) => {
    const golden = presenceGolden[id];
    expect(golden).toBeDefined();
    expect(Object.keys(golden ?? {})).toEqual(presenceTestColours.map((c) => c.stored));
    for (const { stored } of presenceTestColours) {
      const d = derivePresence(stored, theme);
      expect({ colour: d.colour, onColour: d.onColour }, stored).toEqual(golden?.[stored]);
    }
  });

  it('pins some values here too, so a change to the golden table shows in review', () => {
    expect(derivePresence('#00e8f9', ink).colour).toBe('#00e8f9');
    expect(derivePresence('#808080', ink).colour).toBe('#bfa0ff');
    expect(derivePresence('#00e8f9', velvet).colour).toBe('#00deee');
    expect(derivePresence('#1e3a8a', daylight).colour).toBe('#1b41ce');
    expect(derivePresence('#1e3a8a', daylight).onColour).toBe('#ffffff');
  });

  it('reports nothing when every theme agrees, and a line for each that does not', () => {
    expect(checkPresenceGolden(themes)).toEqual([]);
    const wrong = { ...ink, presence: { ...ink.presence, lMin: 0.6, lMax: 0.6 } };
    expect(checkPresenceGolden([wrong]).length).toBeGreaterThan(0);
    expect(checkPresenceGolden([{ ...ink, id: 'unknown' }])).toEqual([]);
  });
});

describe('derivePresence', () => {
  it('meets every floor for the defaults in every theme', () => {
    for (const theme of themes)
      for (const stored of presenceDefaults) {
        const d = derivePresence(stored, theme);
        expect(d.ok, `${theme.id} ${stored}`).toBe(true);
        expect(Math.min(d.lane, d.body)).toBeGreaterThanOrEqual(theme.presence.contrast);
        expect(d.text).toBeGreaterThanOrEqual(theme.presence.onContrast);
        expect([theme.colour.onPresenceDark, theme.colour.onPresenceLight]).toContain(d.onColour);
      }
  });

  it('keeps the defaults 40 degrees of hue apart', () => {
    for (let i = 0; i < presenceDefaults.length; i++)
      for (let j = i + 1; j < presenceDefaults.length; j++)
        expect(
          hueDistance(hexToOklch(presenceDefaults[i]!).h, hexToOklch(presenceDefaults[j]!).h),
        ).toBeGreaterThanOrEqual(ink.presence.hGap);
  });

  it('keeps the stored hue, and moves lightness the way the theme says', () => {
    const stored = '#ff9460';
    const o = hexToOklch(stored);
    for (const theme of themes) {
      const d = derivePresence(stored, theme);
      expect(d.h).toBe(o.h);
      expect(d.achromatic).toBe(false);
      expect(d.turned).toBe(false);
      const l0 = Math.min(theme.presence.lMax, Math.max(theme.presence.lMin, cuspL(d.h)));
      expect(d.l).toBeCloseTo(l0 + theme.presence.lDir * theme.presence.lStep * d.steps, 12);
    }
    expect(derivePresence(stored, daylight).l).toBeLessThan(derivePresence(stored, ink).l);
  });

  it('draws greys, black and white at the neutral hue, the same person whatever their lightness', () => {
    for (const grey of ['#000000', '#1b1b1b', '#808080', '#ffffff']) {
      const d = derivePresence(grey, ink);
      expect(d.achromatic).toBe(true);
      expect(d.h).toBe(ink.presence.hNeutral);
    }
    expect(derivePresence('#000000', ink).colour).toBe(derivePresence('#ffffff', ink).colour);
  });

  it('turns a colour with a little hue part way toward the neutral hue', () => {
    const rule = ink.presence;
    expect(identityHue({ l: 0.5, c: 0.01, h: 40 }, rule)).toBe(rule.hNeutral);
    expect(identityHue({ l: 0.5, c: 0.05, h: 40 }, rule)).toBe(40);
    const between = identityHue({ l: 0.5, c: 0.025, h: 340 }, rule);
    expect(between).toBeCloseTo(319, 6); // halfway from 298 toward 340 along the shorter arc
    const stored = oklchToHex(0.6, 0.025, 30).hex;
    const o = hexToOklch(stored);
    if (o.c > rule.cNeutral && o.c < rule.cHued) expect(derivePresence(stored, ink).turned).toBe(true);
  });

  it('is pure: the same answer whatever was asked before, in any order', () => {
    const set = [...presenceTestColours.map((c) => c.stored)];
    for (let j = 0; j < 30; j++) set.push(oklchToHex(0.3 + (j % 6) * 0.04, 0.2, 263.8 + j * 0.02).hex);
    for (let j = 0; j < 60; j++) set.push('#' + ((j * 2654435761) >>> 8).toString(16).padStart(6, '0').slice(-6));
    const first = new Map<string, string>();
    for (const t of themes) for (const hex of set) first.set(t.id + hex, derivePresence(hex, t).colour);
    for (const t of [...themes].reverse()) {
      const k = presenceInputs(t);
      for (const [i, hex] of [...set].reverse().entries()) {
        deriveFrom(set[(i + 7) % set.length]!, k);
        expect(deriveFrom(hex, k).colour).toBe(first.get(t.id + hex));
      }
    }
  });

  it('reads its inputs from the theme', () => {
    const k = presenceInputs(ink);
    expect(k.lanes).toEqual([
      [0x0b, 0x0d, 0x12],
      [0x10, 0x13, 0x19],
    ]);
    expect(k.bodies.length).toBe(8);
    expect(k.rule).toBe(ink.presence);
  });
});
