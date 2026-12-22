// SPDX-License-Identifier: GPL-3.0-or-later
//
// Signal's three themes, with the values of docs/design/directions/signal.html (Chad chose
// Signal for #33; ADR-0028). Ink is the one the app ships. Velvet and Daylight are data
// only: the gallery and the tests use them to prove the token set swaps whole. Skins a
// person can choose are idea #106, parked.
//
// A Signal theme is made as the page makes a skin: a set of primitives, which the semantic
// colours point at the way Ink's do, plus whatever the theme overrides on top.

import type {
  Alphas,
  Eight,
  Hex,
  Motion,
  LevelsOfDetail,
  PresenceRule,
  Primitives,
  Radii,
  SemanticColours,
  Sizes,
  Theme,
  Typography,
} from './theme';

/** The semantic colours as Signal points them at its primitives. */
function semanticFrom(p: Primitives): Omit<SemanticColours, 'avatarBg' | 'onPresence' | 'loop'> {
  return {
    bg: p.ink0,
    surface0: p.ink1,
    surface1: p.ink2,
    surface2: p.ink3,
    surface3: p.ink4,
    surface4: p.ink5,
    laneEven: p.ink1,
    laneOdd: p.inkLaneOdd,
    lineFaint: p.line1,
    line: p.line2,
    lineStrong: p.line3,
    text: p.fog1,
    text2: p.fog2,
    text3: p.fog3,
    textDisabled: p.fog4,
    accent: p.fog1,
    onAccent: p.ink1,
    accentPressed: p.fog2,
    toggleOn: p.ink5,
    toggleBar: p.fog1,
    focus: p.fog1,
    focusGap: p.ink0,
    selection: p.signalYellow,
    onSelection: p.ink1,
    playhead: p.fog1,
    danger: p.signalRed,
    ok: p.signalGreen,
    missing: p.fog3,
    shade: p.ink0,
    keyline: p.ink0,
    waveLift: p.fog1,
    meterLow: p.fog3,
    meterMid: p.fog1,
    meterHot: p.signalYellow,
    meterClip: p.signalRed,
    meterBed: p.line2,
    onPresenceDark: p.ink1,
    onPresenceLight: p.fog1,
  };
}

/** The track colours in track order, from the content hues. */
function tracksFrom(p: Primitives): Eight<Hex> {
  return [p.hueSky, p.hueOchre, p.hueOrchid, p.hueLeaf, p.hueRaspberry, p.hueTeal, p.hueTerracotta, p.hueCobalt];
}

const inkPrimitives: Primitives = {
  ink0: '#07080b',
  ink1: '#0b0d12',
  ink2: '#13161c',
  ink3: '#1a1e26',
  ink4: '#232833',
  ink5: '#2e3442',
  inkLaneOdd: '#101319',
  line1: '#1e222b',
  line2: '#2c313d',
  line3: '#808a9c',
  fog1: '#f2f4f8',
  fog2: '#b0b8c6',
  fog3: '#959eb0',
  fog4: '#5a6273',
  signalYellow: '#ffd84d',
  signalRed: '#ff5a64',
  signalGreen: '#4fe0a0',
  hueSky: '#08abfb',
  hueOchre: '#ab812d',
  hueOrchid: '#be84b0',
  hueLeaf: '#92b677',
  hueRaspberry: '#d25577',
  hueTeal: '#41be9b',
  hueTerracotta: '#b26c57',
  hueCobalt: '#4d7ebe',
};

const inkPresence: PresenceRule = {
  lMin: 0.74,
  lMax: 0.85,
  c: 0.22,
  contrast: 6,
  lDir: 1,
  lStep: 0.01,
  cNeutral: 0.02,
  hNeutral: 298,
  cHued: 0.03,
  hGap: 40,
  onContrast: 4.5,
  text: null,
  textLine: 'none',
  checkDe: 12,
  checkDeCvd: 6,
};

const inkAlpha: Alphas = {
  clipBody: 0.18,
  clipStrip: 0.42,
  clipEdge: 1,
  waveEdge: 1,
  waveLift: 0.3,
  muted: 0.38,
  mutedWave: 0.5,
  hatch: 0.3,
  loopBand: 0.22,
  loopLane: 0.07,
  loopLine: 0.45,
  loopBandOff: 0.11,
  loopLaneOff: 0.03,
  hoverLift: 0.45,
  clipPending: 0.06,
  shimmer: 0.2,
  fadeShade: 0.55,
  fadeCurve: 0.8,
  gainLine: 0.6,
  glow: 0.55,
  halo: 0.32,
  haloLine: 0.2,
  presenceBand: 0,
  playheadGlow: 0.22,
  playheadLevelStill: 0.3,
  ripple: 0.22,
  otherPlayhead: 0.9,
  laneSelected: 0.03,
  nowBand: 0.5,
  ghost: 0.06,
  ghostEdge: 0.6,
  drag: 0.08,
  stripe: 0.22,
  progressDots: 0.5,
  avatarTint: 0.16,
  scrim: 0.72,
  peak: 0.85,
  dim: 0.55,
};

const signalType: Typography = {
  family: {
    ui: "'Manrope', system-ui, -apple-system, 'Segoe UI', sans-serif",
    mono: "'JetBrains Mono', ui-monospace, Menlo, Consolas, monospace",
  },
  size: { '2xs': 11, xs: 11, sm: 12, md: 13, lg: 15, readout: 17, xl: 20, '2xl': 28, display: 56 },
  weight: { regular: 500, medium: 600, bold: 700, heavy: 800 },
  leading: { tight: 1.15, body: 1.5 },
  tracking: { caps: 0.06, tight: -0.02, readout: -0.01 },
};

const inkRadius: Radii = { xs: 2, sm: 4, md: 6, lg: 10, pill: 999, clip: 4, tag: 999 };

const inkSize: Sizes = {
  transport: 44,
  ruler: 28,
  track: 72,
  header: 184,
  status: 24,
  dock: 150,
  dockCollapsed: 28,
  dockSide: 300,
  dialog: 420,
  control: 26,
  controlSm: 20,
  controlXs: 22,
  play: 32,
  readout: 32,
  avatar: 26,
  avatarSm: 22,
  icon: 16,
  iconSm: 12,
  logo: 20,
  dot: 6,
  pip: 8,
  meter: 4,
  trackBar: 3,
  trackBarOn: 5,
  focus: 2,
  focusGap: 2,
  keyline: 1,
  line: 1,
  lineBold: 1.5,
  ring: 2,
  presenceEdge: 2,
  toggleBar: 2,
  clipStrip: 16,
  clipInset: 3,
  handle: 8,
  handleHover: 11,
  handleGap: 12,
  trim: 3,
  hitHandle: 16,
  hitTrimIn: 8,
  hitTrimOut: 4,
  hitCurve: 8,
  clipPad: 6,
  wavePad: 3,
  tagPad: 5,
  progress: 2,
  shimmer: 22,
  nowBand: 10,
  presenceRing: 1.5,
  presenceBand: 4,
  otherPlayhead: 1,
  playhead: 2,
  playheadTab: 9,
  playheadTabH: 10,
  playheadGlowMin: 7,
  playheadGlowMax: 22,
  flag: 14,
  tag: 16,
  pointer: 16,
  glow: 12,
  halo: 5,
  ripple: 160,
  stripe: 7,
  dash: 4,
  dashGap: 3,
  loopBand: 8,
  loopEnd: 2,
  loopCap: 6,
  tick: 4,
};

const signalLod: LevelsOfDetail = {
  stripW: 10,
  stripH: 40,
  name: 28,
  trim: 24,
  tag: 60,
  gain: 64,
  percent: 70,
  hint: 40,
};

const signalMotion: Motion = {
  duration: {
    instant: 70,
    fast: 140,
    base: 220,
    slow: 480,
    ripple: 1100,
    pulse: 1600,
    shimmer: 1800,
    flash: 600,
    toast: 4000,
    peakHold: 1000,
  },
  ease: {
    out: [0.16, 1, 0.3, 1],
    inOut: [0.65, 0, 0.35, 1],
    snap: [0.34, 1.56, 0.64, 1],
  },
};

/** What a Signal theme sets: its primitives, and anything it overrides on top of Ink. */
export interface SignalThemeSpec {
  readonly id: string;
  readonly name: string;
  readonly scheme: 'dark' | 'light';
  readonly primitives: Primitives;
  /** Overrides of the colours the primitives give. `loop` has no primitive, so a theme always sets it. */
  readonly colour: Partial<SemanticColours> & { readonly loop: Hex };
  readonly presence?: Partial<PresenceRule>;
  readonly alpha?: Partial<Alphas>;
  readonly radius?: Partial<Radii>;
  readonly size?: Partial<Sizes>;
}

/**
 * A theme in Signal's vocabulary: semantic colours point at the primitives as Ink's do,
 * then the spec's overrides apply, as a `:root[data-skin]` block does on Signal's page.
 * Type, space, levels of detail and motion are Signal's and the same in every theme.
 */
export function signalTheme(spec: SignalThemeSpec): Theme {
  const merged = { ...semanticFrom(spec.primitives), ...spec.colour };
  const colour: SemanticColours = {
    ...merged,
    // These point at other semantic colours, so they follow the overrides.
    avatarBg: spec.colour.avatarBg ?? merged.surface2,
    onPresence: spec.colour.onPresence ?? merged.onPresenceDark,
  };
  return deepFreeze({
    id: spec.id,
    name: spec.name,
    scheme: spec.scheme,
    primitives: { ...spec.primitives },
    colour,
    tracks: tracksFrom(spec.primitives),
    presence: { ...inkPresence, ...spec.presence },
    alpha: { ...inkAlpha, ...spec.alpha },
    type: signalType,
    space: [2, 4, 6, 8, 12, 16, 24, 32, 48],
    radius: { ...inkRadius, ...spec.radius },
    size: { ...inkSize, ...spec.size },
    lod: signalLod,
    motion: signalMotion,
  });
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}

/** Signal Ink: the theme the app ships. Its `colour.bg` is the bridge contract's `backgroundColour`. */
export const ink: Theme = signalTheme({
  id: 'ink',
  name: 'Signal Ink',
  scheme: 'dark',
  primitives: inkPrimitives,
  colour: { loop: '#dfe4ee' },
});

/**
 * Signal Velvet: an aubergine listening room. Every surface, line and text grey is tinted
 * plum, with rounder corners and wider halos; the track hues are Ink's. Members glow softer
 * (a lower lightness cap and chroma), and the name strip is denser for the colour-vision floors.
 */
export const velvet: Theme = signalTheme({
  id: 'velvet',
  name: 'Signal Velvet',
  scheme: 'dark',
  primitives: {
    ...inkPrimitives,
    ink0: '#0e0210',
    ink1: '#18041a',
    ink2: '#240a26',
    ink3: '#2e1130',
    ink4: '#391a3b',
    ink5: '#48244a',
    inkLaneOdd: '#1e061f',
    line1: '#2c162d',
    line2: '#402541',
    line3: '#a986aa',
    fog1: '#f9f2f9',
    fog2: '#d5c1d6',
    fog3: '#b69cb7',
    fog4: '#735974',
    signalYellow: '#ffcf66',
    signalRed: '#ff6874',
    signalGreen: '#5ee0a8',
  },
  colour: { loop: '#eedcea' },
  presence: { lMax: 0.82, c: 0.18 },
  alpha: { halo: 0.4, playheadGlow: 0.26, ripple: 0.26, clipStrip: 0.5 },
  radius: { sm: 5, md: 8, lg: 14, clip: 6 },
  size: { halo: 7, glow: 16, playheadGlowMax: 28 },
});

const daylightPrimitives: Primitives = {
  ink0: '#e3e6eb',
  ink1: '#f8f9fb',
  ink2: '#eff1f4',
  ink3: '#e7eaef',
  ink4: '#dde1e7',
  ink5: '#d1d6de',
  inkLaneOdd: '#f1f3f6',
  line1: '#e4e7ec',
  line2: '#cfd4dc',
  line3: '#6b7486',
  fog1: '#14171d',
  fog2: '#3d4452',
  fog3: '#535b6b',
  fog4: '#9aa1ad',
  signalYellow: '#ac7515',
  signalRed: '#a71b25',
  signalGreen: '#16865a',
  hueSky: '#0a68f7',
  hueOchre: '#603700',
  hueOrchid: '#52148f',
  hueLeaf: '#6f8948',
  hueRaspberry: '#81003f',
  hueTeal: '#217e7c',
  hueTerracotta: '#6b332e',
  hueCobalt: '#1b09e7',
};

/**
 * Signal Daylight: a light room. Nothing glows; presence is carried by thicker rings, a flat
 * tinted band and darker member colours at a 3:1 floor. Its track hues are its own.
 */
export const daylight: Theme = signalTheme({
  id: 'daylight',
  name: 'Signal Daylight',
  scheme: 'light',
  primitives: daylightPrimitives,
  colour: {
    loop: '#4d5566',
    shade: '#14171d',
    keyline: '#14171d',
    onSelection: '#14171d',
    avatarBg: daylightPrimitives.ink1, // --color-surface-0
    onPresenceDark: '#0b0d12',
    onPresenceLight: '#ffffff',
  },
  presence: {
    lMin: 0.4,
    lMax: 0.52,
    contrast: 3,
    lDir: -1,
    text: daylightPrimitives.fog1, // --color-text
    textLine: 'underline',
  },
  alpha: {
    clipBody: 0.12,
    clipStrip: 0.3,
    waveLift: 0.25,
    loopBand: 0.16,
    loopLane: 0.05,
    fadeShade: 0.12,
    scrim: 0.4,
    nowBand: 0.35,
    drag: 0.06,
    avatarTint: 0.1,
    shimmer: 0.12,
    glow: 0,
    halo: 0,
    haloLine: 0,
    playheadGlow: 0,
    presenceBand: 0.2,
    ripple: 0.2,
    dim: 0.7,
  },
  size: { halo: 0, presenceRing: 2.5, presenceEdge: 3, clipInset: 4 },
});

/** Every theme, the shipped one first. */
export const themes: readonly Theme[] = [ink, velvet, daylight];
