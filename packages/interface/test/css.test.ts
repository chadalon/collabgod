// SPDX-License-Identifier: GPL-3.0-or-later
//
// The product's CSS against the oldest web view the app supports, Safari 15.0's WebKit on
// macOS 12 (#145), as shaders.test.ts checks the GLSL: index.html's <style>, the components
// in src/app.css and every theme as build.mjs writes it. WebKit drops a rule, or a whole
// declaration, that it cannot parse, so a newer construct fails quietly there and only
// there. And the components read tokens only (ADR-0028): no literal colour, length or
// duration, and no token that the theme does not set.

import { fontFaceCss, ink, themeCss, themes, tokenNames } from '@collabgod/design';
import { describe, expect, it } from 'vitest';
import html from '../index.html?raw';
import appCss from '../src/app.css?raw';

/** The contents of index.html's <style> elements. */
const inlineCss = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1] ?? '').join('\n');

const sheets: readonly (readonly [string, string])[] = [
  ['index.html', inlineCss],
  ['src/app.css', appCss],
  ...themes.map((t) => [`theme.css (${t.name})`, fontFaceCss('fonts/') + themeCss(t)] as const),
];

/** CSS without its comments and the text of its strings, which say nothing to the parser. */
function strip(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/'[^'\n]*'|"[^"\n]*"/g, "''");
}

interface Block {
  /** The selector or at-rule before the brace. */
  readonly prelude: string;
  /** Its declarations, without any nested block. */
  readonly declarations: string;
  /** The at-rules it is inside, outermost first. */
  readonly within: readonly string[];
  /** A block inside a style rule: CSS nesting. */
  readonly nested: boolean;
}

/** Every block in a sheet, by its braces. */
function blocks(css: string): Block[] {
  const found: Block[] = [];
  const stack: { prelude: string; declarations: string; nested: boolean }[] = [];
  let text = '';
  for (const c of strip(css)) {
    if (c === '{') {
      const prelude = text.trim().split(';').pop()?.trim() ?? '';
      const parent = stack.at(-1);
      if (parent !== undefined) parent.declarations += text.slice(0, text.length - prelude.length);
      // A rule inside a style rule is nesting; inside @media, @supports or @keyframes it is not.
      const nested = parent !== undefined && !parent.prelude.startsWith('@');
      stack.push({ prelude, declarations: '', nested });
      text = '';
    } else if (c === '}') {
      const block = stack.pop();
      if (block === undefined) throw new Error('unbalanced braces');
      block.declarations += text;
      found.push({ ...block, within: stack.map((b) => b.prelude).filter((p) => p.startsWith('@')) });
      text = '';
    } else text += c;
  }
  expect(stack).toEqual([]);
  return found;
}

/** Constructs Safari 15.0 does not parse, with the version that first does. */
const tooNew: readonly (readonly [RegExp, string])[] = [
  [/\bcolor-mix\(/, 'color-mix() (Safari 16.2)'],
  [/:has\(/, ':has() (Safari 15.4)'],
  [/@container\b/, '@container (Safari 16)'],
  [/@layer\b/, '@layer (Safari 15.4)'],
  [/@property\b/, '@property (Safari 16.4)'],
  [/\b(ok)?(lab|lch)\(/, 'lab(), lch(), oklab() and oklch() (Safari 15.4)'],
  [/\b(hwb|color)\(/, 'hwb() and color() (Safari 15)'],
  [/\b(svh|lvh|dvh|svw|lvw|dvw)\b/, 'small, large and dynamic viewport units (Safari 15.4)'],
  [/\btext-wrap\b/, 'text-wrap (Safari 17.4)'],
  [/\b(round|mod|rem)\(/, 'stepped value functions (Safari 15.4)'],
];

describe('the product CSS', () => {
  it.each(sheets)('%s uses nothing newer than Safari 15.0', (_, css) => {
    const text = strip(css);
    for (const [pattern, what] of tooNew) expect(text, what).not.toMatch(pattern);
    for (const block of blocks(css)) {
      expect(block.nested, `nested rule: ${block.prelude}`).toBe(false);
      expect(block.prelude, `nesting selector: ${block.prelude}`).not.toMatch(/&/);
      // WebKit before 15.4 drops a whole rule that names :focus-visible.
      if (!block.prelude.startsWith('@') && block.prelude.includes(':focus-visible'))
        expect(block.within, `${block.prelude} outside @supports selector(:focus-visible)`).toContain(
          '@supports selector(:focus-visible)',
        );
    }
  });

  it('finds nesting and an unguarded :focus-visible, which it is there to catch', () => {
    const nesting = blocks('.a { color: red; .b { color: blue } }');
    expect(nesting.some((b) => b.nested)).toBe(true);
    const guarded = blocks('@supports selector(:focus-visible) { :focus-visible { outline: none } }');
    expect(guarded.find((b) => b.prelude === ':focus-visible')?.within).toEqual(['@supports selector(:focus-visible)']);
    const media = blocks('@media (prefers-reduced-motion: reduce) { :root { --a: 0 } }');
    expect(media.every((b) => !b.nested)).toBe(true);
  });
});

/** The custom properties app.css defines for itself. */
const ownProperties = new Set([...strip(appCss).matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]));

/** Colours and lengths as literals: the components take them from tokens. */
const literals: readonly (readonly [RegExp, string])[] = [
  [/#[0-9a-fA-F]{3,8}\b/, 'a hex colour'],
  [/\b(rgba?|hsla?)\(/, 'an rgb() or hsl() colour'],
  [/\b(black|white|red|green|blue|yellow|orange|grey|gray|silver)\b/, 'a named colour'],
  [/\b\d*\.?\d+(px|rem|em|pt|ms|s)\b/, 'a length or a duration'],
  [/\b\d*\.?\d+(ch|vw|vh|vmin|vmax|deg|turn|rad)\b/, 'a character, viewport or angle size'],
];

/**
 * What a value may hold that looks like a size but is not one the design sets: a field's or
 * a readout's width in characters, which fits its digits in tabular mono at any font size;
 * the whole window; and a glyph turned on its corner or flipped. Removed before the check.
 * Percentages are proportions of the layout (100%, centring at 50%) and are not checked.
 */
function withoutAllowed(property: string, value: string): string {
  let v = value.replace(/\b100v[wh]\b/g, '');
  if (/^(min-|max-)?width$/.test(property)) v = v.replace(/\b\d+(\.\d+)?ch\b/g, '');
  if (property === 'transform') v = v.replace(/\brotate\((45|90|180)deg\)/g, '');
  return v;
}

describe('the components (src/app.css)', () => {
  it('finds a size in characters, a viewport or an angle where it is not allowed', () => {
    const has = (property: string, value: string) =>
      literals.some(([pattern]) => pattern.test(withoutAllowed(property, value)));
    expect(has('min-width', '7ch')).toBe(false);
    expect(has('max-width', 'calc(100vw - 2 * var(--space-3))')).toBe(false);
    expect(has('transform', 'rotate(45deg)')).toBe(false);
    expect(has('padding', '2ch')).toBe(true);
    expect(has('height', '50vh')).toBe(true);
    expect(has('transform', 'rotate(30deg)')).toBe(true);
    expect(has('margin', '1.5em')).toBe(true);
  });

  it('write no colour, length or duration: they read tokens', () => {
    for (const block of blocks(appCss)) {
      // A keyframe's selectors and the at-rules are not values.
      for (const declaration of block.declarations.split(';')) {
        const colon = declaration.indexOf(':');
        if (colon < 0) continue;
        const value = declaration.slice(colon + 1);
        const checked = withoutAllowed(declaration.slice(0, colon).trim(), value);
        for (const [pattern, what] of literals)
          expect(checked, `${block.prelude} { ${declaration.trim()} } has ${what}`).not.toMatch(pattern);
        if (/^\s*opacity\s*$/.test(declaration.slice(0, colon)))
          expect(value.trim(), `${block.prelude}: an opacity is an alpha token, or 0 or 1`).toMatch(
            /^(var\(--alpha-[a-z-]+\)|0|1)$/,
          );
      }
    }
  });

  it('read only tokens the shipped theme sets, or their own', () => {
    const tokens = new Set(tokenNames(ink));
    for (const [, name] of strip(appCss).matchAll(/var\((--[a-z0-9-]+)/g)) {
      expect(tokens.has(name ?? '') || ownProperties.has(name), `${name ?? ''} is not a token`).toBe(true);
    }
  });

  it('read every token the same way in every theme', () => {
    const names = tokenNames(ink).filter((n) => n !== '--presence-text');
    for (const theme of themes) expect(tokenNames(theme).filter((n) => n !== '--presence-text')).toEqual(names);
  });
});
