// SPDX-License-Identifier: GPL-3.0-or-later
//
// The timeline's colours, sizes and fonts, from a theme of the design system (#33,
// ADR-0028): `createPalette(theme)` turns a `Theme` from @collabgod/design into what the
// GPU is given, straight (not premultiplied) RGBA from 0 to 1, sizes in CSS pixels and
// canvas font strings. Nothing here is a literal colour or size: every value is the
// theme's, so a theme swapped at run time (`Timeline.setPalette`) changes all of it.
//
// One theme ships, Signal Ink (`defaultPalette`); the gallery draws Velvet and Daylight
// too.

import { type Eight, hexToRgba, ink, type Theme, fontString } from '@collabgod/design';

export type Rgba = readonly [number, number, number, number];

/** The fonts labels are drawn in. Labels are cached by this name and their text. */
export type FontName = 'clip' | 'clipNote' | 'ruler' | 'trackName' | 'trackNumber' | 'status' | 'hint';

/** Glyphs drawn into the label texture as shapes, tinted like text. */
export type IconName = 'warn';

export interface Palette {
  readonly theme: Theme;
  /** Straight RGBA. Each says what it is drawn as. */
  readonly colours: {
    /** The clear colour: the window behind everything (`--color-bg`). */
    readonly background: Rgba;
    readonly laneEven: Rgba;
    readonly laneOdd: Rgba;
    /** The line between two lanes. */
    readonly laneSeam: Rgba;
    /** Below the last lane, where dropped files make a new track. */
    readonly below: Rgba;
    readonly gridBar: Rgba;
    readonly gridBeat: Rgba;
    readonly gridSub: Rgba;
    readonly ruler: Rgba;
    readonly rulerLine: Rgba;
    /** Bar ticks, full height, and beat ticks, short. */
    readonly rulerBar: Rgba;
    readonly rulerBeat: Rgba;
    readonly rulerText: Rgba;
    readonly rulerTextDim: Rgba;
    readonly header: Rgba;
    readonly headerSeam: Rgba;
    readonly headerBorder: Rgba;
    readonly headerText: Rgba;
    readonly headerNumber: Rgba;
    readonly statusText: Rgba;
    readonly hintText: Rgba;
    readonly clipText: Rgba;
    readonly missingText: Rgba;
    readonly playhead: Rgba;
    readonly keyline: Rgba;
    readonly selection: Rgba;
    readonly gainLine: Rgba;
    /** The loop on the ruler: the band's fill, its ends, and both again while it does not loop. */
    readonly loopBand: Rgba;
    readonly loopEnd: Rgba;
    readonly loopBandOff: Rgba;
    readonly loopEndOff: Rgba;
    /** The loop in the lanes: a tint, and a line at each end while it loops. */
    readonly loopLane: Rgba;
    readonly loopLaneOff: Rgba;
    readonly loopLine: Rgba;
    /** Where dragged files would land. */
    readonly dropLane: Rgba;
    readonly dropLine: Rgba;
  };
  /** The eight track colours, by row. */
  readonly tracks: Eight<Rgba>;
  /** Sizes in CSS pixels. */
  readonly metrics: {
    /** The track header column, left of the arrangement. */
    readonly headerWidth: number;
    /** The ruler, above the arrangement. */
    readonly rulerHeight: number;
    /** Where the loop band is drawn from, at the ruler's bottom above its line; a press from here down is in the band (`ruler.ts`). */
    readonly loopBandTop: number;
    /** Tracks shorter than this draw clips without a name strip or name: a clip this tall is `lod.stripH`. */
    readonly minTrackForNames: number;
  };
  /** Where a clip is drawn in its lane; the clip shader and hit-testing (`editing.ts`) both use it. */
  readonly clip: ClipGeometry;
  readonly fonts: Readonly<Record<FontName, string>>;
}

/** A clip's place in its lane and the parts of it, in CSS pixels. */
export interface ClipGeometry {
  /** Above and below the clip, inside its lane; the lane's seam is below that. */
  readonly inset: number;
  /** The lane's seam under the clip, and the gap left at each end, so clips end to end read as two. */
  readonly line: number;
  readonly radius: number;
  /** The name strip at the top, when the clip is at least `stripW` wide and `stripH` tall. */
  readonly strip: number;
  readonly stripW: number;
  readonly stripH: number;
  /** Between the strip and the waveform. */
  readonly stripGap: number;
  /** Around the waveform, where there is no strip, and below it always. */
  readonly wavePad: number;
}

/** `#rrggbb` and an alpha as RGBA from 0 to 1. */
function rgba(hex: string, alpha = 1): Rgba {
  const c = hexToRgba(hex, alpha);
  return [c[0], c[1], c[2], c[3]];
}

/** The timeline's palette for a theme. */
export function createPalette(theme: Theme): Palette {
  const { colour: c, alpha: a, size, lod } = theme;
  const clip: ClipGeometry = {
    inset: size.clipInset,
    line: size.line,
    radius: theme.radius.clip,
    strip: size.clipStrip,
    stripW: lod.stripW,
    stripH: lod.stripH,
    stripGap: theme.space[0],
    wavePad: size.wavePad,
  };
  const tracks = theme.tracks.map((t) => rgba(t)) as unknown as Eight<Rgba>;
  return {
    theme,
    colours: {
      background: rgba(c.bg),
      laneEven: rgba(c.laneEven),
      laneOdd: rgba(c.laneOdd),
      laneSeam: rgba(c.lineFaint),
      below: rgba(c.surface0),
      gridBar: rgba(c.line),
      gridBeat: rgba(c.lineFaint),
      gridSub: rgba(c.lineFaint, a.dim),
      ruler: rgba(c.surface1),
      rulerLine: rgba(c.line),
      rulerBar: rgba(c.lineStrong),
      rulerBeat: rgba(c.line),
      rulerText: rgba(c.text2),
      rulerTextDim: rgba(c.text3),
      header: rgba(c.surface1),
      headerSeam: rgba(c.lineFaint),
      headerBorder: rgba(c.line),
      headerText: rgba(c.text),
      headerNumber: rgba(c.text3),
      statusText: rgba(c.text3),
      hintText: rgba(c.text3),
      clipText: rgba(c.text),
      missingText: rgba(c.text2),
      playhead: rgba(c.playhead),
      keyline: rgba(c.keyline),
      selection: rgba(c.selection),
      gainLine: rgba(c.selection, a.gainLine),
      loopBand: rgba(c.loop, a.loopBand),
      loopEnd: rgba(c.loop),
      loopBandOff: rgba(c.loop, a.loopBandOff),
      loopEndOff: rgba(c.text3),
      loopLane: rgba(c.loop, a.loopLane),
      loopLaneOff: rgba(c.loop, a.loopLaneOff),
      loopLine: rgba(c.loop, a.loopLine),
      dropLane: rgba(c.text, a.drag),
      dropLine: rgba(c.text, a.ghostEdge),
    },
    tracks,
    metrics: {
      headerWidth: size.header,
      rulerHeight: size.ruler,
      loopBandTop: size.ruler - size.line - size.loopBand,
      minTrackForNames: lod.stripH + 2 * clip.inset + clip.line,
    },
    clip,
    fonts: {
      clip: fontString(theme, 'ui', 'xs', 'bold'),
      clipNote: fontString(theme, 'ui', '2xs', 'medium'),
      ruler: fontString(theme, 'mono', '2xs', 'medium'),
      trackName: fontString(theme, 'ui', 'md', 'bold'),
      trackNumber: fontString(theme, 'mono', '2xs', 'medium'),
      status: fontString(theme, 'mono', '2xs', 'regular'),
      hint: fontString(theme, 'ui', 'xs', 'medium'),
    },
  };
}

/** Signal Ink, the theme that ships. */
export const defaultPalette: Palette = createPalette(ink);

/** A track's colour, by its row. */
export function trackColour(palette: Palette, row: number): Rgba {
  const n = palette.tracks.length;
  return palette.tracks[((row % n) + n) % n] ?? palette.tracks[0];
}

/** How tall a clip is drawn in a lane `trackHeight` tall. */
export function clipHeight(geometry: ClipGeometry, trackHeight: number): number {
  return Math.max(trackHeight - 2 * geometry.inset - geometry.line, 1);
}

/** Whether clips in a lane this tall have a name strip (if they are wide enough: `stripW`). */
export function hasStrip(geometry: ClipGeometry, trackHeight: number): boolean {
  return clipHeight(geometry, trackHeight) >= geometry.stripH;
}
