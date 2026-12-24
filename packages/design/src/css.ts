// SPDX-License-Identifier: GPL-3.0-or-later
//
// A theme written out as CSS custom properties, and the bundled fonts' @font-face rules.
// The names are Signal's (docs/design/directions/signal.html) wherever Signal has one.
// Every value is a plain literal: no calc(), no var() between tokens, and no CSS colour
// functions, so a reader of getComputedStyle gets the value itself, and Safari 15.0 has
// everything it needs.

import type { Easing, Theme } from './theme';

/** `surface1` as `surface-1`, `onPresenceDark` as `on-presence-dark`, `playheadTabH` as `playhead-tab-h`. */
export function kebab(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/([a-zA-Z])([0-9])/g, '$1-$2')
    .toLowerCase();
}

/** `--color-surface-1` as `var(--color-surface-1)`. */
export function cssVar(name: string): string {
  return `var(${name})`;
}

/** The custom property of a semantic colour, such as `--color-surface-1` for `surface1`. */
export function colourToken(key: keyof Theme['colour']): string {
  return `--color-${kebab(key)}`;
}

/** The custom property of track `row`'s colour (row 0 is `--color-track-1`), wrapping past 8. */
export function trackToken(row: number): string {
  return `--color-track-${(((row % 8) + 8) % 8) + 1}`;
}

/** The custom property of an alpha, such as `--alpha-clip-body`. */
export function alphaToken(key: keyof Theme['alpha']): string {
  return key === 'playheadLevelStill' ? '--playhead-level-still' : `--alpha-${kebab(key)}`;
}

/** The custom property of a size, such as `--size-clip-strip`. */
export function sizeToken(key: keyof Theme['size']): string {
  return `--size-${kebab(key)}`;
}

/** The custom property of a level of detail, such as `--size-lod-strip-w`. */
export function lodToken(key: keyof Theme['lod']): string {
  return `--size-lod-${kebab(key)}`;
}

/** The custom property of a type size, such as `--text-2xs`. */
export function textToken(key: keyof Theme['type']['size']): string {
  return `--text-${key}`;
}

/** The custom property of a step on the spacing scale, `--space-0` to `--space-8`. */
export function spaceToken(step: number): string {
  return `--space-${step}`;
}

/** The custom property of a radius, such as `--radius-clip`. */
export function radiusToken(key: keyof Theme['radius']): string {
  return `--radius-${key}`;
}

/** The custom property of a duration, such as `--motion-peak-hold`. */
export function motionToken(key: keyof Theme['motion']['duration']): string {
  return `--motion-${kebab(key)}`;
}

/** An easing as CSS: `cubic-bezier(0.16, 1, 0.3, 1)`. */
export function cubicBezier(e: Easing): string {
  return `cubic-bezier(${e.join(', ')})`;
}

/** A CSS `font` shorthand for drawing text on a canvas, such as `700 11px 'Manrope', system-ui, …`. */
export function fontString(
  theme: Theme,
  family: keyof Theme['type']['family'],
  size: keyof Theme['type']['size'],
  weight: keyof Theme['type']['weight'],
): string {
  return `${theme.type.weight[weight]} ${theme.type.size[size]}px ${theme.type.family[family]}`;
}

/**
 * Durations that reduced motion sets to 0 ms: decoration stops, state still changes. A
 * toast's time and a meter's peak hold are data and keep theirs.
 */
export const reducedMotion: readonly (keyof Theme['motion']['duration'])[] = [
  'instant',
  'fast',
  'base',
  'slow',
  'ripple',
  'pulse',
  'shimmer',
  'flash',
];

const px = (v: number): string => `${v}px`;
const ms = (v: number): string => `${v}ms`;
const num = (v: number): string => String(v);

export interface ThemeCssOptions {
  /** The rule's selector. `:root` unless given. */
  readonly selector?: string;
  /** Also write the primitives (`--ink-0`, `--fog-1`, …), which components never read. Off unless given. */
  readonly primitives?: boolean;
  /** Write the reduced-motion rule after the theme's. On unless given. */
  readonly reducedMotion?: boolean;
}

/**
 * Every custom property a theme sets, as [name, value] in the order `themeCss` writes them.
 * The gallery swaps a theme at run time by setting these on `document.documentElement`.
 */
export function themeVars(theme: Theme, options: Pick<ThemeCssOptions, 'primitives'> = {}): [string, string][] {
  const vars: [string, string][] = [];
  const add = (name: string, value: string): void => {
    vars.push([name, value]);
  };
  if (options.primitives === true)
    for (const [k, v] of Object.entries(theme.primitives) as [string, string][]) add(`--${kebab(k)}`, v);
  for (const [k, v] of Object.entries(theme.colour) as [keyof Theme['colour'], string][]) add(colourToken(k), v);
  theme.tracks.forEach((v, i) => add(trackToken(i), v));
  add('--color-scheme', theme.scheme);

  const p = theme.presence;
  add('--presence-l-min', num(p.lMin));
  add('--presence-l-max', num(p.lMax));
  add('--presence-c', num(p.c));
  add('--presence-contrast', num(p.contrast));
  add('--presence-l-dir', num(p.lDir));
  add('--presence-l-step', num(p.lStep));
  add('--presence-c-neutral', num(p.cNeutral));
  add('--presence-h-neutral', num(p.hNeutral));
  add('--presence-c-hued', num(p.cHued));
  add('--presence-h-gap', num(p.hGap));
  add('--on-presence-contrast', num(p.onContrast));
  // Read as var(--presence-text, var(--presence)): set only where a member's colour cannot be text.
  if (p.text !== null) add('--presence-text', p.text);
  add('--presence-text-line', p.textLine);
  add('--check-presence-de', num(p.checkDe));
  add('--check-presence-de-cvd', num(p.checkDeCvd));

  for (const [k, v] of Object.entries(theme.alpha) as [keyof Theme['alpha'], number][]) add(alphaToken(k), num(v));

  const t = theme.type;
  add('--font-ui', t.family.ui);
  add('--font-mono', t.family.mono);
  for (const [k, v] of Object.entries(t.size) as [keyof Theme['type']['size'], number][]) add(textToken(k), px(v));
  for (const [k, v] of Object.entries(t.weight)) add(`--weight-${k}`, num(v));
  for (const [k, v] of Object.entries(t.leading)) add(`--leading-${k}`, num(v));
  for (const [k, v] of Object.entries(t.tracking)) add(`--tracking-${k}`, `${v}em`);

  theme.space.forEach((v, i) => add(spaceToken(i), px(v)));
  for (const [k, v] of Object.entries(theme.radius) as [keyof Theme['radius'], number][]) add(radiusToken(k), px(v));
  for (const [k, v] of Object.entries(theme.size) as [keyof Theme['size'], number][]) add(sizeToken(k), px(v));
  for (const [k, v] of Object.entries(theme.lod) as [keyof Theme['lod'], number][]) add(lodToken(k), px(v));
  for (const [k, v] of Object.entries(theme.motion.duration) as [keyof Theme['motion']['duration'], number][])
    add(motionToken(k), ms(v));
  for (const [k, v] of Object.entries(theme.motion.ease)) add(`--ease-${kebab(k)}`, cubicBezier(v));
  return vars;
}

/**
 * A theme as a CSS rule of custom properties, `:root { --color-bg: #07080b; … }`, followed
 * by a `prefers-reduced-motion` rule that sets the decorative durations to 0 ms.
 */
export function themeCss(theme: Theme, options: ThemeCssOptions = {}): string {
  const selector = options.selector ?? ':root';
  const lines = themeVars(theme, options).map(([name, value]) => `  ${name}: ${value};`);
  let css = `/* ${theme.name}: generated from @collabgod/design. Do not edit. */\n${selector} {\n${lines.join('\n')}\n}\n`;
  if (options.reducedMotion !== false) {
    const zero = reducedMotion.map((k) => `    ${motionToken(k)}: 0ms;`).join('\n');
    css += `@media (prefers-reduced-motion: reduce) {\n  ${selector} {\n${zero}\n  }\n}\n`;
  }
  return css;
}

/** Every custom property name `themeCss` writes for a theme, without the primitives. */
export function tokenNames(theme: Theme): string[] {
  return themeVars(theme).map(([name]) => name);
}

// -------------------------------------------------------------------------------- fonts

/** One file of a bundled font: a subset of a variable font, from a Fontsource package. */
export interface BundledFont {
  /** The family the CSS names, as in `--font-ui` and `--font-mono`. */
  readonly family: string;
  /** The npm package the file and its licence come from. */
  readonly package: string;
  /** Which of the package's subsets the file holds. */
  readonly subset: 'latin' | 'latin-ext';
  /** The file in the package's `files/` folder, and its name beside the page. */
  readonly file: string;
  /** The name the licence text is copied under, beside the files. */
  readonly licence: string;
  /** The variable font's weight range. */
  readonly weight: readonly [number, number];
  readonly unicodeRange: string;
}

const LATIN =
  'U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD';
const latinExt = (currencyEnd: string): string =>
  `U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-${currencyEnd},U+2113,U+2C60-2C7F,U+A720-A7FF`;

/**
 * The fonts the app bundles (ADR-0029): Manrope for the interface, JetBrains Mono for
 * numbers, each its Latin and Latin Extended subsets, under the SIL Open Font License 1.1.
 * The unicode ranges are Fontsource's for each subset.
 */
export const bundledFonts: readonly BundledFont[] = [
  {
    family: 'Manrope',
    package: '@fontsource-variable/manrope',
    subset: 'latin',
    file: 'manrope-latin-wght-normal.woff2',
    licence: 'OFL-Manrope.txt',
    weight: [200, 800],
    unicodeRange: LATIN,
  },
  {
    family: 'Manrope',
    package: '@fontsource-variable/manrope',
    subset: 'latin-ext',
    file: 'manrope-latin-ext-wght-normal.woff2',
    licence: 'OFL-Manrope.txt',
    weight: [200, 800],
    unicodeRange: latinExt('20C4'),
  },
  {
    family: 'JetBrains Mono',
    package: '@fontsource-variable/jetbrains-mono',
    subset: 'latin',
    file: 'jetbrains-mono-latin-wght-normal.woff2',
    licence: 'OFL-JetBrainsMono.txt',
    weight: [100, 800],
    unicodeRange: LATIN,
  },
  {
    family: 'JetBrains Mono',
    package: '@fontsource-variable/jetbrains-mono',
    subset: 'latin-ext',
    file: 'jetbrains-mono-latin-ext-wght-normal.woff2',
    licence: 'OFL-JetBrainsMono.txt',
    weight: [100, 800],
    unicodeRange: latinExt('20C0'),
  },
];

/** The bundled families, once each: what the page loads and checks with `document.fonts`. */
export const fontFamilies: readonly string[] = [...new Set(bundledFonts.map((f) => f.family))];

/**
 * The @font-face rules for the bundled fonts, with each file at `base` + its name, such as
 * `fontFaceCss('fonts/')`. Plain `format('woff2')`: a variable WOFF2 needs no other hint.
 */
export function fontFaceCss(base: string): string {
  return bundledFonts
    .map(
      (f) =>
        `@font-face {\n  font-family: '${f.family}';\n  font-style: normal;\n  font-display: swap;\n` +
        `  font-weight: ${f.weight[0]} ${f.weight[1]};\n  src: url('${base}${f.file}') format('woff2');\n` +
        `  unicode-range: ${f.unicodeRange};\n}\n`,
    )
    .join('');
}
