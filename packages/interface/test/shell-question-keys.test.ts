// SPDX-License-Identifier: GPL-3.0-or-later
//
// A key pressed in the page's own question, such as the one about unsaved changes, is the
// question's (#197). That question is a modal <dialog> (`prompts.ts`) whose buttons are not
// fields, so without this a clip key, undo or redo pressed there reached the shell's key
// listener and edited the project behind it, once the question was answered. Through the
// shell's own keydown listener, against a fake app with no display.

import { FakeHost, functions } from '@collabgod/bridge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UnsavedAnswer } from '../src/project';
import { Shell, inOpenDialog } from '../src/shell';
import type { Surface } from '../src/surface';
import { sample } from './engineHelpers';

describe("keys in the page's own question", () => {
  let listeners: Map<string, (e: unknown) => void>;

  beforeEach(() => {
    listeners = new Map();
    vi.useFakeTimers({ toFake: ['setInterval'] });
    vi.stubGlobal('requestAnimationFrame', () => 0);
    vi.stubGlobal('cancelAnimationFrame', () => undefined);
    vi.stubGlobal('window', { addEventListener: (type: string, f: (e: unknown) => void) => listeners.set(type, f) });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('leaves the project alone when a clip key, undo or redo is pressed in the question', async () => {
    const asked: string[] = [];
    let answer: (value: UnsavedAnswer) => void = () => undefined;
    const host = new FakeHost({
      handlers: { engineReadback: () => ({ ...functions.engineReadback.example.result, tracks: [] }) },
    });
    const surface = { gl: null, canvas: {}, setPainter: () => undefined } as unknown as Surface;
    const panel = { hidden: true, textContent: '' } as unknown as HTMLElement;
    const shell = new Shell(host, surface, panel, undefined, {
      prompts: {
        unsavedChanges: (name, doing) => {
          asked.push(`${doing} ${name}`);
          return new Promise<UnsavedAnswer>((resolve) => (answer = resolve));
        },
        cannotOpen: () => Promise.resolve(false),
        tell: () => Promise.resolve(),
      },
    });
    await shell.start();

    const clip = (id: string, start: number, length: number) =>
      shell.project.edit({
        type: 'clip.add',
        clip: {
          id,
          trackId: 't1',
          start,
          length,
          offset: 0,
          gain: 0,
          fadeIn: 0,
          fadeOut: 0,
          fadeInCurve: 0,
          fadeOutCurve: 0,
          sample: sample(1),
        },
      });
    expect(await shell.project.edit({ type: 'track.add', track: { id: 't1', name: 'Drums', position: 'i' } })).toBe(
      true,
    );
    expect(await clip('a', 1000, 2000)).toBe(true);
    expect(await clip('b', 5000, 1000)).toBe(true);

    const keydown = listeners.get('keydown');
    if (keydown === undefined) throw new Error('the shell listens for no keys');
    /** Presses a key, with Ctrl if `ctrl`, on `target`: the page, or a button in an open dialog. */
    const press = (key: string, target: unknown = null, ctrl = false): boolean => {
      let prevented = false;
      keydown({
        key,
        ctrlKey: ctrl,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        target,
        preventDefault: () => (prevented = true),
      });
      return prevented;
    };
    const clips = (): string[] => [...shell.project.view.clips.keys()].sort();

    shell.editor.select('a');
    shell.command('new');
    await vi.waitFor(() => expect(asked).toEqual(['new Untitled']));

    // The question is a modal <dialog>, and its Save button has the keyboard.
    const button = { closest: (selector: string) => (selector === 'dialog[open]' ? {} : null) };
    const steps = shell.project.history.undo.length;
    // A clip key is left to the question: S, Delete and Backspace may mean something there.
    expect(press('s', button)).toBe(false);
    expect(press('Delete', button)).toBe(false);
    expect(press('Backspace', button)).toBe(false);
    expect(press('d', button, true)).toBe(false);
    // Undo and redo are taken from the web view, which would otherwise undo in the page.
    expect(press('z', button, true)).toBe(true);
    expect(press('y', button, true)).toBe(true);

    // The person keeps the project. An edit made now is made after anything those keys
    // queued: once it is, they have had their effect.
    answer('cancel');
    expect(await shell.project.edit({ type: 'tempo.set', tempo: 140 })).toBe(true);
    expect(clips()).toEqual(['a', 'b']);
    expect(shell.project.view.clips.get('a')?.start).toBe(1000);
    expect(shell.project.history.undo).toHaveLength(steps + 1);

    // The same key on the page edits the clip, as before.
    expect(press('Delete')).toBe(true);
    await vi.waitFor(() => expect(clips()).toEqual(['b']));
  });

  it('knows a key in an open dialog from one on the page', () => {
    const inside = { closest: (selector: string) => (selector === 'dialog[open]' ? {} : null) };
    const outside = { closest: () => null };
    expect(inOpenDialog(inside as unknown as EventTarget)).toBe(true);
    expect(inOpenDialog(outside as unknown as EventTarget)).toBe(false);
    expect(inOpenDialog(null)).toBe(false);
    expect(inOpenDialog({} as EventTarget)).toBe(false);
  });
});
