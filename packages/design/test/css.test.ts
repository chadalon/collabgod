// SPDX-License-Identifier: GPL-3.0-or-later

import { describe, expect, it } from 'vitest';
import {
  alphaToken,
  bundledFonts,
  colourToken,
  cssVar,
  cubicBezier,
  daylight,
  fontFaceCss,
  fontFamilies,
  fontString,
  ink,
  kebab,
  lodToken,
  motionToken,
  reducedMotion,
  sizeToken,
  themeCss,
  themes,
  themeVars,
  tokenNames,
  trackToken,
  velvet,
} from '../src';

describe('token names', () => {
  it("turns keys into Signal's names", () => {
    expect(kebab('surface1')).toBe('surface-1');
    expect(kebab('onPresenceDark')).toBe('on-presence-dark');
    expect(kebab('playheadTabH')).toBe('playhead-tab-h');
    expect(kebab('inkLaneOdd')).toBe('ink-lane-odd');
    expect(colourToken('text2')).toBe('--color-text-2');
    expect(colourToken('lineStrong')).toBe('--color-line-strong');
    expect(trackToken(0)).toBe('--color-track-1');
    expect(trackToken(9)).toBe('--color-track-2');
    expect(trackToken(-1)).toBe('--color-track-8');
    expect(alphaToken('clipBody')).toBe('--alpha-clip-body');
    expect(alphaToken('playheadLevelStill')).toBe('--playhead-level-still');
    expect(sizeToken('clipStrip')).toBe('--size-clip-strip');
    expect(lodToken('stripW')).toBe('--size-lod-strip-w');
    expect(motionToken('peakHold')).toBe('--motion-peak-hold');
    expect(cssVar('--color-bg')).toBe('var(--color-bg)');
  });

  it('writes each name once', () => {
    for (const t of themes) {
      const names = themeVars(t, { primitives: true }).map(([n]) => n);
      expect(new Set(names).size).toBe(names.length);
    }
  });

  it('lists what themeCss writes, without the primitives', () => {
    const names = tokenNames(ink);
    expect(names).toContain('--color-bg');
    expect(names).toContain('--color-track-8');
    expect(names).toContain('--size-playhead-tab-h');
    expect(names).not.toContain('--ink-0');
    expect(themeVars(ink, { primitives: true }).map(([n]) => n)).toContain('--ink-0');
  });
});

describe('themeCss', () => {
  const css = themeCss(ink);

  it('writes one :root rule of plain values, then the reduced-motion rule', () => {
    expect(css).toMatch(/^\/\* Signal Ink: generated from @collabgod\/design\. Do not edit\. \*\/\n:root \{\n/);
    expect(css).toContain('  --color-bg: #07080b;\n');
    expect(css).toContain('  --color-track-1: #08abfb;\n');
    expect(css).toContain('  --color-scheme: dark;\n');
    expect(css).toContain('  --size-header: 184px;\n');
    expect(css).toContain('  --size-line-bold: 1.5px;\n');
    expect(css).toContain('  --alpha-clip-body: 0.18;\n');
    expect(css).toContain('  --text-2xs: 11px;\n');
    expect(css).toContain('  --tracking-caps: 0.06em;\n');
    expect(css).toContain('  --tracking-readout: -0.01em;\n');
    expect(css).toContain('  --motion-fast: 140ms;\n');
    expect(css).toContain('  --ease-out: cubic-bezier(0.16, 1, 0.3, 1);\n');
    expect(css).toContain("  --font-ui: 'Manrope', system-ui, -apple-system, 'Segoe UI', sans-serif;\n");
    expect(css).toContain('@media (prefers-reduced-motion: reduce) {\n  :root {\n    --motion-instant: 0ms;\n');
    expect(css).not.toContain('--motion-toast: 0ms');
    expect(css).not.toContain('--motion-peak-hold: 0ms');
    expect(css).not.toContain('--ink-0');
  });

  it('uses nothing Safari 15.0 lacks, and no references between tokens', () => {
    for (const t of themes) {
      const out = themeCss(t, { primitives: true });
      for (const banned of [
        'var(',
        'calc(',
        'oklch(',
        'oklab(',
        'lab(',
        'lch(',
        'color-mix(',
        'color(',
        '@container',
        ':has(',
      ])
        expect(out, banned).not.toContain(banned);
    }
  });

  it('writes every declaration as a name and a value', () => {
    const rule = /^\s+(--[a-z0-9-]+): ([^;]+);$/;
    for (const line of css.split('\n').filter((l) => l.trimStart().startsWith('--'))) expect(line).toMatch(rule);
  });

  it('takes a selector, the primitives and no reduced-motion rule on request', () => {
    const scoped = themeCss(velvet, { selector: '[data-theme="velvet"]', primitives: true, reducedMotion: false });
    expect(scoped).toContain('[data-theme="velvet"] {\n');
    expect(scoped).toContain('  --ink-0: #0e0210;\n');
    expect(scoped).not.toContain('@media');
    expect(themeCss(daylight)).toContain('  --presence-text: #14171d;\n');
    expect(themeCss(ink)).not.toContain('--presence-text:');
  });

  it('reduces only decoration', () => {
    expect(reducedMotion).not.toContain('toast');
    expect(reducedMotion).not.toContain('peakHold');
    expect(reducedMotion).toContain('shimmer');
  });

  it('writes easings and canvas fonts', () => {
    expect(cubicBezier(ink.motion.ease.snap)).toBe('cubic-bezier(0.34, 1.56, 0.64, 1)');
    expect(fontString(ink, 'ui', 'xs', 'bold')).toBe(
      "700 11px 'Manrope', system-ui, -apple-system, 'Segoe UI', sans-serif",
    );
    expect(fontString(ink, 'mono', '2xs', 'medium')).toBe(
      "600 11px 'JetBrains Mono', ui-monospace, Menlo, Consolas, monospace",
    );
  });
});

describe('fontFaceCss', () => {
  const css = fontFaceCss('fonts/');

  it('declares the Latin and Latin Extended subsets of both families, as plain woff2', () => {
    expect(fontFamilies).toEqual(['Manrope', 'JetBrains Mono']);
    expect(bundledFonts.map((f) => f.file)).toEqual([
      'manrope-latin-wght-normal.woff2',
      'manrope-latin-ext-wght-normal.woff2',
      'jetbrains-mono-latin-wght-normal.woff2',
      'jetbrains-mono-latin-ext-wght-normal.woff2',
    ]);
    expect(css.match(/@font-face \{/g)?.length).toBe(4);
    expect(css).toContain("font-family: 'Manrope';");
    expect(css).toContain("font-family: 'JetBrains Mono';");
    expect(css).toContain("src: url('fonts/manrope-latin-wght-normal.woff2') format('woff2');");
    expect(css).toContain('font-weight: 200 800;');
    expect(css).toContain('font-weight: 100 800;');
    expect(css).not.toContain('woff2-variations');
    expect(css).toContain('unicode-range: U+0000-00FF,');
  });

  it("names the families the theme's font lists start with", () => {
    for (const family of fontFamilies) {
      const quoted = `'${family}'`;
      expect(ink.type.family.ui.startsWith(quoted) || ink.type.family.mono.startsWith(quoted)).toBe(true);
    }
  });

  it('puts the files wherever the page asks', () => {
    expect(fontFaceCss('../fonts/')).toContain("url('../fonts/jetbrains-mono-latin-ext-wght-normal.woff2')");
  });
});
