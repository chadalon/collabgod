// SPDX-License-Identifier: GPL-3.0-or-later
//
// The design system's gallery (#33): Signal's tokens and the product's components and
// timeline, live, in the theme chosen at the top (Ink, which ships, or Velvet and
// Daylight, which are data to prove that the whole token set swaps). Swapping a theme
// changes the CSS custom properties on this page and in every window, and the palette of
// every timeline, without a reload.
//
// It needs no app: `npm run gallery -w @collabgod/interface` serves it to a browser, and
// `CollabGod --ui-dir packages/interface/gallery/dist` opens it in the app's own web view.
// It is built from the product's own code and CSS (build.mjs here); nothing in it is
// shipped. `#theme=velvet` in the address opens it in another theme.

import { ink, type Theme, themes } from '@collabgod/design';
import indexHtml from '../index.html';
import {
  askAgain,
  audioStatus,
  type BarState,
  forceStates,
  memberColour,
  openAudioPanel,
  pageWindow,
  type PageWindow,
  productPage,
  setUpBar,
  setWindowTheme,
  showDiagnostics,
  showNotice,
  themeStyle,
} from './components';
import { append, h, section } from './dom';
import { presenceSection } from './presence';
import { galleryClips, gallerySession } from './session';
import { type GalleryTimeline, galleryTimeline, type TimelineSpec, timelineFigure } from './timelines';
import { tokenSections } from './tokens';
import { fitToolbar } from '../src/toolbar';

const page = productPage(indexHtml);
const root = document.getElementById('gallery') as HTMLElement;
const themeStyleElement = document.getElementById('g-theme') as HTMLStyleElement;

const fromAddress = /theme=(\w+)/.exec(location.hash)?.[1];
let theme: Theme = themes.find((t) => t.id === fromAddress) ?? ink;
themeStyleElement.textContent = themeStyle(theme);
forceStates(document);

const windows: PageWindow[] = [];
const timelines: GalleryTimeline[] = [];

// ---------------------------------------------------------------------------- the header

const themeButtons = themes.map((t) =>
  h(
    'button',
    { class: 'btn btn--toggle btn--labelled', type: 'button', 'aria-pressed': String(t === theme), 'data-theme': t.id },
    h('span', { class: 'label' }, t.name),
  ),
);
const reduce = matchMedia('(prefers-reduced-motion: reduce)');
const nav: readonly [string, string][] = [
  ['timeline', 'Timeline'],
  ['buttons', 'Buttons'],
  ['transport', 'Transport bar'],
  ['questions', 'Questions'],
  ['notices', 'Notice'],
  ['audio-settings', 'Audio settings'],
  ['trouble', 'Diagnostics'],
  ['colour', 'Colour'],
  ['tracks', 'Tracks'],
  ['checks', 'Checks'],
  ['type', 'Type'],
  ['space', 'Space'],
  ['sizes', 'Sizes'],
  ['motion', 'Motion'],
  ['presence', 'Presence'],
];
append(root, [
  h(
    'header',
    { class: 'g-header' },
    h(
      'div',
      { class: 'g-title' },
      h('span', { class: 'g-logo' }),
      h('h1', {}, 'CollabGod design system'),
      h('span', { class: 'g-note' }, `Signal v0 · ${reduce.matches ? 'reduced motion on' : 'full motion'}`),
    ),
    h('div', { class: 'g-themes', role: 'group', 'aria-label': 'Theme' }, ...themeButtons),
    h('nav', { class: 'g-nav' }, ...nav.map(([id, label]) => h('a', { href: `#${id}` }, label))),
  ),
]);
// The logo from the product's sprite, which the page takes from index.html.
if (page.sprite !== null) document.body.prepend(document.importNode(page.sprite, true));
const logo = root.querySelector('.g-logo');
if (logo !== null) logo.innerHTML = '<svg class="logo" aria-hidden="true"><use href="#i-logo"></use></svg>';

// ---------------------------------------------------------------------------- the timeline

const data = gallerySession();
const timelineSection = section(
  'timeline',
  'Timeline',
  'The real timeline, on the GPU with WebGL2, drawing a sample session with every clip state: normal, selected with its trim bars, fade handles and gain line; fades with their curves; a gain below 0 dB; a clip too narrow for its name strip; a clip whose file is missing (stripes, a dashed edge, “Not on this machine”); one still loading (a shimmer, still under reduced motion) and one that could not be read (a dotted centre line). Then the playhead and its tab, the loop in the ruler and the lanes, the track headers, and the drop area below the last lane. Pan, zoom, seek, loop and edit as in the app; edits change this page only.',
);
root.append(timelineSection);
const notice = document.getElementById('notice') as HTMLElement;
let noticeTimer: ReturnType<typeof setTimeout> | undefined;
const tellPerson = (text: string): void => {
  notice.textContent = text;
  notice.hidden = false;
  if (noticeTimer !== undefined) clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => (notice.hidden = true), theme.motion.duration.toast);
};
const specs: readonly (readonly TimelineSpec[])[] = [
  [
    {
      title: 'Arrangement.',
      note: '72 px tracks. “Rhodes chords” is selected; the loop runs from bar 5 to bar 9.',
      height: 28 + 6 * 72 + 64,
      trackHeight: 72,
      fromBar: 1,
      bars: 16.6,
      select: galleryClips.selected,
      loopOn: true,
      status: '6 tracks · 124 BPM',
    },
  ],
  [
    {
      title: 'Short tracks, 40 px.',
      note: 'Too short for name strips. The loop is off, so it is dim.',
      height: 28 + 6 * 40 + 24,
      trackHeight: 40,
      fromBar: 1,
      bars: 16.6,
      loopOn: false,
      status: '40 px',
    },
    {
      title: 'Shortest, 16 px.',
      note: 'The least the camera allows.',
      height: 28 + 6 * 16 + 24,
      trackHeight: 16,
      fromBar: 1,
      bars: 16.6,
      loopOn: false,
      status: '16 px',
    },
  ],
  [
    {
      title: 'Close up, 112 px.',
      note: '“Warm pad” selected with its fade-out curve; loading and unreadable clips; files dragged over the drop area.',
      height: 28 + 3 * 112 + 88,
      trackHeight: 112,
      fromBar: 12.4,
      bars: 4.8,
      scrollRows: 3,
      select: 'pad-2',
      loopOn: true,
      dropAt: { bar: 13.5, row: 6 },
      status: 'Close up',
    },
  ],
];
for (const row of specs) {
  // The whole row on the page first, so each canvas has its final width when its camera is fitted.
  const figures = row.map((spec) => ({ spec, ...timelineFigure(spec) }));
  timelineSection.append(h('div', { class: 'g-row' }, ...figures.map((f) => f.figure)));
  for (const { spec, canvas } of figures) {
    const made = galleryTimeline(canvas, spec, data, () => timelines, tellPerson);
    if (made !== undefined) {
      made.setTheme(theme);
      timelines.push(made);
    }
  }
}

// ---------------------------------------------------------------------------- components

const states = ['Rest', 'Hover', 'Pressed', 'Keyboard focus', 'Disabled'] as const;
const stateClass: Record<(typeof states)[number], string> = {
  Rest: '',
  Hover: 'is-hover',
  Pressed: 'is-active',
  'Keyboard focus': 'is-focus',
  Disabled: '',
};
const icon = (id: string, extra = ''): string =>
  `<svg class="icon ${extra}" aria-hidden="true"><use href="#${id}"></use></svg>`;
const variants: readonly { name: string; className: string; html: string; pressed?: boolean }[] = [
  { name: 'Secondary', className: 'btn', html: 'Open…' },
  { name: 'Primary', className: 'btn btn--primary', html: 'Save' },
  { name: 'Ghost', className: 'btn btn--ghost', html: 'Cancel' },
  { name: 'Danger', className: 'btn btn--danger', html: 'Do not save' },
  {
    name: 'Labelled',
    className: 'btn btn--labelled',
    html: `${icon('i-import')}<span class="label">Import audio…</span>`,
  },
  { name: 'Icon', className: 'btn btn--icon', html: icon('i-undo') },
  { name: 'Toggle, off', className: 'btn btn--toggle', html: icon('i-loop'), pressed: false },
  { name: 'Toggle, on', className: 'btn btn--toggle', html: icon('i-loop'), pressed: true },
  {
    name: 'Labelled toggle, on',
    className: 'btn btn--toggle btn--labelled',
    html: `${icon('i-snap')}<span class="label">Snap</span>`,
    pressed: true,
  },
  {
    name: 'Play, stopped',
    className: 'btn btn--play',
    html: `${icon('i-play', 'i-play')}${icon('i-stop', 'i-stop')}`,
    pressed: false,
  },
  {
    name: 'Play, playing',
    className: 'btn btn--play',
    html: `${icon('i-play', 'i-play')}${icon('i-stop', 'i-stop')}`,
    pressed: true,
  },
];
const matrix = h(
  'table',
  { class: 'g-table g-matrix' },
  h('thead', {}, h('tr', {}, h('th', {}, 'Button'), ...states.map((s) => h('th', {}, s)))),
  h(
    'tbody',
    {},
    ...variants.map((v) =>
      h(
        'tr',
        {},
        h('th', { scope: 'row' }, v.name),
        ...states.map((s) => {
          const button = h('button', {
            type: 'button',
            class: `${v.className} ${stateClass[s]}`.trim(),
            'aria-label': v.name,
            'aria-pressed': v.pressed === undefined ? undefined : String(v.pressed),
            disabled: s === 'Disabled',
          });
          button.innerHTML = v.html;
          return h('td', {}, button);
        }),
      ),
    ),
  ),
);
const symbols = Array.from(page.sprite?.querySelectorAll('symbol') ?? []).map((symbol) =>
  h('figure', { class: 'g-icon' }, h('span', {}), h('figcaption', { class: 'g-mono' }, symbol.id)),
);
for (const [i, figure] of symbols.entries()) {
  const id = page.sprite?.querySelectorAll('symbol')[i]?.id ?? '';
  const holder = figure.querySelector('span');
  if (holder !== null) holder.innerHTML = icon(id);
}
root.append(
  section(
    'buttons',
    'Buttons',
    'Every kind of button in app.css, in every state. Hover, press and keyboard focus are held still with app.css’s own rules (see forceStates in gallery/components.ts). Toggles say pressed with a fill step, a light icon and a bar along the bottom edge: three cues, none of them hue. Then the icons, Signal’s 16 px grid with 1.5 px round strokes.',
    matrix,
    h('div', { class: 'g-icons' }, ...symbols),
  ),
);

/** A row of windows, or one, in a section. */
const row = (parent: HTMLElement): HTMLElement => {
  const line = h('div', { class: 'g-row' });
  parent.append(line);
  return line;
};
const loading: Promise<PageWindow>[] = [];
const open = (
  parent: HTMLElement,
  spec: Parameters<typeof pageWindow>[2],
  setup: Parameters<typeof pageWindow>[4],
): void => {
  loading.push(
    pageWindow(parent, page, spec, theme, setup).then((made) => {
      // In the theme chosen while it loaded.
      setWindowTheme(made.doc, theme);
      windows.push(made);
      return made;
    }),
  );
};
const bar = (state: Partial<BarState>): BarState => ({
  name: 'Night drive',
  unsaved: false,
  undo: false,
  redo: false,
  playing: false,
  looping: false,
  metronome: false,
  snap: true,
  seconds: 0,
  waiting: false,
  ...state,
});

const transport = section(
  'transport',
  'Transport bar',
  'The bar from index.html, filled in as the shell fills it, one window per state. Its toggles can be pressed. A narrow window gives the labels up for their icons, then wraps the bar, so it never covers the ruler.',
);
root.append(transport);
open(
  row(transport),
  { title: 'Stopped, with the project menu open.', note: 'Nothing to undo yet; “Save” is hovered.', height: 250 },
  (doc, win) => setUpBar(doc, win, bar({ menuOpen: true, hover: ['[data-project="save"]'] })),
);
open(
  row(transport),
  {
    title: 'Playing.',
    note: 'Edited since the last save, so undo is on; the play button has the keyboard focus.',
    height: 47,
  },
  (doc, win) =>
    setUpBar(doc, win, bar({ unsaved: true, undo: true, playing: true, seconds: 14.32, focus: ['#play-button'] })),
);
open(
  row(transport),
  {
    title: 'Looping, waiting for the audio output.',
    note: 'The loop chip says the range; the metronome is on; the tempo field has the focus.',
    height: 47,
  },
  (doc, win) =>
    setUpBar(
      doc,
      win,
      bar({
        unsaved: true,
        undo: true,
        redo: true,
        looping: true,
        metronome: true,
        waiting: true,
        seconds: 9.68,
        focus: ['.field'],
      }),
    ),
);
const narrow = row(transport);
open(
  narrow,
  {
    title: 'At 900 px.',
    note: 'Labels give way to icons; the clock and the loop chip go (the ruler shows the loop).',
    height: 47,
    width: 900,
  },
  (doc, win) => setUpBar(doc, win, bar({ playing: true, looping: true, seconds: 9.68, unsaved: true, undo: true })),
);
open(narrow, { title: 'At 460 px.', note: 'The bar wraps.', height: 150, width: 460 }, (doc, win) =>
  setUpBar(doc, win, bar({ playing: true, looping: true, seconds: 9.68, unsaved: true, undo: true })),
);

const questions = section(
  'questions',
  'Questions',
  'The project’s questions, asked by the real PagePrompts in a <dialog>: a scrim, then the box, with the answer that loses work on its own at the left and Enter’s answer focused. Answer one and it is asked again.',
);
root.append(questions);
const questionRow = row(questions);
const answer = (label: HTMLElement) => (value: unknown) => {
  label.textContent = ` Answered: ${String(value)}.`;
};
const unsavedAnswer = h('span', { class: 'g-note' });
const backupAnswer = h('span', { class: 'g-note' });
open(questionRow, { title: 'Unsaved changes.', height: 300 }, (doc, win) => {
  setUpBar(doc, win, bar({ unsaved: true, undo: true }));
  askAgain(doc, (p) => p.unsavedChanges('Night drive', 'close'), answer(unsavedAnswer));
});
open(questionRow, { title: 'A project that would not open.', height: 300 }, (doc, win) => {
  setUpBar(doc, win, bar({ name: 'Untitled' }));
  askAgain(
    doc,
    (p) => p.cannotOpen('Night drive.collabgod is not a project file this version can read.', true),
    answer(backupAnswer),
  );
});
questions.querySelectorAll('figcaption')[0]?.append(unsavedAnswer);
questions.querySelectorAll('figcaption')[1]?.append(backupAnswer);

const notices = section(
  'notices',
  'Notice',
  'What the page tells the person for a few seconds, at the bottom: the toast. Click in a window to see it arrive again. The bar at its left is a member’s colour when a member caused it (Phase 2), grey otherwise.',
);
root.append(notices);
const noticeRow = row(notices);
open(noticeRow, { title: 'From the page.', height: 150, bare: true }, (doc) =>
  showNotice(doc, 'Drop audio on a track, or below the last one for a new track.'),
);
open(noticeRow, { title: 'From a member.', height: 150, bare: true }, (doc) =>
  showNotice(doc, 'Theo moved “Rhodes chords” while you were dragging it.', memberColour(theme)),
);

const audio = section(
  'audio-settings',
  'Audio settings',
  'The real AudioPanel, on made-up devices: no app is behind it. Its lists are native, so they keep the web view’s own keyboard use.',
);
root.append(audio);
open(row(audio), { title: 'An output open.', height: 360 }, (doc, win) => {
  setUpBar(doc, win, bar({}));
  return openAudioPanel(doc, audioStatus('open'));
});
const audioRow = row(audio);
open(
  audioRow,
  { title: 'The chosen output unplugged.', note: 'Playing on another meanwhile; rate and size locked.', height: 470 },
  (doc, win) => {
    setUpBar(doc, win, bar({}));
    return openAudioPanel(doc, audioStatus('fallback'));
  },
);
open(audioRow, { title: 'No output at all.', height: 470 }, (doc, win) => {
  setUpBar(doc, win, bar({}));
  return openAudioPanel(doc, audioStatus('none'));
});

const trouble = section(
  'trouble',
  'Diagnostics and no WebGL2',
  'The diagnostics panel (Ctrl+Shift+D in the app), not connected to an app, and the message a web view without WebGL2 shows in place of the timeline.',
);
root.append(trouble);
open(row(trouble), { title: 'Diagnostics, and no WebGL2.', height: 300 }, (doc, win) => {
  setUpBar(doc, win, bar({}));
  showDiagnostics(doc);
});

// ---------------------------------------------------------------------------- tokens and presence

const tokens = h('div', { class: 'g-tokens' });
const presence = h('div', { class: 'g-presence-holder' });
root.append(tokens, presence);
const drawTokens = (): void => {
  tokens.replaceChildren(...tokenSections(theme));
  presence.replaceChildren(presenceSection(theme));
};
drawTokens();

// ---------------------------------------------------------------------------- switching themes

const setTheme = (next: Theme): void => {
  theme = next;
  themeStyleElement.textContent = themeStyle(theme);
  for (const button of themeButtons) button.setAttribute('aria-pressed', String(button.dataset['theme'] === theme.id));
  for (const t of timelines) t.setTheme(theme);
  for (const w of windows) {
    setWindowTheme(w.doc, theme);
    const toolbar = w.doc.getElementById('toolbar');
    if (toolbar !== null) fitToolbar(toolbar);
    const member = w.doc.getElementById('notice');
    if (member?.style.getPropertyValue('--presence') !== '')
      member?.style.setProperty('--presence', memberColour(theme));
  }
  drawTokens();
  history.replaceState(null, '', `#theme=${theme.id}`);
};
for (const button of themeButtons)
  button.addEventListener('click', () => {
    const next = themes.find((t) => t.id === button.dataset['theme']);
    if (next !== undefined && next !== theme) setTheme(next);
  });

// Every window has loaded and been set up: say so, for a screenshot to wait for.
void Promise.all(loading).then(
  () => {
    document.body.dataset['ready'] = 'true';
  },
  (e: unknown) => {
    tellPerson(`A window could not be set up: ${e instanceof Error ? e.message : String(e)}`);
    document.body.dataset['ready'] = 'failed';
  },
);
