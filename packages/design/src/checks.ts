// SPDX-License-Identifier: GPL-3.0-or-later
//
// The checks a theme must pass, as Signal's page declares them (its swatch table and its
// colour-vision table): every text and mark against what it sits on, with a WCAG floor,
// and the track colours against each other as drawn, with a CIEDE2000 floor in normal
// vision and under protan and deutan simulation. The tests run them on every theme, and
// the gallery shows them.

import { contrast, deltaE, mix, over, parseHex, type Rgb, type Vision } from './colour';
import { derivePresence, presenceDefaults } from './presence';
import type { Theme } from './theme';

/** One colour on another, with the contrast it has and the least it may have. */
export interface ContrastCheck {
  /** What is drawn, such as `text-2` or `track-3 name`. */
  readonly subject: string;
  /** What it is drawn on, such as `surface-2` or `lanes`. */
  readonly on: string;
  readonly fg: Rgb;
  readonly bg: Rgb;
  readonly ratio: number;
  /** The WCAG 2.x floor: 4.5 for text, 3 for marks and control boundaries. */
  readonly floor: number;
}

/** A track's clip as drawn: its colour, body, name strip and waveform core. */
export interface ClipColours {
  readonly track: Rgb;
  /** The track colour at `alpha.clipBody` over `surface1`. */
  readonly body: Rgb;
  /** The track colour at `alpha.clipStrip` over the body. */
  readonly strip: Rgb;
  /** The waveform's core: the track colour moved toward `waveLift` by `alpha.waveLift`. */
  readonly core: Rgb;
}

/** Track `row`'s clip colours as a theme draws them (row 0 is track 1). */
export function clipColours(theme: Theme, row: number): ClipColours {
  const track = parseHex(theme.tracks[((row % 8) + 8) % 8] ?? theme.tracks[0]);
  const body = over(track, theme.alpha.clipBody, theme.colour.surface1);
  return {
    track,
    body,
    strip: over(track, theme.alpha.clipStrip, body),
    core: mix(track, theme.colour.waveLift, theme.alpha.waveLift),
  };
}

/** Every contrast check a theme must pass. */
export function contrastChecks(theme: Theme): ContrastCheck[] {
  const c = theme.colour;
  const checks: ContrastCheck[] = [];
  const evenLane = parseHex(c.laneEven);
  const oddLane = parseHex(c.laneOdd);
  /** `bg` null is `lanes`: whichever of the even and odd lane colours gives the lower ratio. */
  const add = (subject: string, on: string, fg: Rgb | string, bg: Rgb | string | null, floor: number): void => {
    const f = typeof fg === 'string' ? parseHex(fg) : fg;
    let b: Rgb;
    if (bg === null) b = contrast(f, oddLane) < contrast(f, evenLane) ? oddLane : evenLane;
    else b = typeof bg === 'string' ? parseHex(bg) : bg;
    checks.push({ subject, on, fg: f, bg: b, ratio: contrast(f, b), floor });
  };

  add('line-strong', 'lanes', c.lineStrong, null, 3);
  add('line-strong', 'surface-3', c.lineStrong, c.surface3, 3);
  add('line-strong', 'surface-4', c.lineStrong, c.surface4, 3);
  for (const [name, fg] of [
    ['text', c.text],
    ['text-2', c.text2],
    ['text-3', c.text3],
  ] as const) {
    add(name, 'lanes', fg, null, 4.5);
    add(name, 'surface-2', fg, c.surface2, 4.5);
    add(name, 'surface-4', fg, c.surface4, 4.5);
  }
  add('on-accent', 'accent', c.onAccent, c.accent, 4.5);
  add('text', 'toggle-on', c.text, c.toggleOn, 4.5);
  add('toggle-bar', 'toggle-on', c.toggleBar, c.toggleOn, 3);
  add('focus', 'focus-gap', c.focus, c.focusGap, 3);
  add('focus', 'surface-4', c.focus, c.surface4, 3);
  add('selection', 'lanes', c.selection, null, 3);
  add('selection', 'surface-2', c.selection, c.surface2, 3);
  add('on-selection', 'selection', c.onSelection, c.selection, 4.5);
  add('playhead', 'lanes', c.playhead, null, 3);
  add('loop', 'surface-1', c.loop, c.surface1, 3);
  add('danger', 'surface-2', c.danger, c.surface2, 4.5);
  add('danger', 'surface-3', c.danger, c.surface3, 4.5);
  add('ok', 'surface-1', c.ok, c.surface1, 3);

  for (let row = 0; row < 8; row++) {
    const p = clipColours(theme, row);
    const n = `track-${row + 1}`;
    add(`${n} edge`, 'lanes', p.track, null, 3);
    add(`${n} waveform`, `${n} body`, p.track, p.body, 3);
    add('text', `${n} name strip`, c.text, p.strip, 4.5);
  }

  presenceDefaults.forEach((stored, i) => {
    const d = derivePresence(stored, theme);
    const p = parseHex(d.colour);
    const letter = theme.presence.text === null ? p : parseHex(theme.presence.text);
    const n = `presence-${i + 1}`;
    add(n, 'lanes', p, null, theme.presence.contrast);
    add(`${n} tag text`, n, d.onColour, p, theme.presence.onContrast);
    add(`${n} avatar letter`, `${n} avatar`, letter, over(p, theme.alpha.avatarTint, c.avatarBg), 4.5);
    add(`${n} as text`, 'bg', letter, c.bg, 4.5);
  });
  return checks;
}

/** The least CIEDE2000 distance in a group of colours, and the pair it is between. */
export interface Separation {
  readonly group: string;
  readonly vision: Vision;
  readonly deltaE: number;
  readonly pair: readonly [string, string];
  /** The floor: 10 in normal vision and 6 under protan and deutan between tracks. Tritan is information only (0). */
  readonly floor: number;
}

/** Floors for the track colours against each other, as Signal's search used them. */
export const trackSeparationFloors: Readonly<Record<Vision, number>> = { normal: 10, protan: 6, deutan: 6, tritan: 0 };

/** The track colours against each other as drawn (name strip, waveform core, edge), in each kind of vision. */
export function trackSeparation(theme: Theme): Separation[] {
  const clips = Array.from({ length: 8 }, (_, row) => clipColours(theme, row));
  const groups: [string, (p: ClipColours) => Rgb][] = [
    ['name strip', (p) => p.strip],
    ['waveform core', (p) => p.core],
    ['edge', (p) => p.track],
  ];
  const out: Separation[] = [];
  for (const [group, part] of groups)
    for (const vision of ['normal', 'protan', 'deutan', 'tritan'] as const) {
      let least: Separation | undefined;
      for (const [i, x] of clips.entries())
        for (const [j, y] of clips.entries()) {
          if (j <= i) continue;
          const e = deltaE(part(x), part(y), vision);
          if (!least || e < least.deltaE)
            least = {
              group,
              vision,
              deltaE: e,
              pair: [`track-${i + 1}`, `track-${j + 1}`],
              floor: trackSeparationFloors[vision],
            };
        }
      if (least) out.push(least);
    }
  return out;
}
