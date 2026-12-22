// SPDX-License-Identifier: GPL-3.0-or-later
//
// Every token of a theme, with its value: the semantic colours with their contrast on the
// window and on the panels, the track colours as a clip draws them, the contrast checks
// and track separation the theme must pass (@collabgod/design's checks.ts), the
// primitives, alphas, type, space, radius, sizes, levels of detail, motion and the
// presence rule. Specimens read the live custom properties, so what is shown is what the
// CSS holds; a value the CSS does not hold as the theme says is marked.

import {
  alphaToken,
  clipColours,
  colourToken,
  contrast,
  contrastChecks,
  type Easing,
  kebab,
  lodToken,
  motionToken,
  radiusToken,
  reducedMotion,
  sizeToken,
  spaceToken,
  textToken,
  type Theme,
  themeVars,
  toHex,
  tokenNames,
  trackSeparation,
  trackToken,
} from '@collabgod/design';
import { columns, h, num, section, table, td } from './dom';

/** What the CSS on the page holds for `name`, to compare with the theme. */
function live(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

/** Spaces as CSS serialises them, so a value compares with the theme's. */
function squash(text: string): string {
  return text
    .replace(/\s+/g, ' ')
    .replace(/\s*,\s*/g, ', ')
    .trim()
    .toLowerCase();
}

/**
 * The value as the theme writes it, marked if the page's CSS holds something else. `now`
 * is another value the CSS may hold on purpose, shown but not marked: 0 ms for a decorative
 * duration while reduced motion is on.
 */
function valueCell(name: string, value: string, now?: string): HTMLTableCellElement {
  const shown = live(name);
  if (squash(shown) === squash(value)) return td('g-mono', value);
  if (now !== undefined && squash(shown) === squash(now))
    return td('g-mono', value, h('span', { class: 'g-note' }, ` (${now} now)`));
  return td(
    'g-mono',
    value,
    h('span', { class: 'g-bad', title: 'The page’s CSS holds another value' }, ` CSS: ${shown || 'unset'}`),
  );
}

function name(token: string): HTMLTableCellElement {
  return td('g-mono g-token', token);
}

function ratio(value: number, floor?: number): HTMLTableCellElement {
  const pass = floor === undefined || value >= floor;
  return td(pass ? 'g-num' : 'g-num g-bad', `${num(value, 2)}:1`);
}

function swatch(style: string): HTMLElement {
  return h('span', { class: 'g-swatch', style });
}

/** Every token of `theme`, as sections, and the names none of them showed (none, unless a token was added). */
export function tokenSections(theme: Theme): HTMLElement[] {
  const values = new Map(themeVars(theme, { primitives: true }));
  const shown = new Set<string>();
  const value = (token: string): string => {
    shown.add(token);
    return values.get(token) ?? '';
  };
  const c = theme.colour;

  // Colours ------------------------------------------------------------------------------
  const colourRow = (key: keyof Theme['colour']): HTMLTableCellElement[] => {
    const token = colourToken(key);
    const v = value(token);
    return [
      name(token),
      td('', swatch(`background: var(${token})`)),
      valueCell(token, v),
      ratio(contrast(v, c.bg)),
      ratio(contrast(v, c.surface2)),
    ];
  };
  const groups: readonly [string, RegExp][] = [
    ['Surfaces and lines', /^(bg|surface|lane|line)/],
    ['Text', /^text/],
    ['Meters', /^meter/],
    ['Presence', /^(onPresence|avatar)/],
    ['Roles', /./],
  ];
  const keys = Object.keys(c) as (keyof Theme['colour'])[];
  const placed = new Set<string>();
  const colourTables = groups.map(([title, pattern]) => {
    const rows = keys.filter((k) => !placed.has(k) && pattern.test(k)).map((k) => (placed.add(k), colourRow(k)));
    if (title === 'Roles') {
      const scheme = value('--color-scheme');
      rows.push([name('--color-scheme'), td('', ''), valueCell('--color-scheme', scheme), td('', ''), td('', '')]);
    }
    return h('div', {}, h('h3', {}, title), table(['Token', '', 'Value', 'On bg', 'On surface-2'], rows, 'g-compact'));
  });
  const colours = section(
    'colour',
    'Colour',
    'The semantic colours components read, with their WCAG contrast on the window (--color-bg) and on the panels (--color-surface-2). Contrast is information here; the floors each pair must meet are in the checks below.',
    h('div', { class: 'g-columns' }, ...colourTables),
  );

  // Track colours, as a clip draws them ---------------------------------------------------
  const lanes = (fg: string): number => Math.min(contrast(fg, c.laneEven), contrast(fg, c.laneOdd));
  const trackRows = theme.tracks.map((hex, row) => {
    const token = trackToken(row);
    const p = clipColours(theme, row);
    const part = (rgb: readonly [number, number, number]): HTMLElement =>
      h('span', { class: 'g-part' }, swatch(`background: ${toHex(rgb)}`), toHex(rgb));
    return [
      name(token),
      td('', swatch(`background: var(${token})`)),
      valueCell(token, value(token)),
      td('', part(p.body)),
      td('', part(p.strip)),
      td('', part(p.core)),
      ratio(lanes(hex), 3),
      ratio(contrast(p.track, p.body), 3),
      ratio(contrast(c.text, p.strip), 4.5),
    ];
  });
  const tracks = section(
    'tracks',
    'Track colours',
    'The eight track colours, by row, and each as a clip draws it: the body (the colour over surface-1 at --alpha-clip-body), the name strip (over the body at --alpha-clip-strip) and the waveform core (toward --color-wave-lift). Then the edge on the lanes, the waveform on the body, and the name on the strip.',
    table(
      ['Token', '', 'Value', 'Body', 'Name strip', 'Waveform core', 'Edge on lanes', 'Wave on body', 'Name on strip'],
      trackRows,
    ),
  );

  // Checks ------------------------------------------------------------------------------
  const checks = contrastChecks(theme);
  const failing = checks.filter((k) => k.ratio < k.floor).length;
  const checkRows = checks.map((k) => [
    td('', k.subject),
    td('', k.on),
    td(
      '',
      h(
        'span',
        { class: 'g-sample', style: `color: ${toHex(k.fg)}; background: ${toHex(k.bg)}` },
        k.floor >= 4.5 ? 'Text' : '■ ━',
      ),
    ),
    ratio(k.ratio, k.floor),
    td('g-num', `${num(k.floor, 1)}:1`),
    td(k.ratio >= k.floor ? 'g-ok' : 'g-bad', k.ratio >= k.floor ? 'pass' : 'below'),
  ]);
  const separation = trackSeparation(theme).map((s) => [
    td('', s.group),
    td('', s.vision),
    td('g-mono', `${s.pair[0]} · ${s.pair[1]}`),
    td(s.deltaE >= s.floor ? 'g-num' : 'g-num g-bad', num(s.deltaE, 1)),
    td('g-num', s.floor === 0 ? 'none' : String(s.floor)),
  ]);
  const checkSection = section(
    'checks',
    'Contrast checks',
    `Every text and mark against what it sits on, with the WCAG floor Signal declares: 4.5:1 for text, 3:1 for marks and control edges. ${failing === 0 ? 'All pass in this theme.' : `${failing} below the floor in this theme.`} Then the track colours against each other as drawn (CIEDE2000, least pair), in normal vision and simulated protan, deutan and tritan vision.`,
    h(
      'div',
      { class: 'g-columns' },
      columns(['What', 'On', 'Sample', 'Contrast', 'Floor', ''], checkRows, 3, 'g-compact'),
      table(['Track colours', 'Vision', 'Closest pair', 'ΔE 2000', 'Floor'], separation, 'g-compact'),
    ),
  );

  // Primitives ---------------------------------------------------------------------------
  const semantic = new Set(tokenNames(theme));
  const primitiveRows = [...values.entries()]
    .filter(([token]) => !semantic.has(token))
    .map(([token, v]) => {
      shown.add(token);
      return [name(token), td('', swatch(`background: ${v}`)), td('g-mono', v)];
    });
  const primitives = section(
    'primitives',
    'Primitives',
    'The raw values the semantic colours point at. Components never read them, so theme.css leaves them out; they are shown here from the theme’s data.',
    columns(['Primitive', '', 'Value'], primitiveRows, 3, 'g-compact'),
  );

  // Alphas -------------------------------------------------------------------------------
  const alphaRows = (Object.keys(theme.alpha) as (keyof Theme['alpha'])[]).map((key) => {
    const token = alphaToken(key);
    return [
      name(token),
      valueCell(token, value(token)),
      td(
        '',
        h(
          'span',
          { class: 'g-alpha' },
          h('span', { class: 'g-alpha-fill', style: `opacity: var(${token})` }),
          h('span', { class: 'g-alpha-track', style: `opacity: var(${token})` }),
        ),
      ),
    ];
  });
  const alphas = section(
    'alpha',
    'Alphas',
    'Opacities, from 0 to 1. Each specimen is --color-text and track 1’s colour at that opacity over --color-surface-1.',
    columns(['Token', 'Value', 'Specimen'], alphaRows, 2, 'g-compact'),
  );

  // Type ---------------------------------------------------------------------------------
  const sample = 'Drums loop A · 5.1.1 · 124.00 BPM';
  const sizeRows = (Object.keys(theme.type.size) as (keyof Theme['type']['size'])[]).map((key) => {
    const token = textToken(key);
    return [
      name(token),
      valueCell(token, value(token)),
      td(
        '',
        h('span', { style: `font: var(--weight-medium) var(${token}) / var(--leading-tight) var(--font-ui)` }, sample),
      ),
      td(
        '',
        h(
          'span',
          { style: `font: var(--weight-medium) var(${token}) / var(--leading-tight) var(--font-mono)` },
          '5.1.1 0:07.742',
        ),
      ),
    ];
  });
  const otherType = [
    '--font-ui',
    '--font-mono',
    '--weight-regular',
    '--weight-medium',
    '--weight-bold',
    '--weight-heavy',
    '--leading-tight',
    '--leading-body',
    '--tracking-caps',
    '--tracking-tight',
    '--tracking-readout',
  ].map((token) => {
    const v = value(token);
    const specimen = token.startsWith('--weight')
      ? `font: var(${token}) var(--text-lg) var(--font-ui)`
      : token.startsWith('--font')
        ? `font: var(--weight-medium) var(--text-lg) var(${token})`
        : token.startsWith('--tracking')
          ? `font: var(--weight-bold) var(--text-sm) var(--font-ui); letter-spacing: var(${token}); text-transform: ${token === '--tracking-caps' ? 'uppercase' : 'none'}`
          : `font: var(--weight-medium) var(--text-sm) / var(${token}) var(--font-ui); display: inline-block; max-width: 22em; background: var(--color-surface-2)`;
    const text = token.startsWith('--leading')
      ? 'Two lines of text at this leading, to show the space between them.'
      : token.startsWith('--font-mono')
        ? '0123456789 bar.beat.16th'
        : 'Signal Ink — Snap 1/16';
    return [name(token), valueCell(token, v), td('', h('span', { style: specimen }, text))];
  });
  const type = section(
    'type',
    'Type',
    'Manrope for the interface and JetBrains Mono for numbers and readouts, both bundled (ADR-0029). The scale, then the families, weights, line heights and letter spacing.',
    table(['Token', 'Value', 'Interface', 'Mono'], sizeRows),
    table(['Token', 'Value', 'Specimen'], otherType),
  );

  // Space and radius -----------------------------------------------------------------------
  const spaceRows = theme.space.map((_, i) => {
    const token = spaceToken(i);
    return [
      name(token),
      valueCell(token, value(token)),
      td('', h('span', { class: 'g-bar', style: `width: var(${token})` })),
    ];
  });
  const radiusRows = (Object.keys(theme.radius) as (keyof Theme['radius'])[]).map((key) => {
    const token = radiusToken(key);
    return [
      name(token),
      valueCell(token, value(token)),
      td('', h('span', { class: 'g-radius', style: `border-radius: var(${token})` })),
    ];
  });
  const spaceAndRadius = section(
    'space',
    'Space and radius',
    'The spacing steps, and the corner radii.',
    h(
      'div',
      { class: 'g-columns' },
      table(['Space', 'Value', ''], spaceRows, 'g-compact'),
      table(['Radius', 'Value', ''], radiusRows, 'g-compact'),
    ),
  );

  // Sizes and levels of detail -------------------------------------------------------------
  const sizeTokens = (Object.keys(theme.size) as (keyof Theme['size'])[]).map((key) => {
    const token = sizeToken(key);
    return [
      name(token),
      valueCell(token, value(token)),
      td('', h('span', { class: 'g-bar g-bar--size', style: `width: var(${token})` })),
    ];
  });
  const lodRows = (Object.keys(theme.lod) as (keyof Theme['lod'])[]).map((key) => {
    const token = lodToken(key);
    return [name(token), valueCell(token, value(token))];
  });
  const sizes = section(
    'sizes',
    'Sizes',
    'The frame, controls, lines and rings, the clip’s parts and hit areas, presence, the playhead, marks and the ruler; then the levels of detail: below these widths and heights a clip leaves out a part.',
    h(
      'div',
      { class: 'g-columns g-columns--wide' },
      columns(['Token', 'Value', ''], sizeTokens, 3, 'g-compact'),
      table(['Level of detail', 'Value'], lodRows, 'g-compact'),
    ),
  );

  // Motion --------------------------------------------------------------------------------
  const zeroed = new Set<string>(reducedMotion);
  const motionRows = (Object.keys(theme.motion.duration) as (keyof Theme['motion']['duration'])[]).map((key) => {
    const token = motionToken(key);
    return [
      name(token),
      valueCell(token, value(token), zeroed.has(key) ? '0ms' : undefined),
      td('', zeroed.has(key) ? '0 ms with reduced motion' : 'kept: it is data'),
      td(
        '',
        h('span', { class: 'g-run' }, h('span', { class: 'g-run-dot', style: `transition-duration: var(${token})` })),
      ),
    ];
  });
  const easeRows = Object.entries(theme.motion.ease).map(([key, e]) => {
    const token = `--ease-${kebab(key)}`;
    return [
      name(token),
      valueCell(token, value(token)),
      td('', curve(e)),
      td(
        '',
        h(
          'span',
          { class: 'g-run' },
          h('span', {
            class: 'g-run-dot',
            style: `transition-duration: var(--motion-slow); transition-timing-function: var(${token})`,
          }),
        ),
      ),
    ];
  });
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const motion = section(
    'motion',
    'Motion',
    `Durations and easings. ${reduce ? 'Reduced motion is on here, so the decorative durations are 0 ms and the dots jump.' : 'Press Run to move each dot over its duration; with reduced motion the decorative ones jump.'}`,
    h('button', { class: 'btn', type: 'button', 'data-run': '' }, 'Run'),
    table(['Duration', 'Value', 'Reduced motion', ''], motionRows),
    table(['Easing', 'Value', 'Curve', ''], easeRows),
  );

  // The presence rule's numbers ------------------------------------------------------------
  const presenceRows = [...values.keys()]
    .filter((token) => /^--(presence|on-presence-contrast|check-presence)/.test(token))
    .map((token) => [name(token), valueCell(token, value(token))]);
  const rule = section(
    'presence-rule',
    'Presence rule',
    'The numbers derivePresence works with in this theme (ADR-0030): the lightness range, chroma and contrast a member’s colour is held to, the neutral hue, how text is drawn on it, and the separation the members’ colours keep.',
    table(['Token', 'Value'], presenceRows, 'g-compact'),
  );

  const all = [colours, tracks, checkSection, primitives, alphas, type, spaceAndRadius, sizes, motion, rule];
  const left = [...values.keys()].filter((token) => !shown.has(token));
  if (left.length > 0)
    all.push(
      section(
        'other',
        'Not shown above',
        'Tokens the gallery has no table for yet. Give each a place above.',
        table(
          ['Token', 'Value'],
          left.map((token) => [name(token), valueCell(token, values.get(token) ?? '')]),
        ),
      ),
    );
  for (const button of all.flatMap((s) => Array.from(s.querySelectorAll<HTMLButtonElement>('[data-run]'))))
    button.addEventListener('click', () => {
      for (const run of document.querySelectorAll('.g-run')) run.classList.toggle('g-run--on');
    });
  return all;
}

/** An easing as a curve from 0 to 1. */
function curve(e: Easing): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '-4 -4 48 48');
  svg.setAttribute('class', 'g-curve');
  const [x1, y1, x2, y2] = e;
  const p = (x: number, y: number): string => `${num(x * 40, 2)} ${num(40 - y * 40, 2)}`;
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', `M${p(0, 0)} C${p(x1, y1)} ${p(x2, y2)} ${p(1, 1)}`);
  const frame = document.createElementNS(ns, 'rect');
  frame.setAttribute('width', '40');
  frame.setAttribute('height', '40');
  frame.setAttribute('class', 'g-curve-frame');
  svg.append(frame, path);
  return svg;
}
