// SPDX-License-Identifier: GPL-3.0-or-later
//
// The shape of a theme: every value a component's CSS or the timeline's drawing reads.
// A theme is plain data. Colours are lower-case `#rrggbb`, sizes are CSS pixels, durations
// are milliseconds, alphas are 0 to 1. `themeCss` (css.ts) writes a theme out as CSS
// custom properties; the timeline reads the numbers directly, without parsing CSS.
//
// The names follow Signal's tokens (docs/design/directions/signal.html): a key `surface1`
// under `colour` is `--color-surface-1`, `clipStrip` under `size` is `--size-clip-strip`.
// css.ts holds the rule, and `tokenNames` lists every name it writes.

/** Lower-case `#rrggbb`. */
export type Hex = string;

/** Eight of something, one per track colour. */
export type Eight<T> = readonly [T, T, T, T, T, T, T, T];

/**
 * The raw values a Signal theme is built from. Components never read these: they read the
 * semantic colours, which point at them. They are written to CSS only on request
 * (`themeCss(theme, { primitives: true })`), for the gallery.
 */
export interface Primitives {
  /** Surfaces, darkest (or, in a light theme, the window behind) to raised. */
  readonly ink0: Hex;
  readonly ink1: Hex;
  readonly ink2: Hex;
  readonly ink3: Hex;
  readonly ink4: Hex;
  readonly ink5: Hex;
  readonly inkLaneOdd: Hex;
  /** Lines: faint, decorative, and the control boundary (at least 3:1 on every surface). */
  readonly line1: Hex;
  readonly line2: Hex;
  readonly line3: Hex;
  /** Text, strongest to disabled. */
  readonly fog1: Hex;
  readonly fog2: Hex;
  readonly fog3: Hex;
  readonly fog4: Hex;
  /** Chrome's few hues: selection, danger, ok. Never content. */
  readonly signalYellow: Hex;
  readonly signalRed: Hex;
  readonly signalGreen: Hex;
  /** Content hues, the eight track colours in track order. */
  readonly hueSky: Hex;
  readonly hueOchre: Hex;
  readonly hueOrchid: Hex;
  readonly hueLeaf: Hex;
  readonly hueRaspberry: Hex;
  readonly hueTeal: Hex;
  readonly hueTerracotta: Hex;
  readonly hueCobalt: Hex;
}

/** What each colour is for. Written as `--color-<kebab-case key>`. */
export interface SemanticColours {
  /** The window behind everything. Ink's is the bridge contract's `backgroundColour`. */
  readonly bg: Hex;
  /** Timeline lanes. */
  readonly surface0: Hex;
  /** Track headers, ruler. */
  readonly surface1: Hex;
  /** Transport, panels, dialogs. */
  readonly surface2: Hex;
  /** Raised controls, selected header. */
  readonly surface3: Hex;
  /** Hover, pressed toggles. */
  readonly surface4: Hex;
  readonly laneEven: Hex;
  readonly laneOdd: Hex;
  /** Decorative: grid beats, lane seams. */
  readonly lineFaint: Hex;
  /** Decorative dividers, grid bars. */
  readonly line: Hex;
  /** Every control boundary: at least 3:1 on every surface. */
  readonly lineStrong: Hex;
  readonly text: Hex;
  readonly text2: Hex;
  readonly text3: Hex;
  /** Disabled text, exempt from contrast floors. */
  readonly textDisabled: Hex;
  /** The primary action's fill: a light grey, not a hue. */
  readonly accent: Hex;
  readonly onAccent: Hex;
  readonly accentPressed: Hex;
  /** Pressed toggles: a fill step plus a bar. */
  readonly toggleOn: Hex;
  readonly toggleBar: Hex;
  /** Keyboard focus: a ring with a gap of `focusGap` inside it. */
  readonly focus: Hex;
  readonly focusGap: Hex;
  /** Your selection: the only hue in the chrome. */
  readonly selection: Hex;
  readonly onSelection: Hex;
  readonly playhead: Hex;
  /** The loop range's band and ends. */
  readonly loop: Hex;
  readonly danger: Hex;
  readonly ok: Hex;
  /** A clip whose sample is not on this machine. */
  readonly missing: Hex;
  /** Fade shading and the dialog scrim. */
  readonly shade: Hex;
  /** The casing around tags, handles, pointers, flags and presence rings. */
  readonly keyline: Hex;
  readonly avatarBg: Hex;
  /** The waveform's core is lifted toward this. */
  readonly waveLift: Hex;
  readonly meterLow: Hex;
  readonly meterMid: Hex;
  readonly meterHot: Hex;
  readonly meterClip: Hex;
  readonly meterBed: Hex;
  /** Text on a member's colour: the presence rule picks whichever of these reads better. */
  readonly onPresenceDark: Hex;
  readonly onPresenceLight: Hex;
  /** Text on a member's colour before the app has worked one out. */
  readonly onPresence: Hex;
}

/**
 * How a theme derives the colour it draws a member in from the one colour the session
 * stores for them (`derivePresence`, ADR-0030). Written as `--presence-*`, except
 * `onContrast` (`--on-presence-contrast`) and the check floors (`--check-presence-de*`).
 */
export interface PresenceRule {
  /** The OKLCH lightness band the derived colour starts in. */
  readonly lMin: number;
  readonly lMax: number;
  /** The chroma asked for; the sRGB edge may allow less. */
  readonly c: number;
  /** The contrast floor against both lanes and every track's clip body. */
  readonly contrast: number;
  /** Which way lightness moves to meet the floor: 1 lighter (a dark room), -1 darker (a light one). */
  readonly lDir: 1 | -1;
  readonly lStep: number;
  /** A stored colour at or under this OKLCH chroma has no hue, and is drawn at `hNeutral`. */
  readonly cNeutral: number;
  readonly hNeutral: number;
  /** At or over this chroma a stored colour keeps its own hue; in between it turns toward `hNeutral`. */
  readonly cHued: number;
  /** The least OKLCH hue difference, in degrees, between two members' stored colours. */
  readonly hGap: number;
  /** The floor for tag text on the derived colour. */
  readonly onContrast: number;
  /** In a light room a member's colour is too dark for 4.5:1 text: text then uses this colour, underlined in theirs. */
  readonly text: Hex | null;
  readonly textLine: 'none' | 'underline';
  /** CIEDE2000 floors between members, and against selection, playhead and danger: normal vision, and protan or deutan. */
  readonly checkDe: number;
  readonly checkDeCvd: number;
}

/** Opacities, 0 to 1. Written as `--alpha-<kebab-case key>`, except `playheadLevelStill`. */
export interface Alphas {
  /** A clip's body: its track colour over `surface1`. */
  readonly clipBody: number;
  /** A clip's name strip, over its body. */
  readonly clipStrip: number;
  /** A clip's 1 px edge. */
  readonly clipEdge: number;
  /** The waveform's edge, in the track colour. */
  readonly waveEdge: number;
  /** How far the waveform's core is lifted toward `waveLift`. */
  readonly waveLift: number;
  readonly muted: number;
  readonly mutedWave: number;
  readonly hatch: number;
  /** The loop band on the ruler, the loop's tint over the lanes and its lines, looping and not. */
  readonly loopBand: number;
  readonly loopLane: number;
  readonly loopLine: number;
  readonly loopBandOff: number;
  readonly loopLaneOff: number;
  /** A hovered clip's edge mixes toward text by this much. */
  readonly hoverLift: number;
  /** The body of a clip past its arrival front, or still loading. */
  readonly clipPending: number;
  /** The light that sweeps a clip still loading. */
  readonly shimmer: number;
  /** Shading above a fade curve, in `shade`. */
  readonly fadeShade: number;
  /** The fade curve's line, in text. */
  readonly fadeCurve: number;
  readonly gainLine: number;
  readonly glow: number;
  readonly halo: number;
  readonly haloLine: number;
  readonly presenceBand: number;
  readonly playheadGlow: number;
  /** The playhead glow's level under reduced motion. Written as `--playhead-level-still`. */
  readonly playheadLevelStill: number;
  readonly ripple: number;
  readonly otherPlayhead: number;
  readonly laneSelected: number;
  readonly nowBand: number;
  readonly ghost: number;
  readonly ghostEdge: number;
  readonly drag: number;
  /** A missing clip's stripes, in `text3`. */
  readonly stripe: number;
  /** The dotted centre line of a clip still loading. */
  readonly progressDots: number;
  readonly avatarTint: number;
  /** The dialog scrim, in `shade`. */
  readonly scrim: number;
  readonly peak: number;
  readonly dim: number;
}

/** Type sizes in px. Written as `--text-<key>`. */
export interface TypeSizes {
  readonly '2xs': number;
  readonly xs: number;
  readonly sm: number;
  readonly md: number;
  readonly lg: number;
  readonly readout: number;
  readonly xl: number;
  readonly '2xl': number;
  readonly display: number;
}

export interface Typography {
  /** CSS font-family lists. Written as `--font-ui`, `--font-mono`. */
  readonly family: { readonly ui: string; readonly mono: string };
  readonly size: TypeSizes;
  /** Font weights. Written as `--weight-*`. */
  readonly weight: { readonly regular: number; readonly medium: number; readonly bold: number; readonly heavy: number };
  /** Unitless line heights. Written as `--leading-*`. */
  readonly leading: { readonly tight: number; readonly body: number };
  /**
   * Letter spacing in em. Written as `--tracking-*`. `readout` is the position readout's
   * (signal.html's `.bbt` writes it as a literal, -0.01em).
   */
  readonly tracking: { readonly caps: number; readonly tight: number; readonly readout: number };
}

/** Corner radii in px. Written as `--radius-*`. */
export interface Radii {
  readonly xs: number;
  readonly sm: number;
  readonly md: number;
  readonly lg: number;
  readonly pill: number;
  /** A clip's corners on the timeline. */
  readonly clip: number;
  /** Name tags. */
  readonly tag: number;
}

/** Sizes in CSS px. Written as `--size-<kebab-case key>`. */
export interface Sizes {
  // The frame.
  readonly transport: number;
  /** The ruler's height, above the arrangement. */
  readonly ruler: number;
  /** A track's height at the default zoom. */
  readonly track: number;
  /** The track header column's width, left of the arrangement. */
  readonly header: number;
  readonly status: number;
  readonly dock: number;
  readonly dockCollapsed: number;
  readonly dockSide: number;
  readonly dialog: number;
  // Controls.
  readonly control: number;
  readonly controlSm: number;
  readonly controlXs: number;
  readonly play: number;
  readonly readout: number;
  readonly avatar: number;
  readonly avatarSm: number;
  readonly icon: number;
  readonly iconSm: number;
  readonly logo: number;
  readonly dot: number;
  readonly pip: number;
  readonly meter: number;
  /** The colour bar on a track header, and when the track is selected. */
  readonly trackBar: number;
  readonly trackBarOn: number;
  readonly focus: number;
  readonly focusGap: number;
  readonly keyline: number;
  /** Hairline borders and dividers. */
  readonly line: number;
  readonly lineBold: number;
  readonly ring: number;
  readonly presenceEdge: number;
  readonly toggleBar: number;
  // The timeline (shader uniforms and layout).
  /** A clip's name strip. */
  readonly clipStrip: number;
  /** A clip's distance from its lane's top and bottom. */
  readonly clipInset: number;
  /** Fade and gain handles, and when hot. */
  readonly handle: number;
  readonly handleHover: number;
  /** A fade handle never sits closer than this to its trim edge. */
  readonly handleGap: number;
  /** Trim bars inside a selected clip's edges. */
  readonly trim: number;
  readonly hitHandle: number;
  readonly hitTrimIn: number;
  readonly hitTrimOut: number;
  readonly hitCurve: number;
  /** Text and glyphs inside a clip, from its edge. */
  readonly clipPad: number;
  /** The waveform from the clip's bottom (and its top when there is no strip). */
  readonly wavePad: number;
  readonly tagPad: number;
  readonly progress: number;
  /** Half-width of the light sweeping a clip still loading. */
  readonly shimmer: number;
  readonly nowBand: number;
  readonly presenceRing: number;
  readonly presenceBand: number;
  readonly otherPlayhead: number;
  /** The playhead's line. */
  readonly playhead: number;
  /** The playhead's tab (Signal's top B), width and height, flush with the ruler's bottom. */
  readonly playheadTab: number;
  readonly playheadTabH: number;
  readonly playheadGlowMin: number;
  readonly playheadGlowMax: number;
  readonly flag: number;
  readonly tag: number;
  readonly pointer: number;
  readonly glow: number;
  readonly halo: number;
  readonly ripple: number;
  /** A missing clip's stripes: their period (the line is `lineBold`). */
  readonly stripe: number;
  /** A dashed edge's dash and gap. */
  readonly dash: number;
  readonly dashGap: number;
  /** The loop band on the ruler: its height, its end bars' width and their caps' width. */
  readonly loopBand: number;
  readonly loopEnd: number;
  readonly loopCap: number;
  /** A beat tick on the ruler. */
  readonly tick: number;
}

/** Levels of detail: a clip smaller than these drops the part. Written as `--size-lod-<kebab-case key>`. */
export interface LevelsOfDetail {
  /** The name strip needs at least this width and this height. */
  readonly stripW: number;
  readonly stripH: number;
  readonly name: number;
  /** Trim bars and fade handles on a selected clip. */
  readonly trim: number;
  /** A name tag in the strip, the missing label, the gain line. */
  readonly tag: number;
  /** The gain handle, hover hints. */
  readonly gain: number;
  readonly percent: number;
  /** Empty space under the lanes needed for the drop hint. */
  readonly hint: number;
}

/** A cubic Bézier easing, as CSS's `cubic-bezier(x1, y1, x2, y2)`. */
export type Easing = readonly [number, number, number, number];

/** Durations in ms. Written as `--motion-<kebab-case key>`. */
export interface Durations {
  /** Press. */
  readonly instant: number;
  /** Hover, toggle. */
  readonly fast: number;
  /** Toast, panel, dock. */
  readonly base: number;
  readonly slow: number;
  readonly ripple: number;
  readonly pulse: number;
  /** One sweep of the loading shimmer. */
  readonly shimmer: number;
  readonly flash: number;
  /** How long a toast stays. Data: reduced motion keeps it. */
  readonly toast: number;
  /** How long a meter holds its peak. Data: reduced motion keeps it. */
  readonly peakHold: number;
}

export interface Motion {
  readonly duration: Durations;
  /** Written as `--ease-<kebab-case key>`. */
  readonly ease: { readonly out: Easing; readonly inOut: Easing; readonly snap: Easing };
}

/** A whole theme: swap one for another and everything drawn changes with it. */
export interface Theme {
  /** A short id, such as `ink`. */
  readonly id: string;
  /** Its name for people, such as `Signal Ink`. */
  readonly name: string;
  /** Whether native controls should draw dark or light. Written as `--color-scheme`. */
  readonly scheme: 'dark' | 'light';
  /** The raw values the semantic colours point at; written only on request. */
  readonly primitives: Primitives;
  readonly colour: SemanticColours;
  /** Track colours in track order (row 0 is track 1). Written as `--color-track-1` to `-8`. */
  readonly tracks: Eight<Hex>;
  readonly presence: PresenceRule;
  readonly alpha: Alphas;
  readonly type: Typography;
  /** The spacing scale in px, `--space-0` to `--space-8`. */
  readonly space: readonly [number, number, number, number, number, number, number, number, number];
  readonly radius: Radii;
  readonly size: Sizes;
  readonly lod: LevelsOfDetail;
  readonly motion: Motion;
}
