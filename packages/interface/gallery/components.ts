// SPDX-License-Identifier: GPL-3.0-or-later
//
// The page's components in the gallery, as the app has them: the markup is the product's
// own index.html, the styles its dist/theme.css and dist/app.css, and what fills them its
// own code (AudioPanel, PagePrompts, DisclosureMenu, fitToolbar, positionParts,
// formatDiagnostics). Nothing is restyled here.
//
// Each component is shown in a "window": an iframe holding index.html without its script,
// so the page's ids, its fixed dialog, notice and panels, and its narrow-width fitting all
// behave as in the app, one window per state. Hover, press and keyboard focus cannot be
// held still for a picture, so `forceStates` gives every :hover, :active, :focus-visible
// and :focus-within rule of app.css a second selector, `.is-hover`, `.is-active` or
// `.is-focus`, which the gallery sets on a specimen. The rules themselves are app.css's.

import type { Theme } from '@collabgod/design';
import { derivePresence, presenceDefaults, themeCss } from '@collabgod/design';
import type { TimelineValues } from '@collabgod/session';
import type { AudioBackend, AudioChoice, AudioDevices, AudioStatus } from '../src/audio';
import { AudioPanel } from '../src/audio';
import { formatDiagnostics } from '../src/diagnostics';
import { PagePrompts } from '../src/prompts';
import { DisclosureMenu, fitToolbar, shortcutText } from '../src/toolbar';
import { formatLoopRange, positionParts } from '../src/transport';
import { h } from './dom';

// ---------------------------------------------------------------------------- forced states

const forced: readonly (readonly [RegExp, string])[] = [
  [/:hover\b/g, '.is-hover'],
  [/:active\b/g, '.is-active'],
  [/:focus-visible\b/g, '.is-focus'],
  [/:focus-within\b/g, '.is-focus'],
];

/** A selector list split at its top-level commas. */
function splitSelectors(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') depth--;
    else if (c === ',' && depth === 0) {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts;
}

/** Gives each state rule in `rules` a class-based twin, in place, keeping the cascade's order. */
function forceRules(rules: CSSRuleList): void {
  for (const rule of Array.from(rules)) {
    // By shape, not instanceof: a window's rules are from another realm.
    const style = rule as Partial<CSSStyleRule>;
    if (typeof style.selectorText === 'string') {
      const parts = splitSelectors(style.selectorText);
      const twins = parts
        .filter((p) => forced.some(([pattern]) => p.match(pattern) !== null))
        .map((p) => forced.reduce((s, [pattern, cls]) => s.replace(pattern, cls), p));
      if (twins.length > 0) style.selectorText = [...parts, ...twins].join(', ');
    } else if ('cssRules' in rule) {
      forceRules((rule as CSSGroupingRule).cssRules);
    }
  }
}

/** Gives app.css in `doc` its forced-state twins. */
export function forceStates(doc: Document): void {
  for (const sheet of Array.from(doc.styleSheets))
    if (sheet.href?.endsWith('/app.css') === true) forceRules(sheet.cssRules);
}

// ---------------------------------------------------------------------------- the page's markup

/** The product's index.html, as text: the gallery takes its markup from it. */
export interface ProductPage {
  /** index.html without its script, with a style element for the gallery's theme. */
  readonly windowHtml: string;
  /** The icon sprite, for the gallery's own page. */
  readonly sprite: Element | null;
}

export function productPage(indexHtml: string): ProductPage {
  const parsed = new DOMParser().parseFromString(indexHtml, 'text/html');
  const windowHtml = indexHtml
    .replace(/<script\b[^>]*\bsrc="app\.js"[^>]*><\/script>/, '')
    .replace('</head>', '<style id="g-theme"></style></head>');
  return { windowHtml, sprite: parsed.querySelector('svg.sprite') };
}

/**
 * The theme's tokens as a window or the gallery takes them: theme.css's rules for another
 * theme, its reduced-motion rule included, and the page behind it in the theme's colour
 * (in the app it is the contract's, which is Ink's, for first paint).
 */
export function themeStyle(theme: Theme): string {
  return `${themeCss(theme)}html, body { background: var(--color-bg); }\n`;
}

// ---------------------------------------------------------------------------- windows

export interface PageWindow {
  readonly doc: Document;
  readonly frame: HTMLIFrameElement;
}

export interface WindowSpec {
  readonly title: string;
  readonly note?: string;
  readonly height: number;
  /** CSS pixels; the column's width if not given. */
  readonly width?: number;
  /** Hide the transport bar: the window shows only what is set up in it. */
  readonly bare?: boolean;
}

/** A window of the product's page in `parent`, set up by `setup` once it has loaded. */
export function pageWindow(
  parent: HTMLElement,
  page: ProductPage,
  spec: WindowSpec,
  theme: Theme,
  setup: (doc: Document, win: Window) => void | Promise<void>,
): Promise<PageWindow> {
  const frame = h('iframe', {
    class: 'g-window',
    title: spec.title,
    style: `height: ${spec.height}px;${spec.width === undefined ? '' : ` width: ${spec.width}px;`}`,
  });
  const figure = h(
    'figure',
    { class: spec.width === undefined ? 'g-figure' : 'g-figure g-figure--fixed' },
    h('figcaption', {}, h('strong', {}, spec.title), spec.note === undefined ? '' : ` ${spec.note}`),
    frame,
  );
  parent.append(figure);
  return new Promise((resolve, reject) => {
    frame.addEventListener(
      'load',
      () => {
        const doc = frame.contentDocument;
        const win = frame.contentWindow;
        if (doc === null || win === null) {
          reject(new Error(`${spec.title}: the window has no document`));
          return;
        }
        setWindowTheme(doc, theme);
        forceStates(doc);
        if (spec.bare === true) {
          const top = doc.getElementById('top');
          if (top !== null) top.hidden = true;
        }
        void Promise.resolve(setup(doc, win)).then(() => resolve({ doc, frame }), reject);
      },
      { once: true },
    );
    // srcdoc's base URL is the gallery's, so theme.css, app.css and the fonts load from beside it.
    frame.srcdoc = page.windowHtml;
  });
}

export function setWindowTheme(doc: Document, theme: Theme): void {
  const style = doc.getElementById('g-theme');
  if (style !== null) style.textContent = themeStyle(theme);
}

// ---------------------------------------------------------------------------- the transport bar

export interface BarState {
  readonly name: string;
  readonly unsaved: boolean;
  readonly undo: boolean;
  readonly redo: boolean;
  readonly playing: boolean;
  readonly looping: boolean;
  readonly metronome: boolean;
  readonly snap: boolean;
  /** Where the playhead is, in seconds. */
  readonly seconds: number;
  /** The transport waits for the audio output before it plays. */
  readonly waiting: boolean;
  readonly menuOpen?: boolean;
  /** Selectors of elements to show hovered or keyboard-focused. */
  readonly hover?: readonly string[];
  readonly focus?: readonly string[];
}

const timelineValues: TimelineValues = { tempo: 124, timeSignature: { numerator: 4, denominator: 4 } };
const loopRange = { start: 4 * 3840, end: 8 * 3840 };

function el(doc: Document, id: string): HTMLElement {
  const found = doc.getElementById(id);
  if (found === null) throw new Error(`index.html has no #${id}`);
  return found;
}

/**
 * Sets the bar up as the shell does (`Shell.drawTransport` and `drawProjectBar`): the
 * buttons' aria-pressed, the readout's parts, the loop chip and the project's name, and
 * fits it to the window. Its toggles can be pressed; they change only what is shown.
 */
export function setUpBar(doc: Document, win: Window, state: BarState): void {
  const bar = el(doc, 'toolbar');
  const set = (button: HTMLElement, on: boolean): void => button.setAttribute('aria-pressed', String(on));
  const draw = (s: BarState): void => {
    bar.setAttribute('data-state', s.playing ? 'playing' : 'stopped');
    bar.setAttribute('data-loop', s.looping ? 'on' : 'off');
    set(el(doc, 'play-button'), s.playing);
    set(el(doc, 'loop-button'), s.looping);
    set(el(doc, 'metronome-button'), s.metronome);
    set(el(doc, 'snap-button'), s.snap);
    const position = el(doc, 'position');
    const part = (name: string): HTMLElement => position.querySelector(`[data-part="${name}"]`) as HTMLElement;
    const parts = positionParts(s.seconds, timelineValues);
    part('bar').textContent = parts.bar;
    part('beat').textContent = parts.beat;
    part('sixteenth').textContent = parts.sixteenth;
    part('clock').textContent = parts.clock;
    part('waiting').hidden = !s.waiting;
    const chip = part('loop');
    chip.hidden = !s.looping;
    chip.textContent = formatLoopRange(loopRange, timelineValues.timeSignature);
    fitToolbar(bar);
  };
  let now = state;
  draw(now);
  el(doc, 'project-name').textContent = state.name;
  el(doc, 'project-unsaved').hidden = !state.unsaved;
  (el(doc, 'undo-button') as HTMLButtonElement).disabled = !state.undo;
  (el(doc, 'redo-button') as HTMLButtonElement).disabled = !state.redo;
  (el(doc, 'tempo') as HTMLInputElement).value = timelineValues.tempo.toFixed(2);
  const mac = /^Mac/.test(navigator.platform);
  for (const hint of doc.querySelectorAll<HTMLElement>('[data-keys]'))
    hint.textContent = shortcutText(hint.dataset['keys'] ?? '', mac);

  const menu = new DisclosureMenu(el(doc, 'project-button'), el(doc, 'project-menu'), doc);
  if (state.menuOpen === true) menu.setOpen(true);
  for (const selector of state.hover ?? []) doc.querySelector(selector)?.classList.add('is-hover');
  for (const selector of state.focus ?? []) doc.querySelector(selector)?.classList.add('is-focus');

  // The toggles toggle, so the states can be tried; nothing plays.
  const toggles: readonly [string, keyof BarState][] = [
    ['play-button', 'playing'],
    ['loop-button', 'looping'],
    ['metronome-button', 'metronome'],
    ['snap-button', 'snap'],
  ];
  for (const [id, key] of toggles)
    el(doc, id).addEventListener('click', () => {
      now = { ...now, [key]: !now[key] };
      draw(now);
    });
  const fit = (): void => void fitToolbar(bar);
  win.addEventListener('resize', fit);
  void doc.fonts.ready.then(fit);
}

// ---------------------------------------------------------------------------- the audio panel

const types = [
  { name: 'Windows Audio', devices: ['Speakers (Realtek(R) Audio)', 'Scarlett 2i2 USB'] },
  { name: 'Windows Audio (Exclusive Mode)', devices: ['Speakers (Realtek(R) Audio)', 'Scarlett 2i2 USB'] },
  { name: 'ASIO', devices: ['Focusrite USB ASIO'] },
];

const openStatus: AudioStatus = {
  state: 'open',
  type: 'Windows Audio',
  device: 'Scarlett 2i2 USB',
  sampleRate: 48000,
  bufferSize: 480,
  outputLatencyMs: 12.4,
  sampleRates: [44100, 48000, 88200, 96000],
  bufferSizes: [128, 256, 480, 960],
  chosen: { type: 'Windows Audio', device: 'Scarlett 2i2 USB', sampleRate: 48000, bufferSize: 0, audioThreads: 0 },
  audioThreads: 1,
  cpus: 8,
  settled: true,
  lateCallbacks: 0,
  deviceDropouts: 0,
  message: '',
};

/** The output as the app reports it: open, or fallen back to another while the chosen one is unplugged. */
export function audioStatus(kind: 'open' | 'fallback' | 'none'): AudioStatus {
  if (kind === 'open') return openStatus;
  if (kind === 'none')
    return {
      ...openStatus,
      state: 'none',
      type: '',
      device: '',
      sampleRate: 0,
      bufferSize: 0,
      outputLatencyMs: 0,
      sampleRates: [],
      bufferSizes: [],
      settled: false,
      message: 'No output device could be opened: Scarlett 2i2 USB is unplugged and there is no other.',
    };
  return {
    ...openStatus,
    state: 'fallback',
    device: 'Speakers (Realtek(R) Audio)',
    sampleRate: 44100,
    bufferSize: 448,
    outputLatencyMs: 20.3,
    sampleRates: [44100, 48000],
    bufferSizes: [448, 896],
    message: 'Scarlett 2i2 USB is unplugged; playing on Speakers (Realtek(R) Audio) until it is back.',
  };
}

/** A backend with no app behind it: it lists made-up devices and takes every choice. */
function fakeAudio(status: AudioStatus): AudioBackend {
  let now = status;
  const list = (): AudioDevices => ({
    types: types.map((t) => ({
      name: t.name,
      devices: now.state === 'fallback' ? t.devices.filter((d) => d !== now.chosen.device) : t.devices,
    })),
    status: now,
  });
  return {
    list: () => Promise.resolve(list()),
    choose: (choice: AudioChoice) => {
      if (now.state === 'open') now = { ...now, type: choice.type, device: choice.device, chosen: choice };
      return Promise.resolve(now);
    },
    report: (text) => console.warn(text),
  };
}

/** Opens the real panel in a window, on made-up devices. */
export async function openAudioPanel(doc: Document, status: AudioStatus): Promise<void> {
  const root = el(doc, 'audio');
  const button = el(doc, 'audio-button');
  const panel = new AudioPanel(root, fakeAudio(status));
  button.addEventListener('click', () => {
    void panel.toggle().then(() => button.setAttribute('aria-expanded', String(!panel.hidden)));
  });
  await panel.toggle();
  button.setAttribute('aria-expanded', 'true');
}

// ---------------------------------------------------------------------------- the rest

/** Asks the real question in a window, again whenever it is answered; `answered` says how. */
export function askAgain(
  doc: Document,
  ask: (prompts: PagePrompts) => Promise<unknown>,
  answered: (answer: unknown) => void,
): void {
  const prompts = new PagePrompts(el(doc, 'prompt') as HTMLDialogElement);
  const once = (): void => {
    const x = window.scrollX;
    const y = window.scrollY;
    void ask(prompts).then((answer) => {
      answered(answer);
      setTimeout(once, 700);
    });
    // Once it is on screen: the question took the focus, which may have scrolled the gallery
    // to it, and its answer for Enter is shown with the keyboard's ring whatever the browser
    // makes of a focus given by code.
    setTimeout(() => {
      window.scrollTo(x, y);
      doc.querySelector('#prompt .btn--primary')?.classList.add('is-focus');
    }, 0);
  };
  once();
}

/**
 * Shows the notice as the shell does, with its entrance; with `presence`, its bar in a
 * member's colour, as a notice a member caused will have it (Phase 2). The product's CSS has
 * no such notice yet, so the gallery colours the bar itself.
 */
export function showNotice(doc: Document, text: string, presence?: string): void {
  const notice = el(doc, 'notice');
  if (presence !== undefined) {
    const style = doc.getElementById('g-presence') ?? doc.head.appendChild(doc.createElement('style'));
    style.id = 'g-presence';
    style.textContent = `#notice::before { background: ${presence}; }`;
  }
  const show = (): void => {
    notice.hidden = true;
    notice.textContent = text;
    // A frame without it, so the entrance plays again.
    requestAnimationFrame(() => (notice.hidden = false));
  };
  show();
  notice.ownerDocument.addEventListener('click', show);
}

/** The diagnostics panel and the no-WebGL message, as a web view without WebGL2 shows them. */
export function showDiagnostics(doc: Document): void {
  const timings = { samples: 120, medianMs: 0.9, p95Ms: 2.1, maxMs: 4.6 };
  const diagnostics = el(doc, 'diagnostics');
  diagnostics.textContent = formatDiagnostics(
    undefined,
    {
      frameDelivery: 'push',
      framesPerSecond: 60,
      drawnFrames: 3600,
      staleFrames: 12,
      roundTrip: timings,
      probe: { ...timings, medianMs: 17.2, p95Ms: 24.8, maxMs: 33.1 },
      commandBatches: 41,
      commands: 187,
    },
    audioStatus('open'),
    0,
  );
  diagnostics.hidden = false;
  el(doc, 'no-webgl').hidden = false;
}

/** The first default member colour as `theme` draws it, for a notice from a member. */
export function memberColour(theme: Theme): string {
  return derivePresence(presenceDefaults[1] ?? '#ff8dbe', theme).colour;
}
