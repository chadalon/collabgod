// SPDX-License-Identifier: GPL-3.0-or-later
//
// The timeline's colours and sizes. The design system (#33) owns the palette and will
// replace these; until then they live here, in one place, as straight (not
// premultiplied) RGBA from 0 to 1.

import { backgroundColour } from '@collabgod/bridge';

export type Rgba = readonly [number, number, number, number];

/** `#rrggbb` and an alpha as RGBA from 0 to 1. */
export function hex(colour: string, alpha = 1): Rgba {
  const n = Number.parseInt(colour.slice(1), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255, alpha];
}

export const colours = {
  background: hex(backgroundColour),
  laneEven: hex('#10131a'),
  laneOdd: hex('#0d1016'),
  laneLine: hex('#1b202b'),
  gridBar: hex('#2a3140'),
  gridBeat: hex('#1c212c'),
  gridSub: hex('#151922'),
  ruler: hex('#141821'),
  rulerLine: hex('#262c39'),
  rulerText: hex('#a3abbd'),
  rulerTextDim: hex('#6c7487'),
  header: hex('#12151d'),
  headerLine: hex('#232836'),
  headerText: hex('#d8dde8'),
  corner: hex('#171b25'),
  statusText: hex('#7d8597'),
  emptyText: hex('#6c7487'),
  clipText: hex('#f1f4fa', 0.92),
  missingText: hex('#c9ced9', 0.85),
  playhead: hex('#ff5c7a'),
  /** The loop range on the ruler, looping and not. */
  loop: hex('#4f8cff', 0.9),
  loopOff: hex('#6c7487', 0.55),
  /** The loop's ends, which a drag takes hold of. */
  loopHandle: hex('#9cc0ff'),
  loopHandleOff: hex('#a3abbd', 0.8),
  /** The band along the bottom of the ruler where the loop is drawn and edited. */
  loopBand: hex('#0f1219'),
} as const;

/** Track colours, by row, until tracks have colours of their own. */
export const trackColours: readonly Rgba[] = [
  hex('#4f8cff'),
  hex('#38c6a8'),
  hex('#e0a83a'),
  hex('#d4648f'),
  hex('#8f7cf0'),
  hex('#6fbf4a'),
  hex('#e07a4f'),
  hex('#4fb8e0'),
];

export function trackColour(row: number): Rgba {
  return trackColours[((row % trackColours.length) + trackColours.length) % trackColours.length] ?? colours.playhead;
}

/** Sizes in CSS pixels. */
export const metrics = {
  /** The track header column, left of the arrangement. */
  headerWidth: 168,
  /** The ruler, above the arrangement. */
  rulerHeight: 28,
  /** A clip's name strip, when its track is tall enough to have one. */
  clipHeader: 14,
  /** Tracks shorter than this draw clips without a name strip or name. */
  minTrackForNames: 30,
} as const;

export const fonts = {
  clip: '600 10.5px system-ui, -apple-system, "Segoe UI", sans-serif',
  ruler: '11px system-ui, -apple-system, "Segoe UI", sans-serif',
  track: '500 12px system-ui, -apple-system, "Segoe UI", sans-serif',
  status: '11px system-ui, -apple-system, "Segoe UI", sans-serif',
  empty: '13px system-ui, -apple-system, "Segoe UI", sans-serif',
} as const;

export type FontName = keyof typeof fonts;
