// SPDX-License-Identifier: GPL-3.0-or-later
//
// Golden values for the presence rule: the colour each theme draws, and the text on it,
// for the twelve stored colours Signal's page shows (the five defaults and seven edge
// cases). They were worked out by Signal's own script (docs/design/directions/signal.html)
// and match this package's port bit for bit. The tests check them in Node, and the
// self-check (`--bridge-check`) in WKWebView, WebView2 and WebKitGTK, because every
// machine must draw a member the same way and JavaScriptCore and V8 approximate
// Math.cbrt, pow, atan2, sin and cos each in their own way.

import { derivePresence, presenceDefaults } from './presence';
import type { Hex, Theme } from './theme';

/** The stored colours the golden values cover: the defaults, then the edge cases. */
export const presenceTestColours: readonly { readonly stored: Hex; readonly label: string }[] = [
  ...presenceDefaults.map((stored, i) => ({
    stored,
    label: `default ${i + 1}, ${['cyan', 'pink', 'mint', 'orange', 'blue'][i] ?? ''}`,
  })),
  { stored: '#808080', label: 'mid grey' },
  { stored: '#1b1b1b', label: 'very dark' },
  { stored: '#f5f5dc', label: 'pale (beige)' },
  { stored: '#ffff00', label: 'pure yellow' },
  { stored: '#7c4a1e', label: 'brown' },
  { stored: '#1e3a8a', label: 'navy' },
  { stored: '#7dd3fc', label: 'sky' },
];

/** By theme id, then stored colour: what `derivePresence` must give. */
export const presenceGolden: Readonly<
  Record<string, Readonly<Record<Hex, { readonly colour: Hex; readonly onColour: Hex }>>>
> = {
  ink: {
    '#00e8f9': { colour: '#00e8f9', onColour: '#0b0d12' },
    '#ff8dbe': { colour: '#ff8dbe', onColour: '#0b0d12' },
    '#00f39a': { colour: '#00f39a', onColour: '#0b0d12' },
    '#ff9460': { colour: '#ff9460', onColour: '#0b0d12' },
    '#60b9ff': { colour: '#60b9ff', onColour: '#0b0d12' },
    '#808080': { colour: '#bfa0ff', onColour: '#0b0d12' },
    '#1b1b1b': { colour: '#bfa0ff', onColour: '#0b0d12' },
    '#f5f5dc': { colour: '#dcd400', onColour: '#0b0d12' },
    '#ffff00': { colour: '#d7d700', onColour: '#0b0d12' },
    '#7c4a1e': { colour: '#ff9838', onColour: '#0b0d12' },
    '#1e3a8a': { colour: '#8cafff', onColour: '#0b0d12' },
    '#7dd3fc': { colour: '#00c1ff', onColour: '#0b0d12' },
  },
  velvet: {
    '#00e8f9': { colour: '#00deee', onColour: '#18041a' },
    '#ff8dbe': { colour: '#ff87bb', onColour: '#18041a' },
    '#00f39a': { colour: '#32e696', onColour: '#18041a' },
    '#ff9460': { colour: '#ff8f57', onColour: '#18041a' },
    '#60b9ff': { colour: '#4eb3ff', onColour: '#18041a' },
    '#808080': { colour: '#bc9cff', onColour: '#18041a' },
    '#1b1b1b': { colour: '#bc9cff', onColour: '#18041a' },
    '#f5f5dc': { colour: '#d2ca00', onColour: '#18041a' },
    '#ffff00': { colour: '#cdcd00', onColour: '#18041a' },
    '#7c4a1e': { colour: '#ff9326', onColour: '#18041a' },
    '#1e3a8a': { colour: '#87abff', onColour: '#18041a' },
    '#7dd3fc': { colour: '#00c1ff', onColour: '#18041a' },
  },
  daylight: {
    '#00e8f9': { colour: '#007781', onColour: '#ffffff' },
    '#ff8dbe': { colour: '#bc0071', onColour: '#ffffff' },
    '#00f39a': { colour: '#007d4d', onColour: '#ffffff' },
    '#ff9460': { colour: '#aa4600', onColour: '#ffffff' },
    '#60b9ff': { colour: '#006eae', onColour: '#ffffff' },
    '#808080': { colour: '#7c3ad3', onColour: '#ffffff' },
    '#1b1b1b': { colour: '#7c3ad3', onColour: '#ffffff' },
    '#f5f5dc': { colour: '#716c00', onColour: '#ffffff' },
    '#ffff00': { colour: '#6e6e00', onColour: '#ffffff' },
    '#7c4a1e': { colour: '#9c5400', onColour: '#ffffff' },
    '#1e3a8a': { colour: '#1b41ce', onColour: '#ffffff' },
    '#7dd3fc': { colour: '#007399', onColour: '#ffffff' },
  },
};

/**
 * Derives every golden stored colour in each theme that has golden values, and returns
 * one line for each that differs (empty when all agree), such as
 * `velvet #808080: #bd9ef9 on #18041a, expected #bc9df8 on #18041a`.
 */
export function checkPresenceGolden(themes: readonly Theme[]): string[] {
  const out: string[] = [];
  for (const theme of themes) {
    const expected = presenceGolden[theme.id];
    if (!expected) continue;
    for (const [stored, want] of Object.entries(expected)) {
      const got = derivePresence(stored, theme);
      if (got.colour !== want.colour || got.onColour !== want.onColour)
        out.push(
          `${theme.id} ${stored}: ${got.colour} on ${got.onColour}, expected ${want.colour} on ${want.onColour}`,
        );
    }
  }
  return out;
}
