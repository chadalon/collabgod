// SPDX-License-Identifier: GPL-3.0-or-later
//
// How each theme draws a member (ADR-0030): the session stores one colour per member, and
// `derivePresence` gives the colour a theme draws them in, held to the theme's floors on
// the lanes and on every track's clip body. The table shows the five default colours and
// the edge cases (grey, near black, pale, pure yellow, brown, navy, sky) in every theme,
// each against the golden value the self-check holds every web view to, then how the rule
// got there in the theme on screen. Presence is drawn nowhere in the app until Phase 2.

import {
  checkPresenceGolden,
  contrast,
  derivePresence,
  hexToOklch,
  presenceGolden,
  presenceTestColours,
  type Theme,
  themes,
} from '@collabgod/design';
import { h, num, section, table, td } from './dom';

/** A member's tag and ring as `theme` draws them, on its lanes, with literal colours from its data. */
function chip(theme: Theme, stored: string): HTMLElement {
  const d = derivePresence(stored, theme);
  const golden = presenceGolden[theme.id]?.[stored];
  const agrees = golden !== undefined && golden.colour === d.colour && golden.onColour === d.onColour;
  const flags = [d.achromatic ? 'neutral hue' : '', d.turned ? 'turned' : '', d.gamutCut ? 'gamut cut' : '']
    .filter((f) => f !== '')
    .join(', ');
  return h(
    'div',
    { class: 'g-member', style: `background: ${theme.colour.laneEven}; color: ${theme.colour.text2}` },
    h(
      'span',
      {
        class: 'g-member-tag',
        style: `background: ${d.colour}; color: ${d.onColour}`,
      },
      'Theo',
    ),
    h('span', { class: 'g-member-ring', style: `border-color: ${d.colour}` }),
    h('span', { class: 'g-mono' }, d.colour),
    h(
      'span',
      {
        class: agrees ? 'g-ok' : 'g-bad',
        style: `color: ${agrees ? theme.colour.ok : theme.colour.danger}`,
        title: agrees ? 'As the golden value' : 'Not the golden value',
      },
      agrees ? '✓' : `✗ ${golden?.colour ?? 'no golden value'}`,
    ),
    flags === '' ? null : h('span', { class: 'g-note', style: `color: ${theme.colour.text3}` }, flags),
  );
}

export function presenceSection(theme: Theme): HTMLElement {
  const differences = checkPresenceGolden(themes);
  const all = table(
    ['Stored', ...themes.map((t) => t.name)],
    presenceTestColours.map(({ stored, label }) => [
      td(
        '',
        h(
          'span',
          { class: 'g-part' },
          h('span', { class: 'g-swatch', style: `background: ${stored}` }),
          h('span', { class: 'g-mono' }, stored),
        ),
        h('div', { class: 'g-note' }, label),
      ),
      ...themes.map((t) => td('', chip(t, stored))),
    ]),
    'g-presence',
  );

  const detail = table(
    [
      'Stored',
      'Drawn',
      'OKLCH stored',
      'OKLCH drawn',
      'Steps',
      'On lanes',
      'On clip bodies (worst)',
      'Tag text',
      'Floors',
    ],
    presenceTestColours.map(({ stored }) => {
      const d = derivePresence(stored, theme);
      const o = hexToOklch(stored);
      const oklch = (l: number, c: number, hue: number): string => `${num(l, 3)} ${num(c, 3)} ${num(hue, 1)}`;
      const floor = theme.presence.contrast;
      return [
        td('g-mono', stored),
        td(
          '',
          h('span', { class: 'g-part' }, h('span', { class: 'g-swatch', style: `background: ${d.colour}` }), d.colour),
        ),
        td('g-mono', oklch(o.l, o.c, o.h)),
        td('g-mono', oklch(d.l, d.c, d.h)),
        td('g-num', String(d.steps)),
        td(d.lane >= floor ? 'g-num' : 'g-num g-bad', `${num(d.lane, 2)}:1`),
        td(d.body >= floor ? 'g-num' : 'g-num g-bad', `${num(d.body, 2)}:1 (track ${d.worstBody + 1})`),
        td('g-num', `${num(contrast(d.onColour, d.colour), 2)}:1`),
        td(d.ok ? 'g-ok' : 'g-bad', d.ok ? 'met' : 'not met'),
      ];
    }),
  );

  return section(
    'presence',
    'Presence colours',
    `A member's stored colour, as each theme draws it: a tag with their name and a ring, on that theme's lanes. ✓ means derivePresence gave the golden value the self-check also asks every web view for. ${differences.length === 0 ? 'Every theme agrees with its golden values.' : `${differences.length} differences from the golden values: ${differences.join('; ')}`}`,
    all,
    h('h3', {}, `How ${theme.name} got there`),
    h(
      'p',
      { class: 'g-intro' },
      `Floors in ${theme.name}: ${num(theme.presence.contrast, 1)}:1 on the lanes and on every clip body, ${num(theme.presence.onContrast, 1)}:1 for text on the colour. Lightness moves ${theme.presence.lDir > 0 ? 'up' : 'down'} in steps of ${num(theme.presence.lStep, 3)} until they are met.`,
    ),
    detail,
  );
}
