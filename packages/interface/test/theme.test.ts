// SPDX-License-Identifier: GPL-3.0-or-later

import { backgroundColour } from '@collabgod/bridge';
import { bundledFonts, ink } from '@collabgod/design';
import { describe, expect, it } from 'vitest';
import jetBrainsMonoMetadata from '@fontsource-variable/jetbrains-mono/metadata.json';
import jetBrainsMonoRanges from '@fontsource-variable/jetbrains-mono/unicode.json';
import manropeMetadata from '@fontsource-variable/manrope/metadata.json';
import manropeRanges from '@fontsource-variable/manrope/unicode.json';

describe('the shipped theme', () => {
  it("is drawn on the contract's background colour, which the web view and the window use", () => {
    expect(ink.colour.bg).toBe(backgroundColour);
  });
});

describe('the bundled fonts', () => {
  const packages: Record<string, { ranges: Record<string, string>; metadata: typeof manropeMetadata }> = {
    '@fontsource-variable/manrope': { ranges: manropeRanges, metadata: manropeMetadata },
    '@fontsource-variable/jetbrains-mono': { ranges: jetBrainsMonoRanges, metadata: jetBrainsMonoMetadata },
  };

  it.each(bundledFonts.map((f) => [f.file, f] as const))(
    '%s has the family, unicode range and weights its package gives it',
    (file, font) => {
      const source = packages[font.package];
      expect(source, font.package).toBeDefined();
      expect(file).toBe(`${source?.metadata.id}-${font.subset}-wght-normal.woff2`);
      expect(font.family).toBe(source?.metadata.family);
      expect(font.unicodeRange).toBe(source?.ranges[font.subset]);
      expect(font.weight.map(String)).toEqual([source?.metadata.variable.wght.min, source?.metadata.variable.wght.max]);
    },
  );
});
