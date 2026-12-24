// SPDX-License-Identifier: GPL-3.0-or-later

import { describe, expect, it } from 'vitest';
import { contrastChecks, daylight, ink, isHex, themes, themeVars, trackSeparation, velvet, type Theme } from '../src';
import signalPage from '../../../docs/design/directions/signal.html?raw';

/** The custom properties a block of Signal's page sets, comments removed. */
function block(selector: string): Map<string, string> {
  const start = signalPage.indexOf(`${selector} {`);
  expect(start).toBeGreaterThan(-1);
  const end = signalPage.indexOf('\n}', start);
  const body = signalPage.slice(start + selector.length + 2, end).replace(/\/\*[\s\S]*?\*\//g, '');
  return new Map([...body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]));
}

/** Signal's page's tokens for a skin, with every var() resolved. */
function pageTokens(id: string): Map<string, string> {
  const map = new Map(block(':root'));
  if (id !== 'ink') for (const [k, v] of block(`:root[data-skin='${id}']`)) map.set(k, v);
  const resolve = (v: string): string =>
    v.replace(/var\((--[\w-]+)\)/g, (_, name: string) => {
      const x = map.get(name);
      expect(x, name).toBeDefined();
      return resolve(x ?? '');
    });
  return new Map([...map].map(([k, v]) => [k, resolve(v)]));
}

/** Tokens on Signal's page that the product leaves out, with why. */
const leftOut = [
  // Playhead tops A, C and D: Chad chose B.
  '--size-playhead-cap',
  '--size-playhead-arc-1',
  '--size-playhead-arc-2',
  '--angle-playhead-arc',
  '--alpha-playhead-arc-1',
  '--alpha-playhead-arc-2',
  '--size-playhead-mark',
  '--size-playhead-wedge',
  '--size-playhead-wedge-h',
  // The page's own overlays and demo.
  '--alpha-hit-band',
  '--alpha-hit-line',
  '--motion-transfer-demo',
  // Never referenced on the page.
  '--alpha-meter-floor',
  '--ease-linear',
];

/**
 * Tokens the product adds for a value Signal's page writes as a literal in a component's
 * rule: the token, the rule and the literal there.
 */
const fromLiterals: readonly (readonly [string, string, string])[] = [
  ['--tracking-readout', '.readout .bbt', 'letter-spacing: -0.01em'],
];

describe("Signal's themes", () => {
  it('takes each token Signal writes as a literal from the rule that writes it', () => {
    for (const [, selector, declaration] of fromLiterals) {
      const rule = signalPage.slice(signalPage.indexOf(`${selector} {`));
      expect(rule.slice(0, rule.indexOf('}')), selector).toContain(declaration);
    }
    for (const t of themes) expect(t.type.tracking.readout).toBe(-0.01);
  });

  it.each(themes.map((t) => [t.id, t] as const))("%s has every value of Signal's page, verbatim", (id, theme) => {
    const page = pageTokens(id);
    for (const [name, , declaration] of fromLiterals)
      page.set(name, declaration.slice(declaration.indexOf(':') + 1).trim());
    const vars = themeVars(theme, { primitives: true });
    for (const [name, value] of vars) {
      expect(page.has(name), `${name} is on Signal's page`).toBe(true);
      const want = (page.get(name) ?? '').replace(/\s+/g, ' ');
      // Numbers may be written differently (0.40 and 0.4); everything else is the same text.
      if (/^-?[\d.]+(px|ms|em)?$/.test(want)) expect(Number.parseFloat(value), name).toBe(Number.parseFloat(want));
      else expect(value, name).toBe(want);
    }
    const written = new Set(vars.map(([name]) => name));
    expect([...page.keys()].filter((name) => !written.has(name)).sort()).toEqual([...leftOut].sort());
  });

  it("gives Ink's background as the window's: Signal's --ink-0", () => {
    expect(ink.colour.bg).toBe('#07080b');
    expect(ink.id).toBe('ink');
    expect(themes[0]).toBe(ink);
    expect(themes.map((t) => t.id)).toEqual(['ink', 'velvet', 'daylight']);
  });

  it.each(themes.map((t) => [t.id, t] as const))('%s writes every colour as lower-case #rrggbb', (_, theme) => {
    const colours = [
      ...Object.values(theme.primitives),
      ...Object.values(theme.colour),
      ...theme.tracks,
      ...(theme.presence.text === null ? [] : [theme.presence.text]),
    ];
    for (const c of colours) {
      expect(isHex(c)).toBe(true);
      expect(c).toMatch(/^#[0-9a-f]{6}$/);
    }
  });

  it('has eight different track colours in each theme', () => {
    for (const t of themes) expect(new Set(t.tracks).size).toBe(8);
  });

  it('is frozen, so nothing can change a theme under the page', () => {
    expect(Object.isFrozen(ink)).toBe(true);
    expect(Object.isFrozen(ink.colour)).toBe(true);
    expect(Object.isFrozen(ink.tracks)).toBe(true);
    expect(Object.isFrozen(daylight.size)).toBe(true);
  });

  it('sets the same tokens in every theme, except the presence text a light room needs', () => {
    const names = (t: Theme): string[] => themeVars(t).map(([n]) => n);
    expect(names(velvet)).toEqual(names(ink));
    expect(names(daylight).filter((n) => n !== '--presence-text')).toEqual(names(ink));
    expect(names(daylight)).toContain('--presence-text');
  });

  it("keeps a clip's geometry as Signal draws it", () => {
    // A clip sits inside its lane: the lane less the inset above and below and the seam.
    expect(ink.size.track - 2 * ink.size.clipInset - ink.size.line).toBe(65);
    expect(daylight.size.track - 2 * daylight.size.clipInset - daylight.size.line).toBe(63);
    expect(ink.size.header).toBe(184);
    expect(ink.size.ruler).toBe(28);
    expect(ink.size.playheadTab).toBe(9);
    expect(ink.size.playheadTabH).toBe(10);
  });
});

describe('contrast floors', () => {
  it.each(themes.map((t) => [t.id, t] as const))('%s meets every floor it declares', (_, theme) => {
    const checks = contrastChecks(theme);
    // Lines, text, roles, three parts of each of eight tracks, four of each of five defaults.
    expect(checks.length).toBe(69);
    const under = checks.filter((c) => c.ratio < c.floor).map((c) => `${c.subject} on ${c.on}: ${c.ratio.toFixed(2)}`);
    expect(under).toEqual([]);
  });
});

describe('track colour separation', () => {
  it.each(themes.map((t) => [t.id, t] as const))(
    '%s keeps tracks apart as drawn: CIEDE2000 10 in normal vision, 6 for protan and deutan',
    (_, theme) => {
      const seps = trackSeparation(theme);
      expect(seps.length).toBe(12);
      const under = seps
        .filter((s) => s.deltaE < s.floor)
        .map((s) => `${s.group} ${s.vision}: ${s.pair.join(' / ')} ${s.deltaE.toFixed(1)}`);
      expect(under).toEqual([]);
    },
  );
});
