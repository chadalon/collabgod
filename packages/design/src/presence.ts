// SPDX-License-Identifier: GPL-3.0-or-later
//
// Presence colours (ADR-0030). The session stores one #rrggbb per member, shared by
// everyone: it is their identity in every theme. A theme never swaps it for a palette
// entry. It derives what it draws from it with this rule and its own `presence` values:
// keep the stored OKLCH hue, start at the hue's most vivid lightness (the sRGB gamut cusp)
// clamped into the theme's band, ask for the theme's chroma and let the sRGB edge lower it
// at constant lightness and hue, then step lightness until the colour meets the theme's
// floor on both lanes and every track's clip body, and one of the two on-colours reaches
// the text floor on it.
//
// Ported from Signal's page (derivePresence, docs/design/directions/signal.html), keeping
// the order of every operation. It is pure: the same stored colour and theme give the same
// answer whatever was asked before. JavaScriptCore and V8 must agree on it too, which the
// golden values in presenceGolden.ts check in Node and in the real web views.

import { contrast, cuspL, hexToOklch, type Oklch, oklchToHex, over, parseHex, type Rgb, rgbOf, toHex } from './colour';
import type { Hex, PresenceRule, Theme } from './theme';

/**
 * The default stored colours, given to members in turn: cyan, pink, mint, orange, blue.
 * Stored as Ink draws them, with hues 40 degrees or more apart. Five is the most that pass
 * every check in all three of Signal's themes.
 */
export const presenceDefaults: readonly Hex[] = ['#00e8f9', '#ff8dbe', '#00f39a', '#ff9460', '#60b9ff'];

/** What the rule reads from a theme, as numbers and sRGB channels. */
export interface PresenceInputs {
  readonly rule: PresenceRule;
  readonly onDark: Rgb;
  readonly onLight: Rgb;
  /** The even and odd lane colours. */
  readonly lanes: readonly Rgb[];
  /** Each track's clip body: its colour at the body alpha over `surface1`. */
  readonly bodies: readonly Rgb[];
}

/** The rule's inputs from a theme. */
export function presenceInputs(theme: Theme): PresenceInputs {
  const s1 = parseHex(theme.colour.surface1);
  return {
    rule: theme.presence,
    onDark: parseHex(theme.colour.onPresenceDark),
    onLight: parseHex(theme.colour.onPresenceLight),
    lanes: [parseHex(theme.colour.laneEven), parseHex(theme.colour.laneOdd)],
    bodies: theme.tracks.map((c) => over(c, theme.alpha.clipBody, s1)),
  };
}

/**
 * The hue a stored colour keeps. Its own when its chroma is `cHued` or more. None under
 * `cNeutral` (greys, black, white): the neutral hue. In between, the hue turns from the
 * neutral hue to its own along the shorter arc as chroma rises, so two stored colours a
 * hair apart are never two people. The one seam is the hue opposite the neutral one.
 */
export function identityHue(o: Oklch, rule: PresenceRule): number {
  if (o.c <= rule.cNeutral) return rule.hNeutral;
  if (o.c >= rule.cHued) return o.h;
  const t = (o.c - rule.cNeutral) / (rule.cHued - rule.cNeutral);
  const d = ((((o.h - rule.hNeutral) % 360) + 540) % 360) - 180; // signed shorter arc, -180 to 180
  return (((rule.hNeutral + t * d) % 360) + 360) % 360;
}

/** A member's colour as a theme draws it, and how the rule got there. */
export interface DerivedPresence {
  /** The colour to draw, `#rrggbb`. Set it as `--presence`, or per instance in the shader. */
  readonly colour: Hex;
  /** Text on it: whichever of the theme's on-presence colours reads better. Set it as `--on-presence`. */
  readonly onColour: Hex;
  /** The contrast of `onColour` on `colour`. */
  readonly text: number;
  readonly stored: Hex;
  readonly storedOklch: Oklch;
  /** OKLCH of the colour drawn, before rounding to 8 bits. */
  readonly l: number;
  readonly c: number;
  readonly h: number;
  /** The stored colour had no hue of its own, and is drawn at the neutral hue. */
  readonly achromatic: boolean;
  /** The stored colour had a little hue, turned part way toward the neutral hue. */
  readonly turned: boolean;
  /** sRGB could not show the chroma asked for at this lightness and hue. */
  readonly gamutCut: boolean;
  /** How many lightness steps it took to meet the floors. */
  readonly steps: number;
  /** The lowest contrast against the lanes, and against the clip bodies, and which track's body that was. */
  readonly lane: number;
  readonly body: number;
  readonly worstBody: number;
  /** Whether it met the theme's floors. If no step does, the last attempt is returned with this false. */
  readonly ok: boolean;
}

/** Derives the colour `theme` draws a member in from the colour the session stores for them. */
export function derivePresence(storedHex: Hex, theme: Theme): DerivedPresence {
  return deriveFrom(storedHex, presenceInputs(theme));
}

/** `derivePresence` with the theme's inputs worked out already, for deriving many members at once. */
export function deriveFrom(storedHex: Hex, k: PresenceInputs): DerivedPresence {
  const r = k.rule;
  const o = hexToOklch(storedHex);
  const achromatic = o.c <= r.cNeutral; // no hue to keep: greys, black, white
  const turned = !achromatic && o.c < r.cHued; // a little hue: turned part way to the neutral hue
  const h = identityHue(o, r);
  const l0 = Math.min(r.lMax, Math.max(r.lMin, cuspL(h)));
  let out: DerivedPresence | undefined;
  for (let i = 0; i <= 60; i++) {
    const L = l0 + r.lDir * r.lStep * i;
    if (L < 0 || L > 1) break;
    const g = oklchToHex(L, r.c, h);
    const rgb = rgbOf(g.hex);
    const lane = Math.min(...k.lanes.map((b) => contrast(rgb, b)));
    const body = Math.min(...k.bodies.map((b) => contrast(rgb, b)));
    const tDark = contrast(k.onDark, rgb);
    const tLight = contrast(k.onLight, rgb);
    const text = Math.max(tDark, tLight);
    const ok = Math.min(lane, body) >= r.contrast && text >= r.onContrast;
    out = {
      colour: g.hex,
      onColour: toHex(tDark >= tLight ? k.onDark : k.onLight),
      text,
      stored: storedHex,
      storedOklch: o,
      l: L,
      c: g.c,
      h,
      achromatic,
      turned,
      gamutCut: g.c < r.c - 1e-4,
      steps: i,
      lane,
      body,
      worstBody: k.bodies.findIndex((b) => contrast(rgb, b) === body),
      ok,
    };
    if (ok) break;
  }
  if (!out) throw new RangeError(`No lightness to try for ${storedHex}`);
  return out;
}
