// SPDX-License-Identifier: GPL-3.0-or-later
//
// The timeline asks for its fonts with text in every bundled subset (src/timeline/labels.ts),
// so a name in Latin Extended letters is not left drawn in a fallback face.

import { bundledFonts } from '@collabgod/design';
import { describe, expect, it } from 'vitest';
import { defaultPalette } from '../src/timeline/palette';
import { FONT_SAMPLE, fontFamilies, labelsUseFamily, loadLabelFonts, ShelfPacker } from '../src/timeline/labels';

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

describe('which faces draw the labels again', () => {
  const fonts = Object.values(defaultPalette.fonts);

  it('reads the families a CSS font names, unquoted', () => {
    expect(fontFamilies("700 11px 'Manrope', system-ui, sans-serif")).toEqual(['manrope', 'system-ui', 'sans-serif']);
    expect(fontFamilies('500 12.5px/1.2 "JetBrains Mono", monospace')).toEqual(['jetbrains mono', 'monospace']);
    expect(fontFamilies('bold')).toEqual([]);
  });

  it('is only a face in a family the labels are drawn in', () => {
    // As FontFace.family gives them: quoted or not.
    expect(labelsUseFamily('Manrope', fonts)).toBe(true);
    expect(labelsUseFamily('"JetBrains Mono"', fonts)).toBe(true);
    // A face the page loads for its own text changes no label.
    expect(labelsUseFamily('Inter', fonts)).toBe(false);
    expect(labelsUseFamily('Manrope Display', fonts)).toBe(false);
  });
});

describe('the label texture after a clear', () => {
  it('needs only the rows in use uploaded', () => {
    const packer = new ShelfPacker(2048, 2048);
    expect(packer.usedHeight).toBe(0);
    packer.place(100, 15);
    packer.place(200, 20);
    expect(packer.usedHeight).toBe(21);
    // A new shelf when the row is full.
    packer.place(2000, 10);
    expect(packer.usedHeight).toBe(32);
    packer.reset();
    expect(packer.usedHeight).toBe(0);
  });
});
