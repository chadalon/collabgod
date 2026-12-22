// SPDX-License-Identifier: GPL-3.0-or-later
//
// Colour maths in plain JavaScript: hex parsing, WCAG contrast, OKLab and OKLCH (Björn
// Ottosson's published matrices), gamut mapping by lowering chroma at constant lightness
// and hue, the gamut cusp of a hue, CIELAB and CIEDE2000, and colour-vision simulation
// (Machado 2009). Ported from Signal's page (docs/design/directions/signal.html), keeping
// the order of every operation, so the numbers are the ones the direction was checked with.
//
// Nothing here uses CSS colour functions such as oklch() or color-mix(), which Safari 15.0
// does not have. The functions are pure: the same input gives the same output whatever was
// asked before, which presence colours rely on (ADR-0030).

/** sRGB channels from 0 to 255, not rounded. */
export type Rgb = readonly [number, number, number];

/** Straight (not premultiplied) RGBA from 0 to 1, as the timeline's shaders take it. */
export type Rgba = readonly [number, number, number, number];

/** A colour as `#rrggbb` (or `#rgb`) or as sRGB channels. */
export type Colour = string | Rgb;

/** OKLCH: lightness 0 to 1, chroma from 0, hue in degrees from 0 to 360. */
export interface Oklch {
  readonly l: number;
  readonly c: number;
  readonly h: number;
}

const HEX = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

/** Whether a string is `#rgb` or `#rrggbb`. */
export function isHex(value: string): boolean {
  return HEX.test(value);
}

/** `#rgb` or `#rrggbb` as sRGB channels from 0 to 255. Throws on anything else. */
export function parseHex(hex: string): Rgb {
  if (!HEX.test(hex)) throw new RangeError(`Not a #rrggbb colour: ${hex}`);
  let digits = hex.slice(1);
  if (digits.length === 3) digits = digits.replace(/./g, (x) => x + x);
  const n = Number.parseInt(digits, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** sRGB channels as `#rrggbb`, each rounded to the nearest 8-bit step and kept from 0 to 255. */
export function toHex(rgb: Rgb): string {
  return (
    '#' +
    rgb
      .map((v) =>
        Math.min(255, Math.max(0, Math.round(v)))
          .toString(16)
          .padStart(2, '0'),
      )
      .join('')
  );
}

/** A colour as sRGB channels. */
export function rgbOf(colour: Colour): Rgb {
  return typeof colour === 'string' ? parseHex(colour) : colour;
}

/** `#rrggbb` and an alpha as straight RGBA from 0 to 1. */
export function hexToRgba(hex: string, alpha = 1): Rgba {
  const [r, g, b] = parseHex(hex);
  return [r / 255, g / 255, b / 255, alpha];
}

/** `fg` at `alpha` over `bg`, as sRGB channels (not rounded). */
export function over(fg: Colour, alpha: number, bg: Colour): Rgb {
  const f = rgbOf(fg);
  const b = rgbOf(bg);
  return [f[0] * alpha + b[0] * (1 - alpha), f[1] * alpha + b[1] * (1 - alpha), f[2] * alpha + b[2] * (1 - alpha)];
}

/** `a` moved toward `b` by `t`, in sRGB (not rounded). */
export function mix(a: Colour, b: Colour, t: number): Rgb {
  const x = rgbOf(a);
  const y = rgbOf(b);
  return [x[0] + (y[0] - x[0]) * t, x[1] + (y[1] - x[1]) * t, x[2] + (y[2] - x[2]) * t];
}

/** An sRGB channel from 0 to 255 as linear light from 0 to 1. */
export function srgbToLinear(v: number): number {
  v /= 255;
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

/** Linear light as an sRGB channel from 0 to 255, clamped to the range first. */
export function linearToSrgb(v: number): number {
  v = Math.min(1, Math.max(0, v));
  return 255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055);
}

/** WCAG 2.x relative luminance. */
export function luminance(colour: Colour): number {
  const a = rgbOf(colour);
  return 0.2126 * srgbToLinear(a[0]) + 0.7152 * srgbToLinear(a[1]) + 0.0722 * srgbToLinear(a[2]);
}

/** WCAG 2.x contrast ratio, from 1 to 21. */
export function contrast(a: Colour, b: Colour): number {
  const x = luminance(a);
  const y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

// ------------------------------------------------------------------------- OKLab, OKLCH

/** Linear sRGB as OKLCH. */
export function linearToOklch(r: number, g: number, b: number): Oklch {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return { l: L, c: Math.hypot(A, B), h: ((Math.atan2(B, A) * 180) / Math.PI + 360) % 360 };
}

/** A colour as OKLCH. */
export function hexToOklch(colour: Colour): Oklch {
  const [r, g, b] = rgbOf(colour);
  return linearToOklch(srgbToLinear(r), srgbToLinear(g), srgbToLinear(b));
}

/** OKLCH as linear sRGB, not clamped: a channel outside 0 to 1 means sRGB cannot show it. */
export function oklchToLinear(L: number, C: number, h: number): [number, number, number] {
  const a = C * Math.cos((h * Math.PI) / 180);
  const b = C * Math.sin((h * Math.PI) / 180);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

/** Whether sRGB can show an OKLCH colour, within 1e-5 on each linear channel. */
export function inGamut(L: number, C: number, h: number): boolean {
  return oklchToLinear(L, C, h).every((v) => v >= -1e-5 && v <= 1 + 1e-5);
}

/** The most chroma sRGB can show at this lightness and hue: a 22-step binary search on chroma from 0 to 0.37. */
export function maxChroma(L: number, h: number): number {
  let lo = 0;
  let hi = 0.37;
  for (let i = 0; i < 22; i++) {
    const mid = (lo + hi) / 2;
    if (inGamut(L, mid, h)) lo = mid;
    else hi = mid;
  }
  return lo;
}

/**
 * OKLCH as `#rrggbb`, gamut mapped: lightness and hue are kept exactly and chroma is lowered
 * until sRGB can show it. A channel is never clipped, which would shift hue and lightness.
 * Returns the hex and the chroma it got.
 */
export function oklchToHex(L: number, C: number, h: number): { readonly hex: string; readonly c: number } {
  L = Math.min(1, Math.max(0, L));
  const c = inGamut(L, C, h) ? C : Math.min(C, maxChroma(L, h));
  const [r, g, b] = oklchToLinear(L, c, h);
  return { hex: toHex([linearToSrgb(r), linearToSrgb(g), linearToSrgb(b)]), c };
}

/** The circular distance between two hues, in degrees from 0 to 180. */
export function hueDistance(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return Math.min(d, 360 - d);
}

// --------------------------------------------------------------------------- gamut cusp
//
// The lightness at which a hue is most vivid in sRGB (its cusp). The most chromatic sRGB
// colour of any hue has one channel at 1 and one at 0, so it lies on the rim of the RGB
// cube: red, yellow, green, cyan, blue, magenta and back. OKLCH hue rises along that rim
// except for a fold just before pure blue, where it turns back for 0.15 degrees, so a hue
// near 264.1 is found three times on the rim. The rim is split once, on first use, into
// runs where hue only rises or only falls, and cuspL bisects the runs that hold the hue.
// No cache of answers and no assumption about the shape of chroma against L: the same h
// gives the same L whatever was asked before. Inside the fold the true cusp jumps (from a
// blue with some green at L 0.49 to pure blue at L 0.45); there, and only there, L blends
// from the rising run below the fold to the one above it, by the hue's place across the
// fold, so L is continuous in hue.

const RED: Rgb = [1, 0, 0];
const RIM: readonly Rgb[] = [RED, [1, 1, 0], [0, 1, 0], [0, 1, 1], [0, 0, 1], [1, 0, 1]];

function rimAt(s: number): Rgb {
  const i = Math.floor(s);
  const f = s - i;
  const a = RIM[i % 6] ?? RED;
  const b = RIM[(i + 1) % 6] ?? RED;
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
}

const oklchOfRim = (s: number): Oklch => {
  const [r, g, b] = rimAt(s);
  return linearToOklch(r, g, b);
};

const RIM_H0 = linearToOklch(1, 0, 0).h;
/** Hue measured from red's, so the rim runs from 0 to 360. */
const relHue = (h: number): number => (((h - RIM_H0) % 360) + 360) % 360;
const rimHue = (s: number): number => (s >= 6 ? 360 : relHue(oklchOfRim(s).h));

let rimRuns: readonly (readonly [number, number])[] | undefined;

/** The rim's monotonic runs, found once: a constant, worked out on first use rather than when the module loads. */
function runs(): readonly (readonly [number, number])[] {
  if (rimRuns) return rimRuns;
  const N = 12000;
  const ends = [0];
  let prev = rimHue(0);
  let dir = 1;
  for (let i = 1; i < N; i++) {
    const s = (6 * i) / N;
    const v = rimHue(s);
    const d = Math.sign(v - prev);
    if (d && d !== dir) {
      // The hue turned: refine the turning point by a ternary search on the hue.
      let lo = (6 * (i - 2)) / N;
      let hi = s;
      for (let j = 0; j < 60; j++) {
        const a = lo + (hi - lo) / 3;
        const b = hi - (hi - lo) / 3;
        if (rimHue(a) < rimHue(b) === dir > 0) lo = a;
        else hi = b;
      }
      ends.push((lo + hi) / 2);
      dir = d;
    }
    prev = v;
  }
  ends.push(6);
  rimRuns = ends.slice(1).map((b, i) => [ends[i] ?? 0, b] as const);
  return rimRuns;
}

/** The OKLCH lightness of the most chromatic sRGB colour at hue `h` (degrees). */
export function cuspL(h: number): number {
  const t = relHue(h);
  const hits: { l: number; up: boolean; lo: number; hi: number }[] = [];
  for (const [a, b] of runs()) {
    const ha = rimHue(a);
    const hb = rimHue(b);
    const up = hb > ha;
    const lo = Math.min(ha, hb);
    const hi = Math.max(ha, hb);
    if (t < lo || t > hi) continue;
    let x = a;
    let y = b;
    for (let i = 0; i < 52; i++) {
      const m = (x + y) / 2;
      if (rimHue(m) < t === up) x = m;
      else y = m;
    }
    hits.push({ l: oklchOfRim((x + y) / 2).l, up, lo, hi });
  }
  const rising = hits.filter((x) => x.up);
  const fold = hits.find((x) => !x.up);
  if (rising.length < 2 || !fold) {
    const hit = rising[0] ?? hits[0];
    if (!hit) throw new RangeError(`No cusp for hue ${h}`);
    return hit.l;
  }
  rising.sort((p, q) => p.lo - q.lo);
  const [below, above] = rising; // the run that reaches below the fold, the run that goes on above it
  if (!below || !above) throw new RangeError(`No cusp for hue ${h}`);
  const w = (t - fold.lo) / (fold.hi - fold.lo);
  return below.l * (1 - w) + above.l * w;
}

// --------------------------------------------------- CIELAB, CIEDE2000, colour vision

/** CIELAB (D65) of an sRGB colour. */
export function cieLab(colour: Colour): readonly [number, number, number] {
  const c = rgbOf(colour);
  const r = srgbToLinear(c[0]);
  const g = srgbToLinear(c[1]);
  const b = srgbToLinear(c[2]);
  let X = (0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047;
  let Y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  let Z = (0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883;
  const f = (v: number): number => (v > 216 / 24389 ? Math.cbrt(v) : ((24389 / 27) * v + 16) / 116);
  X = f(X);
  Y = f(Y);
  Z = f(Z);
  return [116 * Y - 16, 500 * (X - Y), 200 * (Y - Z)];
}

/** CIEDE2000 colour difference between two CIELAB colours. */
export function ciede2000(x: readonly [number, number, number], y: readonly [number, number, number]): number {
  const [L1, a1, b1] = x;
  const [L2, a2, b2] = y;
  const rad = Math.PI / 180;
  const C1 = Math.hypot(a1, b1);
  const C2 = Math.hypot(a2, b2);
  const Cb = (C1 + C2) / 2;
  const G = 0.5 * (1 - Math.sqrt(Cb ** 7 / (Cb ** 7 + 25 ** 7)));
  const a1p = a1 * (1 + G);
  const a2p = a2 * (1 + G);
  const C1p = Math.hypot(a1p, b1);
  const C2p = Math.hypot(a2p, b2);
  const hue = (p: number, q: number): number => {
    if (p === 0 && q === 0) return 0;
    const v = Math.atan2(q, p) / rad;
    return v < 0 ? v + 360 : v;
  };
  const h1p = hue(a1p, b1);
  const h2p = hue(a2p, b2);
  const dL = L2 - L1;
  const dC = C2p - C1p;
  let dh = 0;
  if (C1p * C2p) {
    dh = h2p - h1p;
    if (dh > 180) dh -= 360;
    else if (dh < -180) dh += 360;
  }
  const dH = 2 * Math.sqrt(C1p * C2p) * Math.sin((dh / 2) * rad);
  const Lb = (L1 + L2) / 2;
  const Cbp = (C1p + C2p) / 2;
  let hb = h1p + h2p;
  if (C1p * C2p) {
    if (Math.abs(h1p - h2p) > 180) hb += h1p + h2p < 360 ? 360 : -360;
    hb /= 2;
  }
  const T =
    1 -
    0.17 * Math.cos((hb - 30) * rad) +
    0.24 * Math.cos(2 * hb * rad) +
    0.32 * Math.cos((3 * hb + 6) * rad) -
    0.2 * Math.cos((4 * hb - 63) * rad);
  const dth = 30 * Math.exp(-(((hb - 275) / 25) ** 2));
  const Rc = 2 * Math.sqrt(Cbp ** 7 / (Cbp ** 7 + 25 ** 7));
  const Sl = 1 + (0.015 * (Lb - 50) ** 2) / Math.sqrt(20 + (Lb - 50) ** 2);
  const Sc = 1 + 0.045 * Cbp;
  const Sh = 1 + 0.015 * Cbp * T;
  const Rt = -Math.sin(2 * dth * rad) * Rc;
  return Math.sqrt((dL / Sl) ** 2 + (dC / Sc) ** 2 + (dH / Sh) ** 2 + Rt * (dC / Sc) * (dH / Sh));
}

/** Normal colour vision, or a full dichromacy (Machado 2009, severity 1.0). */
export type Vision = 'normal' | 'protan' | 'deutan' | 'tritan';

type Matrix = readonly [Rgb, Rgb, Rgb];

const CVD: Readonly<Record<Exclude<Vision, 'normal'>, Matrix>> = {
  protan: [
    [0.152286, 1.052583, -0.204868],
    [0.114503, 0.786281, 0.099216],
    [-0.003882, -0.048116, 1.051998],
  ],
  deutan: [
    [0.367322, 0.860646, -0.227968],
    [0.280085, 0.672501, 0.047413],
    [-0.01182, 0.04294, 0.968881],
  ],
  tritan: [
    [1.255528, -0.076749, -0.178779],
    [-0.078411, 0.930809, 0.147602],
    [0.004733, 0.691367, 0.3039],
  ],
};

/** A colour as a person with this colour vision sees it, simulated in linear RGB as the paper does. */
export function simulateVision(colour: Colour, vision: Vision): Rgb {
  const a = rgbOf(colour);
  if (vision === 'normal') return a;
  const m = CVD[vision];
  const l = [srgbToLinear(a[0]), srgbToLinear(a[1]), srgbToLinear(a[2])] as const;
  const row = (r: Rgb): number => linearToSrgb(r[0] * l[0] + r[1] * l[1] + r[2] * l[2]);
  return [row(m[0]), row(m[1]), row(m[2])];
}

/** CIEDE2000 between two colours as a person with this colour vision sees them. */
export function deltaE(a: Colour, b: Colour, vision: Vision = 'normal'): number {
  return ciede2000(cieLab(simulateVision(a, vision)), cieLab(simulateVision(b, vision)));
}
