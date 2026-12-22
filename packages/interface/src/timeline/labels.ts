// SPDX-License-Identifier: GPL-3.0-or-later
//
// Text on the timeline. WebGL draws no text, so each distinct label (a clip's name, a
// track's, a bar number) is drawn once with Canvas 2D into one texture, at the display's
// pixel ratio, and the label program (`shaders.ts`) places it texel for texel. A
// thousand clips of twenty samples need twenty names in the texture, not a thousand.
//
// When the texture fills up, it is cleared and filled again with what is on screen:
// `generation` counts the clears so the timeline knows to ask again. The fonts come from
// the palette (`palette.ts`); new fonts, or a bundled font that has finished loading, clear
// it too, since what was drawn before was drawn in another face. `loadLabelFonts` asks for
// every subset up front, which is what WKWebView relies on: it never fires `loadingdone`.
// Elsewhere the timeline also listens for a face that finishes loading later.
//
// A few glyphs that are shapes, not text (`IconName`), are drawn into it the same way, as a
// white mask tinted per instance.

import { defaultPalette, type FontName, type IconName } from './palette';

export interface AtlasRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Packs rectangles into rows, left to right, top to bottom. Never moves what it has placed. */
export class ShelfPacker {
  private shelfY = 0;
  private shelfHeight = 0;
  private x = 0;

  constructor(
    readonly width: number,
    readonly height: number,
    private readonly padding = 1,
  ) {}

  /** A place for a `width` by `height` rectangle, or undefined if there is no room left. */
  place(width: number, height: number): AtlasRect | undefined {
    const w = Math.ceil(width) + this.padding;
    const h = Math.ceil(height) + this.padding;
    if (w > this.width || h > this.height) return undefined;
    if (this.x + w > this.width) {
      this.shelfY += this.shelfHeight;
      this.shelfHeight = 0;
      this.x = 0;
    }
    if (this.shelfY + h > this.height) return undefined;
    const rect = { x: this.x, y: this.shelfY, width: Math.ceil(width), height: Math.ceil(height) };
    this.x += w;
    this.shelfHeight = Math.max(this.shelfHeight, h);
    return rect;
  }

  /** How many rows from the top hold anything: all that needs uploading after a reset. */
  get usedHeight(): number {
    return Math.min(this.height, this.shelfY + this.shelfHeight);
  }

  reset(): void {
    this.shelfY = 0;
    this.shelfHeight = 0;
    this.x = 0;
  }
}

/** The longest label drawn, in CSS pixels; longer text is cut, and the label fades out at its clip's end anyway. */
export const MAX_LABEL_WIDTH = 320;

/** Draws labels into a canvas for the GPU to read. Needs a DOM; tests use `ShelfPacker` directly. */
export class LabelAtlas {
  readonly canvas: HTMLCanvasElement;
  private readonly context: CanvasRenderingContext2D;
  private readonly packer: ShelfPacker;
  /**
   * Where each label is, by font and then text, and each icon, by its name, size and stroke.
   * Looked up for every label every frame, so by maps in turn rather than by a key string,
   * which would be made, and thrown away, each time.
   */
  private readonly entries = new Map<string, Map<string, AtlasRect>>();
  private dirty: AtlasRect[] = [];
  private ratio = 1;
  /** Counts clears. Rectangles from an earlier generation are stale. */
  generation = 0;
  /** A label did not fit since the last clear; clear and fill again on the next layout. */
  full = false;

  private fonts: Readonly<Record<FontName, string>> = defaultPalette.fonts;

  constructor(readonly size = 2048) {
    this.canvas = document.createElement('canvas');
    this.canvas.width = size;
    this.canvas.height = size;
    const context = this.canvas.getContext('2d', { willReadFrequently: true });
    if (context === null) throw new Error('No 2D canvas context for text');
    this.context = context;
    this.packer = new ShelfPacker(size, size);
  }

  get pixelRatio(): number {
    return this.ratio;
  }

  /** Clears everything, for a new pixel ratio or when full. */
  clear(pixelRatio = this.ratio): void {
    this.ratio = pixelRatio;
    this.entries.clear();
    this.packer.reset();
    this.context.clearRect(0, 0, this.size, this.size);
    // A new generation is uploaded whole, so no region is pending.
    this.dirty = [];
    this.generation += 1;
    this.full = false;
  }

  /** Draws labels in these fonts from now on, clearing what was drawn in the old ones. */
  setFonts(fonts: Readonly<Record<FontName, string>>): void {
    this.fonts = fonts;
    this.clear();
  }

  /**
   * Where a glyph is in the texture, `size` CSS pixels square with strokes `stroke` wide,
   * drawing it first if it is new. Undefined if it does not fit.
   */
  icon(name: IconName, size: number, stroke: number): AtlasRect | undefined {
    const key = `${size}\u0000${stroke}`;
    const icons = this.table(`icon\u0000${name}`);
    const known = icons.get(key);
    if (known !== undefined) return known;
    const r = this.ratio;
    const side = Math.ceil(size * r) + 2;
    const rect = this.packer.place(side, side);
    if (rect === undefined) {
      this.full = true;
      return undefined;
    }
    const g = this.context;
    g.save();
    g.beginPath();
    g.rect(rect.x, rect.y, rect.width, rect.height);
    g.clip();
    // Drawn on a 16-unit grid, as the interface's icons are.
    const k = (size * r) / 16;
    g.translate(rect.x + 1, rect.y + 1);
    g.scale(k, k);
    g.strokeStyle = '#ffffff';
    g.fillStyle = '#ffffff';
    g.lineWidth = (stroke * r) / k;
    g.lineJoin = 'round';
    g.lineCap = 'round';
    drawIcon(g, name);
    g.restore();
    icons.set(key, rect);
    this.dirty.push(rect);
    return rect;
  }

  /** Where `text` in `font` is in the texture, drawing it first if it is new. Undefined if it does not fit. */
  get(text: string, font: FontName): AtlasRect | undefined {
    const labels = this.table(font);
    const known = labels.get(text);
    if (known !== undefined) return known;

    const g = this.context;
    const r = this.ratio;
    g.font = scaledFont(this.fonts[font], r);
    const metrics = g.measureText(text);
    const ascent = Math.ceil(metrics.fontBoundingBoxAscent || metrics.actualBoundingBoxAscent || 10 * r);
    const descent = Math.ceil(metrics.fontBoundingBoxDescent || metrics.actualBoundingBoxDescent || 3 * r);
    const width = Math.min(Math.ceil(metrics.width) + 2, Math.ceil(MAX_LABEL_WIDTH * r));
    const rect = this.packer.place(Math.max(1, width), ascent + descent);
    if (rect === undefined) {
      this.full = true;
      return undefined;
    }
    g.save();
    g.beginPath();
    g.rect(rect.x, rect.y, rect.width, rect.height);
    g.clip();
    g.fillStyle = '#ffffff';
    g.textBaseline = 'alphabetic';
    g.textAlign = 'left';
    g.fillText(text, rect.x + 1, rect.y + ascent);
    g.restore();
    labels.set(text, rect);
    this.dirty.push(rect);
    return rect;
  }

  /** The labels in one font, or the icons of one name. */
  private table(key: string): Map<string, AtlasRect> {
    let table = this.entries.get(key);
    if (table === undefined) {
      table = new Map();
      this.entries.set(key, table);
    }
    return table;
  }

  /** Whether anything has been drawn since `takeDirty` was last called. */
  get hasDirty(): boolean {
    return this.dirty.length > 0;
  }

  /**
   * Everything drawn since the last clear, as the rows of the texture in use, for a new
   * generation's upload; undefined if nothing is. What was pending is taken with it. The
   * rows below were drawn in an older generation, and no label of this one reads them.
   */
  takeAll(): ImageData | undefined {
    this.dirty = [];
    const height = this.packer.usedHeight;
    return height === 0 ? undefined : this.context.getImageData(0, 0, this.size, height);
  }

  /** The regions drawn since the last call, to upload to the GPU. After a clear, upload `takeAll` instead. */
  takeDirty(): { readonly rect: AtlasRect; readonly pixels: ImageData }[] {
    const regions = this.dirty.map((rect) => ({
      rect,
      pixels: this.context.getImageData(rect.x, rect.y, rect.width, rect.height),
    }));
    this.dirty = [];
    return regions;
  }
}

/** A CSS font with its pixel size multiplied, so text is drawn at device pixels. */
export function scaledFont(font: string, ratio: number): string {
  return font.replace(/(\d+(?:\.\d+)?)px/, (_, size: string) => `${(Number(size) * ratio).toFixed(2)}px`);
}

/** A glyph's strokes on a 16-unit grid: each icon the timeline draws, by name. */
const icons: Record<IconName, (g: CanvasRenderingContext2D) => void> = {
  // A warning triangle with an exclamation mark, as Signal's icon set draws it.
  warn: (g) => {
    g.beginPath();
    g.moveTo(8, 2.75);
    g.lineTo(14, 13);
    g.lineTo(2, 13);
    g.closePath();
    g.stroke();
    g.beginPath();
    g.moveTo(8, 6.5);
    g.lineTo(8, 9.5);
    g.stroke();
    g.beginPath();
    g.arc(8, 11.4, 0.9, 0, Math.PI * 2);
    g.fill();
  },
};

function drawIcon(g: CanvasRenderingContext2D, name: IconName): void {
  icons[name](g);
}

/**
 * Text with a letter in each subset of the bundled fonts (ADR-0029): Latin, and Latin
 * Extended, from U+0100. `FontFaceSet.load` with no text loads only the faces that cover a
 * space, which is the Latin file, so a name such as `Łódź` would wait for its own face.
 */
export const FONT_SAMPLE = 'A\u0100';

/** The families a CSS font names, such as `'Manrope', system-ui` in `700 11px 'Manrope', system-ui`, unquoted and in lower case. */
export function fontFamilies(font: string): string[] {
  const list = /\d(?:\.\d+)?px(?:\/\S+)?\s+(.*)$/.exec(font)?.[1] ?? '';
  return list
    .split(',')
    .map((family) => unquoted(family))
    .filter((family) => family !== '');
}

/**
 * Whether a face of `family` that has just loaded is one labels are drawn in, so they must
 * be drawn again. A face the page loads for its own text, or a subset of one in another
 * family, changes no label.
 */
export function labelsUseFamily(family: string, fonts: readonly string[]): boolean {
  const name = unquoted(family);
  return fonts.some((font) => fontFamilies(font).includes(name));
}

function unquoted(family: string): string {
  return family
    .trim()
    .replace(/^(['"])(.*)\1$/, '$2')
    .toLowerCase();
}

/** The part of `document.fonts` that loads a face. */
export interface FontLoader {
  load(font: string, text?: string): Promise<unknown>;
}

/** Loads each font in every subset of the bundled fonts; resolves once all have loaded. */
export async function loadLabelFonts(set: FontLoader, fonts: readonly string[]): Promise<void> {
  await Promise.all(fonts.map((font) => set.load(font, FONT_SAMPLE)));
}
