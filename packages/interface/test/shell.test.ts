// SPDX-License-Identifier: GPL-3.0-or-later
//
// The shell keeps the engine on the open project (#29, #161): the projector is given
// the session that Open and New make, and projects every edit, undo and redo with the
// next batch, not only at the next check. Against a fake app, with no display: no
// timeline, and animation frames that never come, so batches go on the queue's fallback.

import { type Command, FakeHost, functions } from '@collabgod/bridge';
import { projectOf, saveProject } from '@collabgod/project';
import { opIdSource, Replica, Sequencer, Session } from '@collabgod/session';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MEMBER_COLOURS } from '../src/project';
import { keepsSpace, type ProjectBar, Shell } from '../src/shell';
import type { Surface } from '../src/surface';

const hex = (n: number, length = 64): string => n.toString(16).padStart(length, '0');

/** Someone else's project, saved by their own install, with one track. */
function othersFile(): string {
  const them = new Replica({ author: 'other', nextOpId: opIdSource('other:r:'), session: Session.empty('p-theirs') });
  const order = new Sequencer();
  const edit = (change: Parameters<Replica['submit']>[0]): void => {
    const result = them.submit(change);
    if (!result.applied) throw new Error(result.reason);
    for (const op of result.send) them.receive(order.next(op));
  };
  edit({
    type: 'member.add',
    member: { id: 'other', name: 'Alex', colour: MEMBER_COLOURS[0]!, verifier: { scheme: 'sha256', value: hex(7) } },
  });
  edit({ type: 'track.add', track: { id: 't1', name: 'Drums', position: 'i' } });
  return saveProject(projectOf(them));
}

/** The engine commands of every batch sent after `from`, as "type id". */
function commandsSince(host: FakeHost, from: number): string[] {
  return host.batches
    .slice(from)
    .flat()
    .map((c: Command) => `${c.type} ${'id' in c.args ? String(c.args.id) : ''}`.trim());
}

const transportCommands = new Set(['transportPlay', 'transportStop', 'transportSeek', 'transportLoop', 'metronome']);

/** The engine commands since `from`, without the transport's or probes. */
function engineCommandsSince(host: FakeHost, from: number): string[] {
  return commandsSince(host, from).filter((c) => !transportCommands.has(c) && !c.startsWith('probe'));
}

/** The transport's commands since `from`. */
function transportCommandsSince(host: FakeHost, from: number): string[] {
  return commandsSince(host, from).filter((c) => transportCommands.has(c));
}

describe('the shell', () => {
  beforeEach(() => {
    // The engine check and the diagnostics run on intervals; here they never fire, so a
    // change reaches the engine only if the shell sends it.
    vi.useFakeTimers({ toFake: ['setInterval'] });
    vi.stubGlobal('requestAnimationFrame', () => 0);
    vi.stubGlobal('cancelAnimationFrame', () => undefined);
    vi.stubGlobal('window', { addEventListener: () => undefined });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('plays the open project: after Open and New, and each edit, undo and redo with the next batch', async () => {
    const file = othersFile();
    const host = new FakeHost({
      handlers: {
        readProjectFile: () => ({ text: file, backupPath: '' }),
        // An engine that holds nothing yet, so the start sends nothing.
        engineReadback: () => ({ ...functions.engineReadback.example.result, tracks: [] }),
      },
    });
    const surface = { gl: null, canvas: {}, setPainter: () => undefined } as unknown as Surface;
    const panel = { hidden: true, textContent: '' } as unknown as HTMLElement;
    const shell = new Shell(host, surface, panel, undefined, {
      prompts: {
        unsavedChanges: () => Promise.resolve('discard'),
        cannotOpen: () => Promise.resolve(false),
        tell: () => Promise.resolve(),
      },
    });

    await shell.start();
    expect(shell.projector.session).toBe(shell.project.view);

    let from = host.batches.length;
    expect(await shell.project.openPath('/songs/theirs.collabgod')).toBe(true);
    expect(shell.projector.session).toBe(shell.project.view);
    await vi.waitFor(() => expect(engineCommandsSince(host, from)).toEqual(['trackAdd t1']));
    // Another project: the transport stops at the start with no loop (#30), and the
    // metronome is sent as the person left it.
    expect(transportCommandsSince(host, from)).toEqual([
      'transportStop',
      'transportSeek',
      'transportLoop',
      'metronome',
    ]);

    from = host.batches.length;
    expect(await shell.project.edit({ type: 'track.add', track: { id: 't2', name: 'Bass', position: 'r' } })).toBe(
      true,
    );
    await vi.waitFor(() => expect(engineCommandsSince(host, from)).toEqual(['trackAdd t2']));
    // An edit leaves the transport alone.
    expect(transportCommandsSince(host, from)).toEqual([]);

    from = host.batches.length;
    expect(await shell.project.undo()).toBe(true);
    await vi.waitFor(() => expect(engineCommandsSince(host, from)).toEqual(['trackRemove t2']));

    from = host.batches.length;
    expect(await shell.project.redo()).toBe(true);
    await vi.waitFor(() => expect(engineCommandsSince(host, from)).toEqual(['trackAdd t2']));

    from = host.batches.length;
    expect(await shell.project.newProject()).toBe(true);
    expect(shell.projector.session).toBe(shell.project.view);
    await vi.waitFor(() =>
      expect(engineCommandsSince(host, from).sort()).toEqual(['trackRemove t1', 'trackRemove t2']),
    );
    expect(transportCommandsSince(host, from)).toEqual([
      'transportStop',
      'transportSeek',
      'transportLoop',
      'metronome',
    ]);
  });
  it('shows the open project in the bar: its name, whether it is saved, and what undo and redo can do', async () => {
    const file = othersFile();
    const host = new FakeHost({
      handlers: {
        readProjectFile: () => ({ text: file, backupPath: '' }),
        engineReadback: () => ({ ...functions.engineReadback.example.result, tracks: [] }),
      },
    });
    const surface = { gl: null, canvas: {}, setPainter: () => undefined } as unknown as Surface;
    const panel = { hidden: true, textContent: '' } as unknown as HTMLElement;
    const name = { textContent: '' };
    const unsaved = { hidden: false };
    const undo = { disabled: false };
    const redo = { disabled: false };
    const changed = vi.fn();
    const projectBar = { name, unsaved, undo, redo, changed } as unknown as ProjectBar;
    const shell = new Shell(host, surface, panel, undefined, { projectBar });
    // Nothing to undo before anything is open.
    expect([undo.disabled, redo.disabled]).toEqual([true, true]);

    await shell.start();
    expect(name.textContent).toBe('Untitled');
    expect(unsaved.hidden).toBe(true);
    expect([undo.disabled, redo.disabled]).toEqual([true, true]);

    expect(await shell.project.edit({ type: 'track.add', track: { id: 't2', name: 'Bass', position: 'r' } })).toBe(
      true,
    );
    expect(unsaved.hidden).toBe(false);
    expect([undo.disabled, redo.disabled]).toEqual([false, true]);

    expect(await shell.project.undo()).toBe(true);
    expect([undo.disabled, redo.disabled]).toEqual([true, false]);
    expect(await shell.project.redo()).toBe(true);
    expect([undo.disabled, redo.disabled]).toEqual([false, true]);

    // Another project: its name, saved, and its own history (another install's, so not this person's).
    expect(await shell.project.openPath('/songs/theirs.collabgod')).toBe(true);
    expect(name.textContent).toBe('theirs');
    expect(unsaved.hidden).toBe(true);
    expect([undo.disabled, redo.disabled]).toEqual([true, true]);
    // The bar fits itself again when the name or the unsaved mark changed.
    expect(changed).toHaveBeenCalled();
  });

  it('takes the playhead back to the start on Home, and changes nothing in the session', async () => {
    const host = new FakeHost({
      handlers: { engineReadback: () => ({ ...functions.engineReadback.example.result, tracks: [] }) },
    });
    const surface = { gl: null, canvas: {}, setPainter: () => undefined } as unknown as Surface;
    const panel = { hidden: true, textContent: '' } as unknown as HTMLElement;
    const shell = new Shell(host, surface, panel);
    await shell.start();
    const view = shell.project.view;
    shell.transport.seek(3840 * 12);
    expect(shell.transport.playhead).toBe(3840 * 12);
    shell.home();
    expect(shell.transport.playhead).toBe(0);
    expect(shell.project.view).toBe(view);
  });

  it('makes one undo step of a drag that switched between copy and move, whichever it ended as', async () => {
    const file = othersFile();
    const host = new FakeHost({
      handlers: {
        readProjectFile: () => ({ text: file, backupPath: '' }),
        engineReadback: () => ({ ...functions.engineReadback.example.result, tracks: [] }),
      },
    });
    const surface = { gl: null, canvas: {}, setPainter: () => undefined } as unknown as Surface;
    const panel = { hidden: true, textContent: '' } as unknown as HTMLElement;
    const shell = new Shell(host, surface, panel, undefined, {
      prompts: {
        unsavedChanges: () => Promise.resolve('discard'),
        cannotOpen: () => Promise.resolve(false),
        tell: () => Promise.resolve(),
      },
    });
    await shell.start();
    expect(await shell.project.openPath('/songs/theirs.collabgod')).toBe(true);
    const clip = {
      id: 'c1',
      trackId: 't1',
      start: 0,
      length: 960,
      offset: 0,
      gain: 0,
      fadeIn: 0,
      fadeOut: 0,
      fadeInCurve: 0,
      fadeOutCurve: 0,
      sample: { fileHash: hex(1), name: 'kick.wav' },
    };
    expect(await shell.project.edit({ type: 'clip.add', clip })).toBe(true);
    const undoSteps = shell.project.history.undo.length;
    const view = () => shell.project.view;
    const made = () => vi.waitFor(() => expect(shell.editor.busy).toBe(false));
    const alt = { shift: false, alt: true };
    const none = { shift: false, alt: false };
    // With no timeline the editor's camera is a tick to a pixel and 72 pixels a track.

    // Begun as a move; move, copy, move, copy: let go as a copy.
    shell.editor.down(100, 36, none);
    shell.editor.move(2100, 36, none);
    shell.editor.move(3100, 36, alt);
    shell.editor.move(3600, 36, none);
    shell.editor.move(4100, 36, alt);
    shell.editor.up(4100, 36, alt);
    await made();
    expect(view().clips.size).toBe(2);
    expect(view().clips.get('c1')?.start).toBe(0);
    expect(shell.project.history.undo).toHaveLength(undoSteps + 1);
    expect(await shell.project.undo()).toBe(true);
    expect([...view().clips.keys()]).toEqual(['c1']);
    expect(view().clips.get('c1')?.start).toBe(0);

    // Begun as a copy; copy, move, copy, then Alt let go with the pointer still: a move.
    shell.editor.down(100, 36, alt);
    shell.editor.move(2100, 36, alt);
    shell.editor.move(2600, 36, none);
    shell.editor.move(3100, 36, alt);
    expect(shell.editor.modifiersChanged(none)).toBe(true);
    shell.editor.up(3100, 36, none);
    await made();
    expect([...view().clips.keys()]).toEqual(['c1']);
    expect(view().clips.get('c1')?.start).toBe(3000);
    expect(shell.project.history.undo).toHaveLength(undoSteps + 1);
    expect(await shell.project.undo()).toBe(true);
    expect(view().clips.get('c1')?.start).toBe(0);
    expect(shell.project.history.undo).toHaveLength(undoSteps);
  });

  it('keeps playing where it is through a drag on a clip, the edit it makes and a save as a new project (#187)', async () => {
    const file = othersFile();
    const host = new FakeHost({
      handlers: {
        readProjectFile: () => ({ text: file, backupPath: '' }),
        engineReadback: () => ({ ...functions.engineReadback.example.result, tracks: [] }),
      },
    });
    const surface = { gl: null, canvas: {}, setPainter: () => undefined } as unknown as Surface;
    const panel = { hidden: true, textContent: '' } as unknown as HTMLElement;
    const shell = new Shell(host, surface, panel, undefined, {
      prompts: {
        unsavedChanges: () => Promise.resolve('discard'),
        cannotOpen: () => Promise.resolve(false),
        tell: () => Promise.resolve(),
      },
    });
    await shell.start();
    expect(await shell.project.openPath('/songs/theirs.collabgod')).toBe(true);
    // Opening it stops the transport at the start; that batch goes before the drag's.
    await vi.waitFor(() => expect(engineCommandsSince(host, 0)).toContain('trackAdd t1'));
    const clip = {
      id: 'c1',
      trackId: 't1',
      start: 0,
      length: 960,
      offset: 0,
      gain: 0,
      fadeIn: 0,
      fadeOut: 0,
      fadeInCurve: 0,
      fadeOutCurve: 0,
      sample: { fileHash: hex(1), name: 'kick.wav' },
    };
    expect(await shell.project.edit({ type: 'clip.add', clip })).toBe(true);
    const none = { shift: false, alt: false };
    // With no timeline the editor's camera is a tick to a pixel and 72 pixels a track.

    const from = host.batches.length;
    // A drag shows, and plays, a preview of the session: another view of the same project,
    // not another project, so the playhead neither stops nor goes back to the start.
    shell.editor.down(100, 36, none);
    shell.editor.move(2100, 36, none);
    expect(shell.editor.preview).toBeDefined();
    shell.editor.move(3100, 36, none);
    shell.editor.up(3100, 36, none);
    await vi.waitFor(() => expect(shell.editor.busy).toBe(false));
    expect(shell.project.view.clips.get('c1')?.start).toBe(3000);
    // Saved as a new project: a new id, but the same music, playing on.
    const id = shell.project.view.projectId;
    expect(await shell.project.saveAsNewProject()).toBe(true);
    expect(shell.project.view.projectId).not.toBe(id);

    // The clip's sample is on no machine, so the engine hears of it no further. An edit after
    // it shows that every batch before it has gone.
    expect(await shell.project.edit({ type: 'track.add', track: { id: 't2', name: 'Bass', position: 'r' } })).toBe(
      true,
    );
    await vi.waitFor(() => expect(engineCommandsSince(host, from)).toContain('trackAdd t2'));
    expect(transportCommandsSince(host, from)).toEqual([]);
  });

  it('ignores the clip keys, undo and redo while a drag is under way or being made', async () => {
    const listeners = new Map<string, (e: unknown) => void>();
    vi.stubGlobal('window', { addEventListener: (type: string, f: (e: unknown) => void) => listeners.set(type, f) });
    const file = othersFile();
    const host = new FakeHost({
      handlers: {
        readProjectFile: () => ({ text: file, backupPath: '' }),
        engineReadback: () => ({ ...functions.engineReadback.example.result, tracks: [] }),
      },
    });
    const surface = { gl: null, canvas: {}, setPainter: () => undefined } as unknown as Surface;
    const panel = { hidden: true, textContent: '' } as unknown as HTMLElement;
    const shell = new Shell(host, surface, panel, undefined, {
      prompts: {
        unsavedChanges: () => Promise.resolve('discard'),
        cannotOpen: () => Promise.resolve(false),
        tell: () => Promise.resolve(),
      },
    });
    await shell.start();
    expect(await shell.project.openPath('/songs/theirs.collabgod')).toBe(true);
    const clip = {
      id: 'c1',
      trackId: 't1',
      start: 0,
      length: 960,
      offset: 0,
      gain: 0,
      fadeIn: 0,
      fadeOut: 0,
      fadeInCurve: 0,
      fadeOutCurve: 0,
      sample: { fileHash: hex(1), name: 'kick.wav' },
    };
    expect(await shell.project.edit({ type: 'clip.add', clip })).toBe(true);
    expect(await shell.project.edit({ type: 'track.rename', trackId: 't1', name: 'Kit' })).toBe(true);
    shell.editor.select('c1');

    const keydown = listeners.get('keydown');
    if (keydown === undefined) throw new Error('the shell listens for no keys');
    const press = (key: string, mods: { ctrl?: boolean; shift?: boolean } = {}): boolean => {
      let prevented = false;
      keydown({
        key,
        ctrlKey: mods.ctrl === true,
        metaKey: false,
        altKey: false,
        shiftKey: mods.shift === true,
        target: null,
        preventDefault: () => (prevented = true),
      });
      return prevented;
    };
    const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

    const busy = vi.spyOn(shell.editor, 'busy', 'get').mockReturnValue(true);
    // Each key is taken, so the web view does nothing with it either, and does nothing.
    for (const [key, mods] of [
      ['Delete', {}],
      ['s', {}],
      ['d', { ctrl: true }],
      ['t', { ctrl: true }],
      ['z', { ctrl: true }],
      ['y', { ctrl: true }],
    ] as const)
      expect(press(key, mods)).toBe(true);
    await settled();
    expect(shell.project.view.clips.has('c1')).toBe(true);
    expect(shell.project.view.clips.size).toBe(1);
    expect(shell.project.view.trackOrder).toEqual(['t1']);
    expect(shell.project.view.tracks.get('t1')?.name).toBe('Kit');

    // Once it has ended, they work again.
    busy.mockReturnValue(false);
    expect(press('z', { ctrl: true })).toBe(true);
    await vi.waitFor(() => expect(shell.project.view.tracks.get('t1')?.name).toBe('Drums'));
    expect(press('Delete')).toBe(true);
    await vi.waitFor(() => expect(shell.project.view.clips.has('c1')).toBe(false));

    // Alt (Option) going down or up reaches a drag with the pointer still, and is taken from the
    // web view; with no drag, it is left alone.
    const keyup = listeners.get('keyup');
    if (keyup === undefined) throw new Error('the shell listens for no key going up');
    const changed = vi.spyOn(shell.editor, 'modifiersChanged');
    const alt = (listener: (e: unknown) => void, down: boolean): boolean => {
      let prevented = false;
      listener({
        key: 'Alt',
        ctrlKey: false,
        metaKey: false,
        altKey: down,
        shiftKey: false,
        target: null,
        preventDefault: () => (prevented = true),
      });
      return prevented;
    };
    expect(alt(keyup, false)).toBe(false);
    changed.mockReturnValue(true);
    expect(alt(keydown, true)).toBe(true);
    expect(alt(keyup, false)).toBe(true);
    expect(changed.mock.calls).toEqual([
      [{ shift: false, alt: false }],
      [{ shift: false, alt: true }],
      [{ shift: false, alt: false }],
    ]);
  });
});

describe('Space', () => {
  const el = (tagName: string, type?: string, isContentEditable = false) => ({
    tagName,
    isContentEditable,
    ...(type === undefined ? {} : { type }),
  });

  it('plays and stops on buttons, lists and numbers, and types a space in text fields (#187)', () => {
    for (const target of [el('BUTTON'), el('SELECT'), el('INPUT', 'number'), el('INPUT', 'checkbox'), el('DIV')])
      expect(keepsSpace(target)).toBe(false);
    for (const target of [el('INPUT', 'text'), el('INPUT', 'search'), el('TEXTAREA'), el('DIV', undefined, true)])
      expect(keepsSpace(target)).toBe(true);
  });

  it('presses the focused button in an open dialog, and plays and stops outside one (#187)', () => {
    const button = (insideOpenDialog: boolean) => ({
      ...el('BUTTON'),
      closest: (selector: string) => (selector === 'dialog[open]' && insideOpenDialog ? {} : null),
    });
    expect(keepsSpace(button(true))).toBe(true);
    expect(keepsSpace(button(false))).toBe(false);
  });
});
