// SPDX-License-Identifier: GPL-3.0-or-later

import { backgroundColour } from '@collabgod/bridge';
import { describe, expect, it } from 'vitest';
import { cssRgb } from '../src/selfcheck';
import type { ProjectCommand } from '../src/shell';
import html from '../index.html?raw';

/** The opening tag of the element with this id, or undefined. */
function tag(id: string): string | undefined {
  return new RegExp(`<[a-z]+\\s[^>]*\\bid="${id}"[^>]*>`, 's').exec(html)?.[0];
}

describe('index.html', () => {
  it("has the contract's background colour, which the web view and the window use", () => {
    const backgrounds = [...html.matchAll(/background:\s*(#[0-9a-fA-F]{6})/g)].map((m) => m[1]?.toLowerCase());
    expect(backgrounds).toEqual([backgroundColour]);
  });

  it('is plain ASCII, so it reads the same whatever encoding the web view decodes it as', () => {
    // WebKitGTK through JUCE gets no content type for the page and decodes it as
    // windows-1252, ignoring <meta charset>: an ellipsis there became three letters.
    // Write such characters as entities (&hellip;, &middot;) instead.
    expect(html.match(/[^\t\n\r\x20-\x7e]/g) ?? []).toEqual([]);
  });

  it('has the elements the shell draws into', () => {
    expect(html).toContain('<canvas id="surface">');
    expect(html).toContain('<pre id="diagnostics" hidden>');
    expect(html).toContain('<script type="module" src="app.js">');
  });

  it("loads the design system's tokens, then the components that read them", () => {
    const sheets = [...html.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)].map((m) => m[1]);
    expect(sheets).toEqual(['theme.css', 'app.css']);
    // Components are styled in app.css, from tokens: no inline style but the first paint's.
    expect(html).not.toMatch(/\sstyle="/);
    expect([...html.matchAll(/<style>/g)]).toHaveLength(1);
  });

  it('has every element main.ts looks up by id', () => {
    for (const id of [
      'surface',
      'diagnostics',
      'audio',
      'prompt',
      'toolbar',
      'play-button',
      'loop-button',
      'metronome-button',
      'tempo',
      'numerator',
      'denominator',
      'position',
      'project-button',
      'project-menu',
      'project-name',
      'project-unsaved',
      'undo-button',
      'redo-button',
      'snap-button',
      'audio-button',
      'notice',
      'no-webgl',
    ])
      expect(tag(id), id).toBeDefined();
    for (const part of ['bar', 'beat', 'sixteenth', 'clock', 'waiting', 'loop'])
      expect(html).toContain(`data-part="${part}"`);
  });

  it('keeps the controls that the keys depend on native', () => {
    // Space plays and stops in a number field, and the timeline's keys leave fields and lists alone.
    expect(tag('tempo')).toMatch(/^<input\b.*\btype="number"/s);
    expect(tag('numerator')).toMatch(/^<input\b.*\btype="number"/s);
    expect(tag('denominator')).toMatch(/^<select\b/);
    // The pressed state is on aria-pressed, which the shell writes and the stylesheet reads.
    for (const id of ['play-button', 'loop-button', 'metronome-button', 'snap-button'])
      expect(tag(id), id).toMatch(/^<button\b.*\baria-pressed="(true|false)"/s);
    // The questions are a <dialog>, which the shell's keys look for as dialog[open].
    expect(tag('prompt')).toMatch(/^<dialog\b/);
    expect(tag('notice')).toMatch(/\brole="status"/);
  });

  it('has a button for every project command, and the project menu is a disclosure', () => {
    const all: readonly ProjectCommand[] = [
      'new',
      'open',
      'save',
      'saveAs',
      'saveAsNew',
      'undo',
      'redo',
      'addTrack',
      'importAudio',
    ];
    const commands = [...html.matchAll(/data-project="([^"]+)"/g)].map((m) => m[1]);
    expect([...commands].sort()).toEqual([...all].sort());
    expect(tag('project-button')).toMatch(/aria-expanded="false"/);
    expect(tag('project-button')).toMatch(/aria-controls="project-menu"/);
    expect(tag('project-menu')).toMatch(/\bhidden\b/);
    // Nothing to undo or redo when the page opens.
    expect(tag('undo-button')).toMatch(/\bdisabled\b/);
    expect(tag('redo-button')).toMatch(/\bdisabled\b/);
  });

  it('names every button that shows only an icon', () => {
    const buttons = [...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)];
    expect(buttons.length).toBeGreaterThan(10);
    for (const [, attributes = '', content = ''] of buttons) {
      const text = content.replace(/<[^>]+>/g, '').trim();
      expect(text !== '' || /aria-label="[^"]+"/.test(attributes), attributes).toBe(true);
    }
  });
});

describe('cssRgb', () => {
  it('writes a colour the way getComputedStyle reports it', () => {
    expect(cssRgb('#0b0d12')).toBe('rgb(11, 13, 18)');
    expect(cssRgb('#ffffff')).toBe('rgb(255, 255, 255)');
  });
});
