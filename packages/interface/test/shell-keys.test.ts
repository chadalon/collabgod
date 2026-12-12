// SPDX-License-Identifier: GPL-3.0-or-later
//
// The project keys (#202): each one, with Ctrl and with Cmd, reaches the shell's command
// and is taken from the web view, and nothing near them does. Ctrl+Shift+Z redoes on
// Windows as Cmd+Shift+Z does on a Mac, beside Ctrl+Y; dropping any of these fails here.
// The keys go through the shell's own keydown listener, against a fake app with no display.

import { FakeHost, functions } from '@collabgod/bridge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type ProjectCommand, Shell } from '../src/shell';
import type { Surface } from '../src/surface';

interface Mods {
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
  alt?: boolean;
}

describe('the project keys', () => {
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

  /** A started shell whose commands are recorded, not run, and a way to press a key on it. */
  async function shellKeys(): Promise<{
    commands: ProjectCommand[];
    press: (key: string, mods?: Mods) => boolean;
  }> {
    const host = new FakeHost({
      handlers: { engineReadback: () => ({ ...functions.engineReadback.example.result, tracks: [] }) },
    });
    const surface = { gl: null, canvas: {}, setPainter: () => undefined } as unknown as Surface;
    const panel = { hidden: true, textContent: '' } as unknown as HTMLElement;
    const shell = new Shell(host, surface, panel);
    await shell.start();
    const commands: ProjectCommand[] = [];
    vi.spyOn(shell, 'command').mockImplementation((which) => void commands.push(which));
    const keydown = listeners.get('keydown');
    if (keydown === undefined) throw new Error('the shell listens for no keys');
    const press = (key: string, mods: Mods = {}): boolean => {
      let prevented = false;
      keydown({
        key,
        ctrlKey: mods.ctrl === true,
        metaKey: mods.meta === true,
        altKey: mods.alt === true,
        shiftKey: mods.shift === true,
        target: null,
        preventDefault: () => (prevented = true),
      });
      return prevented;
    };
    return { commands, press };
  }

  // With Shift held, a web view may give the letter in either case.
  const mapped: [string, string, Mods, ProjectCommand][] = [
    ['N', 'n', {}, 'new'],
    ['O', 'o', {}, 'open'],
    ['S', 's', {}, 'save'],
    ['Shift+S', 's', { shift: true }, 'saveAs'],
    ['Shift+S, capital', 'S', { shift: true }, 'saveAs'],
    ['Z', 'z', {}, 'undo'],
    ['Shift+Z', 'z', { shift: true }, 'redo'],
    ['Shift+Z, capital', 'Z', { shift: true }, 'redo'],
    ['Y', 'y', {}, 'redo'],
  ];

  for (const [modifier, mod] of [
    ['Ctrl', { ctrl: true }],
    ['Cmd', { meta: true }],
  ] as const) {
    it.each(mapped)(`${modifier}+%s runs its command, and the web view does not see it`, async (_, key, mods, want) => {
      const { commands, press } = await shellKeys();
      expect(press(key, { ...mods, ...mod })).toBe(true);
      expect(commands).toEqual([want]);
    });
  }

  it('leaves alone the keys beside them', async () => {
    const { commands, press } = await shellKeys();
    for (const [key, mods] of [
      ['z', {}],
      ['Z', { shift: true }],
      ['y', {}],
      ['z', { ctrl: true, alt: true }],
      ['z', { meta: true, alt: true }],
      ['y', { ctrl: true, shift: true }],
      ['Y', { meta: true, shift: true }],
      ['n', { ctrl: true, shift: true }],
      ['o', { ctrl: true, shift: true }],
    ] as const satisfies readonly (readonly [string, Mods])[])
      expect(press(key, mods), `${JSON.stringify(mods)} ${key}`).toBe(false);
    expect(commands).toEqual([]);
  });
});
