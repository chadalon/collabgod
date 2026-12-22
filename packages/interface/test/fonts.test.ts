// SPDX-License-Identifier: GPL-3.0-or-later
//
// The timeline asks for its fonts with text in every bundled subset (src/timeline/labels.ts),
// so a name in Latin Extended letters is not left drawn in a fallback face.

import { bundledFonts } from '@collabgod/design';
import { describe, expect, it } from 'vitest';
import { FONT_SAMPLE, loadLabelFonts } from '../src/timeline/labels';

/** Whether a code point is in a CSS unicode-range such as `U+0100-02BA,U+0304`. */
function inRange(range: string, code: number): boolean {
  return range.split(',').some((part) => {
    const [from, to] = part.trim().replace(/^U\+/i, '').split('-');
    const start = parseInt(from ?? '', 16);
    const end = to === undefined ? start : parseInt(to, 16);
    return code >= start && code <= end;
  });
}

describe('the label fonts', () => {
  it('ask for a letter in every subset the app bundles', () => {
    const codes = Array.from({ length: FONT_SAMPLE.length }, (_, i) => FONT_SAMPLE.charCodeAt(i));
    for (const font of bundledFonts) {
      expect(
        codes.some((code) => inRange(font.unicodeRange, code)),
        `${font.file}: the sample has no letter in it, so it would load only when a name needs it`,
      ).toBe(true);
    }
  });

  it('load each font with that sample', async () => {
    const asked: [string, string | undefined][] = [];
    await loadLabelFonts({ load: (font, text) => (asked.push([font, text]), Promise.resolve([])) }, [
      '500 12px Manrope',
      '11px "JetBrains Mono"',
    ]);
    expect(asked).toEqual([
      ['500 12px Manrope', FONT_SAMPLE],
      ['11px "JetBrains Mono"', FONT_SAMPLE],
    ]);
  });
});
