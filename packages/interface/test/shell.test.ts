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
import { Shell, typesSpace } from '../src/shell';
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

/** The engine commands since `from`, without the transport's. */
function engineCommandsSince(host: FakeHost, from: number): string[] {
  return commandsSince(host, from).filter((c) => !transportCommands.has(c));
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
    // Another project: the transport stops at the start with no loop (#30).
    expect(transportCommandsSince(host, from)).toEqual(['transportStop', 'transportSeek', 'transportLoop']);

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
    expect(transportCommandsSince(host, from)).toEqual(['transportStop', 'transportSeek', 'transportLoop']);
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
      expect(typesSpace(target)).toBe(false);
    for (const target of [el('INPUT', 'text'), el('INPUT', 'search'), el('TEXTAREA'), el('DIV', undefined, true)])
      expect(typesSpace(target)).toBe(true);
  });
});
