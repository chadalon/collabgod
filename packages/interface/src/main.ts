// SPDX-License-Identifier: GPL-3.0-or-later
//
// The interface's entry point, bundled into dist/app.js by build.mjs and served to the
// app's web view with theme.css and app.css, the design system's tokens and components (#33).

import { findJuce } from '@collabgod/bridge';
import peakWorkerSource from 'virtual:peak-worker';
import { PagePrompts } from './prompts';
import { type ProjectCommand, Shell } from './shell';
import { DisclosureMenu, fitToolbar, shortcutText } from './toolbar';
import { Surface } from './surface';
import { benchmarkSession } from './timeline/benchmark';
import { GeneratedSamples } from './timeline/generated';
import { generatedSource, noLocalSamples } from './timeline/peakCache';
import { startPeakComputer } from './timeline/peakWorker';
import { Timeline } from './timeline/timeline';

const canvas = document.getElementById('surface') as HTMLCanvasElement;
const panel = document.getElementById('diagnostics') as HTMLElement;
const audioPanel = document.getElementById('audio') as HTMLElement;
const snapButton = document.getElementById('snap-button') as HTMLButtonElement | null;
const toolbar = document.getElementById('toolbar');
const surface = new Surface(canvas);
const juce = findJuce(window as { __JUCE__?: unknown });

if (surface.gl === null) {
  const notice = document.getElementById('no-webgl');
  if (notice !== null) notice.hidden = false;
}

// The bar fits the window: labels give way to icons, then it wraps (src/toolbar.ts).
const fit = (): void => {
  if (toolbar !== null) fitToolbar(toolbar);
};
fit();
window.addEventListener('resize', fit);
// The bundled fonts are wider or narrower than the fallback the bar was first fitted with.
void document.fonts.ready.then(fit);

// The project menu, and its shortcuts as this platform writes them.
const projectButton = document.getElementById('project-button');
const projectMenu = document.getElementById('project-menu');
if (projectButton !== null && projectMenu !== null) new DisclosureMenu(projectButton, projectMenu, document);
const mac = /^Mac/.test(navigator.platform);
for (const hint of document.querySelectorAll<HTMLElement>('[data-keys]'))
  hint.textContent = shortcutText(hint.dataset['keys'] ?? '', mac);

if (juce === undefined) {
  // Opened outside the app, in a browser: an empty timeline that says so, or with
  // #benchmark in the address, the benchmark's session to look at. Nothing is measured.
  if (surface.gl !== null) {
    const samples = new GeneratedSamples();
    const timeline = new Timeline(surface.gl, {
      peaks: generatedSource(samples, startPeakComputer(peakWorkerSource, console.warn), noLocalSamples),
      report: (_, text) => console.warn(text),
    });
    const benchmark = location.hash === '#benchmark';
    if (benchmark) timeline.setSession(benchmarkSession(samples));
    timeline.setStatus(benchmark ? 'Benchmark session, in a browser' : 'This page runs inside the CollabGod app');
    timeline.attach(canvas);
    surface.setPainter(timeline);
    const frame = (): void => {
      surface.draw();
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  }
} else {
  const prompt = document.getElementById('prompt') as HTMLDialogElement;
  const byId = (id: string): HTMLElement => document.getElementById(id) as HTMLElement;
  const position = byId('position');
  const part = (name: string): HTMLElement => position.querySelector(`[data-part="${name}"]`) as HTMLElement;
  const audioButton = document.getElementById('audio-button');
  const shell = new Shell(juce.backend, surface, panel, audioPanel, {
    peakWorkerSource,
    snapButton,
    prompts: new PagePrompts(prompt),
    transportBar: {
      play: byId('play-button') as HTMLButtonElement,
      loop: byId('loop-button') as HTMLButtonElement,
      metronome: byId('metronome-button') as HTMLButtonElement,
      tempo: byId('tempo') as HTMLInputElement,
      numerator: byId('numerator') as HTMLInputElement,
      denominator: byId('denominator') as HTMLSelectElement,
      position: {
        bar: part('bar'),
        beat: part('beat'),
        sixteenth: part('sixteenth'),
        clock: part('clock'),
        waiting: part('waiting'),
        loop: part('loop'),
      },
      root: byId('toolbar'),
      changed: fit,
    },
    projectBar: {
      name: byId('project-name'),
      unsaved: byId('project-unsaved'),
      undo: byId('undo-button') as HTMLButtonElement,
      redo: byId('redo-button') as HTMLButtonElement,
      changed: fit,
    },
    audioButton,
    notice: document.getElementById('notice'),
  });
  audioButton?.addEventListener('click', () => shell.toggleAudio());
  for (const button of document.querySelectorAll<HTMLButtonElement>('[data-project]'))
    button.addEventListener('click', () => shell.command(button.dataset['project'] as ProjectCommand));
  window.addEventListener('error', (e) => shell.report('error', `${e.message} (${e.filename}:${e.lineno})`));
  window.addEventListener('unhandledrejection', (e) => shell.report('error', `Unhandled: ${String(e.reason)}`));
  shell
    .start()
    .catch((e: unknown) => shell.report('error', `Start-up failed: ${e instanceof Error ? e.message : String(e)}`));
}
