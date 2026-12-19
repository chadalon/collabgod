// SPDX-License-Identifier: GPL-3.0-or-later
//
// A key pressed in the page's own question, such as the one about unsaved changes, is the
// question's (#197). That question is a modal <dialog> (`prompts.ts`) whose buttons are not
// fields, so without this a key pressed there reached the shell's key listener: a clip key,
// undo or redo edited the project behind it once the question was answered, Ctrl+N asked
// the question again, and L and Home moved the transport. It holds wherever the focus is: a
// click on the question's text leaves it on the page's body. Through the shell's own keydown
// listener, against a fake app with no display.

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

  it('runs nothing behind the question when a key is pressed in it', async () => {
    const asked: string[] = [];
    let answer: (value: UnsavedAnswer) => void = () => undefined;
    const host = new FakeHost({
      handlers: { engineReadback: () => ({ ...functions.engineReadback.example.result, tracks: [] }) },
    });
    const surface = { gl: null, canvas: {}, setPainter: () => undefined } as unknown as Surface;
    const panel = { hidden: true, textContent: '' } as unknown as HTMLElement;
    // On screen from when the question is asked until it is answered, as `PagePrompts` is.
    let showing = false;
    const shell = new Shell(host, surface, panel, undefined, {
      prompts: {
        unsavedChanges: (name, doing) => {
          asked.push(`${doing} ${name}`);
          showing = true;
          return new Promise<UnsavedAnswer>(
            (resolve) =>
              (answer = (value) => {
                showing = false;
                resolve(value);
              }),
          );
        },
        cannotOpen: () => Promise.resolve(false),
        tell: () => Promise.resolve(),
        get open() {
          return showing;
        },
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
    /** Presses a key, with Ctrl if `ctrl` and Shift if `shift`, on `target`: the page, or a button in an open dialog. */
    const press = (key: string, target: unknown = null, ctrl = false, shift = false): boolean => {
      let prevented = false;
      keydown({
        key,
        ctrlKey: ctrl,
        metaKey: false,
        altKey: false,
        shiftKey: shift,
        target,
        preventDefault: () => (prevented = true),
      });
      return prevented;
    };
    const clips = (): string[] => [...shell.project.view.clips.keys()].sort();

    shell.editor.select('a');
    shell.command('new');
    await vi.waitFor(() => expect(asked).toEqual(['new Untitled']));

    // From here on, record the commands and transport keys that reach the shell.
    const commands = vi.spyOn(shell, 'command');
    const transport = vi.spyOn(shell, 'transportCommand');
    const home = vi.spyOn(shell, 'home');

    // The question is a modal <dialog>. Its Save button has the keyboard; or, after a click on
    // the question's text, which takes no focus, the page's body has it.
    const button = { closest: (selector: string) => (selector === 'dialog[open]' ? {} : null) };
    const body = { closest: () => null };
    const steps = shell.project.history.undo.length;
    for (const target of [button, body]) {
      // A bare key is left to the question: S, Delete, Backspace, Escape and Space may mean
      // something there.
      expect(press('s', target)).toBe(false);
      expect(press('Delete', target)).toBe(false);
      expect(press('Backspace', target)).toBe(false);
      expect(press('Escape', target)).toBe(false);
      expect(press(' ', target)).toBe(false);
      expect(press('l', target)).toBe(false);
      expect(press('Home', target)).toBe(false);
      // The shortcuts the shell owns are taken from the web view, which would otherwise act on them.
      expect(press('d', target, true)).toBe(true);
      expect(press('t', target, true)).toBe(true);
      expect(press('z', target, true)).toBe(true);
      expect(press('y', target, true)).toBe(true);
      expect(press('z', target, true, true)).toBe(true);
      expect(press('n', target, true)).toBe(true);
      expect(press('o', target, true)).toBe(true);
      expect(press('s', target, true)).toBe(true);
      expect(press('s', target, true, true)).toBe(true);
    }

    // None of them ran a command, moved the transport or changed the selection.
    expect(commands).not.toHaveBeenCalled();
    expect(transport).not.toHaveBeenCalled();
    expect(home).not.toHaveBeenCalled();
    expect(shell.editor.selected?.id).toBe('a');

    // The person keeps the project. An edit made now is made after anything those keys
    // queued: once it is, they have had their effect, and the question was asked once.
    answer('cancel');
    expect(await shell.project.edit({ type: 'tempo.set', tempo: 140 })).toBe(true);
    expect(asked).toEqual(['new Untitled']);
    expect(clips()).toEqual(['a', 'b']);
    expect(shell.project.view.clips.get('a')?.start).toBe(1000);
    expect(shell.project.history.undo).toHaveLength(steps + 1);
    expect(shell.project.history.redo).toHaveLength(0);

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
