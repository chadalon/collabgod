// SPDX-License-Identifier: GPL-3.0-or-later
//
// Project dialogs never hold up clip edits (#197). A Save As dialog that the person has not
// answered yet is open while a clip is dragged and a key deletes one: both are made at once,
// and the save, when it is answered, has them. A save that is slow to write does hold an edit
// up, since edits are made in turn with it: then the status line says what the edit waits for,
// and a press or a key that does nothing meanwhile says why. Through the shell's own editor
// and keydown listener, against a fake app with no display.

import { FakeHost, functions } from '@collabgod/bridge';
import { loadProject } from '@collabgod/project';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { waitingText } from '../src/clipEditor';
import type { ProjectPrompts, UnsavedAnswer } from '../src/project';
import { Shell } from '../src/shell';
import type { Surface } from '../src/surface';
import { sample } from './engineHelpers';

const none = { shift: false, alt: false };

/** A promise and the function that settles it, for an answer the test gives later. */
function later<T>(): { promise: Promise<T>; answer: (value: T) => void } {
  let answer: (value: T) => void = () => undefined;
  const promise = new Promise<T>((resolve) => (answer = resolve));
  return { promise, answer };
}

describe('project dialogs and clip edits (#197)', () => {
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

  /**
   * A started shell holding one track with clips `a` (ticks 1000 to 3000) and `b` (5000 to 6000),
   * where a pixel is a tick, and the dialogs and writes the test answers.
   */
  async function setup(prompts?: ProjectPrompts) {
    const dialogs: { answer: (path: string | null) => void }[] = [];
    const writes: { path: string; text: string; done: () => void }[] = [];
    let slowWrites = false;
    const host = new FakeHost({
      handlers: {
        engineReadback: () => ({ ...functions.engineReadback.example.result, tracks: [] }),
        chooseProjectFile: () => {
          const dialog = later<string | null>();
          dialogs.push({ answer: dialog.answer });
          return dialog.promise.then((path) => (path === null ? { chosen: false, path: '' } : { chosen: true, path }));
        },
        writeProjectFile: ({ path, text }) => {
          const written = later<undefined>();
          writes.push({ path, text, done: () => written.answer(undefined) });
          if (!slowWrites) written.answer(undefined);
          return written.promise.then(() => ({ backupPath: '', originalPath: '' }));
        },
      },
    });
    const surface = { gl: null, canvas: {}, setPainter: () => undefined } as unknown as Surface;
    const panel = { hidden: true, textContent: '' } as unknown as HTMLElement;
    const notice = { hidden: true, textContent: '' } as unknown as HTMLElement;
    const shell = new Shell(host, surface, panel, undefined, { notice, ...(prompts === undefined ? {} : { prompts }) });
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
    /** Drags the clip under `from` sideways by `by` pixels, and lets go. */
    const drag = (from: number, by: number): void => {
      expect(shell.editor.down(from, 36, none)).toBe(true);
      shell.editor.move(from + by / 2, 36, none);
      shell.editor.move(from + by, 36, none);
      shell.editor.up(from + by, 36, none);
    };
    return {
      shell,
      dialogs,
      writes,
      notice,
      press,
      drag,
      slowWrites: () => (slowWrites = true),
      start: (id: string) => shell.project.view.clips.get(id)?.start,
    };
  }

  it('makes a drag and a key edit at once while a Save As dialog waits for the person, and the save has them', async () => {
    const { shell, dialogs, writes, notice, press, drag, start } = await setup();
    const normalStatus = shell.statusLine;
    shell.command('saveAs');
    await vi.waitFor(() => expect(dialogs).toHaveLength(1));

    // The dialog is open and unanswered. A drag of clip a is made when it is let go.
    drag(1500, 400);
    await vi.waitFor(() => expect(start('a')).toBe(1400));
    await vi.waitFor(() => expect(shell.editor.busy).toBe(false));
    expect(shell.editor.preview).toBeUndefined();
    expect(shell.statusLine).toBe(normalStatus);

    // A press selects clip b, and Delete removes it, at once.
    expect(shell.editor.down(5500, 36, none)).toBe(true);
    shell.editor.up(5500, 36, none);
    expect(shell.editor.selected?.id).toBe('b');
    expect(press('Delete')).toBe(true);
    await vi.waitFor(() => expect(shell.project.view.clips.has('b')).toBe(false));

    // Nothing was ignored, so there was nothing to explain.
    expect(notice.hidden).toBe(true);
    expect(shell.project.unsaved).toBe(true);
    expect(writes).toEqual([]);

    // The person picks where: the file has the project as it is now, both edits in it.
    dialogs[0]?.answer('/songs/Song.collabgod');
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    const saved = loadProject(writes[0]?.text ?? '');
    if (!saved.ok) throw new Error('the save did not load');
    expect(saved.project.session.clips.map((c) => [c.id, c.start])).toEqual([['a', 1400]]);
    await vi.waitFor(() => expect(shell.project.unsaved).toBe(false));
    expect(shell.project.state.name).toBe('Song');
  });

  it('says what an edit waits for while a save is being written, and why a press or a key does nothing', async () => {
    const { shell, dialogs, writes, notice, press, drag, slowWrites, start } = await setup();
    slowWrites();
    shell.command('saveAs');
    await vi.waitFor(() => expect(dialogs).toHaveLength(1));
    dialogs[0]?.answer('/songs/Song.collabgod');
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    expect(shell.project.busyWith).toBe('Saving "Song"');

    // The drag's edit waits for the write: it stays a preview, and the status line says why.
    drag(1500, 400);
    expect(start('a')).toBe(1000);
    expect(shell.editor.preview?.clips.get('a')?.start).toBe(1400);
    expect(shell.editor.busy).toBe(true);
    expect(shell.statusLine).toBe(waitingText('Saving "Song"'));
    expect(shell.statusLine).toBe('Saving "Song": your last edit is made when it is done.');

    // A press on the arrangement does nothing yet, and says so.
    expect(shell.editor.down(5500, 36, none)).toBe(true);
    shell.editor.up(5500, 36, none);
    expect(notice.hidden).toBe(false);
    expect(notice.textContent).toBe('Saving "Song": your last edit is made when it is done.');

    // So does a key that edits a clip.
    notice.hidden = true;
    notice.textContent = '';
    shell.editor.select('b');
    expect(press('Delete')).toBe(true);
    expect(notice.hidden).toBe(false);
    expect(notice.textContent).toBe('Saving "Song": your last edit is made when it is done.');
    expect(shell.project.view.clips.has('b')).toBe(true);

    // The write finishes: the edit is made, and the status line goes back to what it was.
    writes[0]?.done();
    await vi.waitFor(() => expect(start('a')).toBe(1400));
    await vi.waitFor(() => expect(shell.editor.busy).toBe(false));
    expect(shell.project.busyWith).toBeUndefined();
    expect(shell.statusLine).not.toContain('your last edit');
    // Saved before the drag was made, so the project has a change that is not saved.
    expect(shell.project.unsaved).toBe(true);
  });

  it("leaves the project alone when a clip key, undo or redo is pressed in the page's own question", async () => {
    const asked: string[] = [];
    const answer = later<UnsavedAnswer>();
    const { shell, press, start } = await setup({
      unsavedChanges: (name, doing) => {
        asked.push(`${doing} ${name}`);
        return answer.promise;
      },
      cannotOpen: () => Promise.resolve(false),
      tell: () => Promise.resolve(),
    });
    shell.editor.select('a');
    shell.command('new');
    await vi.waitFor(() => expect(asked).toEqual(['new Untitled']));

    // The question is a modal <dialog>, and its Save button has the keyboard.
    const button = { closest: (selector: string) => (selector === 'dialog[open]' ? {} : null) };
    const clips = (): string[] => [...shell.project.view.clips.keys()].sort();
    const steps = shell.project.history.undo.length;
    press('s', button);
    press('Delete', button);
    press('Backspace', button);
    press('d', button, true);
    expect(press('z', button, true)).toBe(true);
    expect(press('y', button, true)).toBe(true);
    // An edit made now is made after anything those keys queued: once it is, they have had their effect.
    expect(await shell.project.edit({ type: 'tempo.set', tempo: 140 })).toBe(true);
    expect(clips()).toEqual(['a', 'b']);
    expect(start('a')).toBe(1000);
    expect(shell.project.history.undo).toHaveLength(steps + 1);

    // The same key on the page edits the clip, as before.
    press('Delete');
    await vi.waitFor(() => expect(clips()).toEqual(['b']));
    answer.answer('cancel');
  });
});
