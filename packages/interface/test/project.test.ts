// SPDX-License-Identifier: GPL-3.0-or-later
//
// The open project (#161), against an app made of memory: files, the membership table
// and the sample location table are maps, and the person's answers are scripted.

import { loadProject, projectOf, SampleLocations, saveProject } from '@collabgod/project';
import { canonical, opIdSource, Replica, Sequencer, Session, type SessionView } from '@collabgod/session';
import { describe, expect, it } from 'vitest';
import {
  type AnalysedSample,
  describeLoadError,
  type FileStatus,
  freeColour,
  MEMBER_COLOURS,
  type NewMemberInfo,
  type ProjectApp,
  ProjectController,
  projectName,
  type ProjectPrompts,
  sampleName,
  stoppedNotice,
  type UnsavedAnswer,
} from '../src/project';

const hex = (n: number, length = 64): string => n.toString(16).padStart(length, '0');

class MemoryApp implements ProjectApp {
  readonly files = new Map<string, string>();
  /** projectId → member ids this install is. */
  readonly table = new Map<string, string[]>();
  readonly writes: { path: string; keepOriginalOfVersion: number; restoresBackup: boolean }[] = [];
  readonly calls: string[] = [];
  locations: string | null = null;
  stats = new Map<string, FileStatus>();
  states: { title: string; unsaved: boolean }[] = [];
  /** The next file each dialog picks, or null to cancel. */
  pick: (string | null)[] = [];
  failWrites = false;
  private ids = 0;

  chooseFile(): Promise<string | null> {
    this.calls.push('chooseFile');
    return Promise.resolve(this.pick.length > 0 ? (this.pick.shift() ?? null) : null);
  }
  read(path: string): Promise<{ text: string; backupPath: string }> {
    this.calls.push(`read ${path}`);
    const text = this.files.get(path);
    if (text === undefined) return Promise.reject(new Error(`There is no file at ${path}`));
    const backupPath = `${path}.backup`;
    return Promise.resolve({ text, backupPath: this.files.has(backupPath) ? backupPath : '' });
  }
  write(path: string, text: string, keepOriginalOfVersion: number, restoresBackup: boolean) {
    this.calls.push(`write ${path}`);
    if (this.failWrites) return Promise.reject(new Error(`${path} is read-only`));
    this.writes.push({ path, keepOriginalOfVersion, restoresBackup });
    const old = this.files.get(path);
    const backedUp = old !== undefined && !restoresBackup;
    if (backedUp) this.files.set(`${path}.backup`, old);
    this.files.set(path, text);
    return Promise.resolve({ backupPath: backedUp ? `${path}.backup` : '', originalPath: '' });
  }
  readSampleLocations(): Promise<string | null> {
    return Promise.resolve(this.locations);
  }
  writeSampleLocations(text: string): Promise<void> {
    this.calls.push('writeSampleLocations');
    this.locations = text;
    return Promise.resolve();
  }
  statFiles(paths: readonly string[]): Promise<readonly FileStatus[]> {
    return Promise.resolve(paths.map((p) => this.stats.get(p) ?? { exists: false, size: 0, modifiedMs: 0 }));
  }
  newProjectId(): Promise<string> {
    this.ids += 1;
    return Promise.resolve(`p-${hex(this.ids, 32)}`);
  }
  findMembership(projectId: string, memberIds: readonly string[]): Promise<string | null> {
    const mine = this.table.get(projectId) ?? [];
    return Promise.resolve([...mine].reverse().find((id) => memberIds.includes(id)) ?? null);
  }
  newMember(projectId: string): Promise<NewMemberInfo> {
    this.calls.push(`newMember ${projectId}`);
    this.ids += 1;
    const memberId = `m-${hex(this.ids, 32)}`;
    this.table.set(projectId, [...(this.table.get(projectId) ?? []), memberId]);
    return Promise.resolve({ memberId, verifier: hex(this.ids), name: 'Sam' });
  }
  shareMembership(from: string, to: string): Promise<void> {
    this.calls.push(`shareMembership ${from} ${to}`);
    this.table.set(to, [...(this.table.get(to) ?? []), ...(this.table.get(from) ?? [])]);
    return Promise.resolve();
  }
  setState(title: string, unsaved: boolean): Promise<void> {
    this.states.push({ title, unsaved });
    return Promise.resolve();
  }
  /** Audio files the app can read, by path. */
  readonly audio = new Map<string, AnalysedSample>();
  /** The files the import dialog picks next. */
  audioPicks: string[] = [];
  analyseSample(path: string): Promise<AnalysedSample> {
    this.calls.push(`analyseSample ${path}`);
    const found = this.audio.get(path);
    return found === undefined
      ? Promise.reject(new Error(`"${path}" is not audio that CollabGod can play`))
      : Promise.resolve(found);
  }
  sampleLength(path: string): Promise<{ sampleRate: number; frames: number }> {
    this.calls.push(`sampleLength ${path}`);
    const found = this.audio.get(path);
    return found === undefined
      ? Promise.reject(new Error(`"${path}" is not audio that CollabGod can play`))
      : Promise.resolve({ sampleRate: found.sampleRate, frames: found.frames });
  }
  chooseAudioFiles(): Promise<readonly string[]> {
    this.calls.push('chooseAudioFiles');
    return Promise.resolve(this.audioPicks);
  }
}

class Person implements ProjectPrompts {
  unsaved: UnsavedAnswer[] = [];
  openBackup = false;
  readonly asked: string[] = [];
  readonly told: string[] = [];
  readonly cannot: { message: string; offerBackup: boolean }[] = [];

  unsavedChanges(name: string, doing: 'new' | 'open' | 'close'): Promise<UnsavedAnswer> {
    this.asked.push(`${doing} ${name}`);
    return Promise.resolve(this.unsaved.shift() ?? 'cancel');
  }
  cannotOpen(message: string, offerBackup: boolean): Promise<boolean> {
    this.cannot.push({ message, offerBackup });
    return Promise.resolve(offerBackup && this.openBackup);
  }
  tell(message: string): Promise<void> {
    this.told.push(message);
    return Promise.resolve();
  }
}

function setup() {
  const app = new MemoryApp();
  const person = new Person();
  const log: string[] = [];
  const project = new ProjectController(app, person, { report: (_, text) => log.push(text) });
  return { app, person, project, log };
}

/** Someone else's project, saved by their own install: member `other`, a track and a clip. */
function othersFile(projectId = 'p-theirs'): string {
  const me = new Replica({ author: 'other', nextOpId: opIdSource('other:r:'), session: Session.empty(projectId) });
  const order = new Sequencer();
  const edit = (change: Parameters<Replica['submit']>[0]): void => {
    const result = me.submit(change);
    if (!result.applied) throw new Error(result.reason);
    for (const op of result.send) me.receive(order.next(op));
  };
  edit({
    type: 'member.add',
    member: { id: 'other', name: 'Alex', colour: MEMBER_COLOURS[0]!, verifier: { scheme: 'sha256', value: hex(7) } },
  });
  edit({ type: 'track.add', track: { id: 't1', name: 'Drums', position: 'i' } });
  edit({
    type: 'clip.add',
    clip: {
      id: 'c1',
      sample: { fileHash: hex(1), name: 'kick.wav' },
      trackId: 't1',
      start: 0,
      length: 960,
      offset: 0,
      gain: 0,
      fadeIn: 0,
      fadeOut: 0,
      fadeInCurve: 0,
      fadeOutCurve: 0,
    },
  });
  edit({ type: 'tempo.set', tempo: 100 });
  return saveProject(projectOf(me));
}

const memberOf = (view: SessionView, id: string) => view.members.get(id);

describe('a new project', () => {
  it('starts empty, with a new random id, unsaved changes none, and no member until it is used', async () => {
    const { app, project } = setup();
    await project.start();
    expect(project.view.projectId).toMatch(/^p-/);
    expect(project.view.members.size).toBe(0);
    expect(project.unsaved).toBe(false);
    expect(app.calls.filter((c) => c.startsWith('newMember'))).toEqual([]);
    expect(app.states.at(-1)).toEqual({ title: 'Untitled - CollabGod', unsaved: false });
  });

  it('adds this install as its member, with a verifier and a free colour, at the first edit', async () => {
    const { app, project } = setup();
    await project.start();
    const id = project.view.projectId;
    expect(await project.edit({ type: 'tempo.set', tempo: 140 })).toBe(true);

    const member = project.state.member!;
    expect(app.table.get(id)).toEqual([member]);
    const added = memberOf(project.view, member)!;
    expect(added.verifier).toEqual({ scheme: 'sha256', value: expect.stringMatching(/^[0-9a-f]{64}$/) as string });
    expect(added.name).toBe('Sam');
    expect(added.colour).toBe(MEMBER_COLOURS[0]);
    expect(added.createdBy).toBe(member);
    expect(project.view.timeline.by.tempo).toBe(member);
    expect(project.unsaved).toBe(true);
    expect(app.states.at(-1)).toEqual({ title: '• Untitled - CollabGod', unsaved: true });
  });

  it('never undoes the member it added', async () => {
    const { project } = setup();
    await project.start();
    await project.edit({ type: 'tempo.set', tempo: 140 });
    const member = project.state.member!;
    expect(await project.undo()).toBe(true);
    expect(project.view.timeline.tempo).toBe(120);
    expect(await project.undo()).toBe(false);
    expect(memberOf(project.view, member)).toBeDefined();
    expect(await project.redo()).toBe(true);
    expect(project.view.timeline.tempo).toBe(140);
  });

  it('saved untouched, still has this install as its member', async () => {
    const { app, project } = setup();
    await project.start();
    app.pick = ['/songs/Empty.collabgod'];
    expect(await project.save()).toBe(true);
    const loaded = loadProject(app.files.get('/songs/Empty.collabgod')!);
    expect(loaded.ok && loaded.project.session.members.map((m) => m.id)).toEqual([project.state.member]);
  });

  it('gets a new member id in every project', async () => {
    const { person, project } = setup();
    await project.start();
    await project.edit({ type: 'tempo.set', tempo: 140 });
    const first = project.state.member;
    person.unsaved = ['discard'];
    expect(await project.newProject()).toBe(true);
    await project.edit({ type: 'tempo.set', tempo: 141 });
    expect(project.state.member).not.toBe(first);
  });
});

describe('save, close, open', () => {
  it('saves the same session and undo history that open gives back', async () => {
    const { app, project } = setup();
    await project.start();
    await project.edit({ type: 'tempo.set', tempo: 140 });
    await project.edit({ type: 'track.add', track: { id: 't1', name: 'Drums', position: 'i' } });
    await project.edit({ type: 'tempo.set', tempo: 150 });
    await project.undo();

    app.pick = ['/songs/Song.collabgod'];
    expect(await project.save()).toBe(true);
    expect(project.unsaved).toBe(false);
    expect(project.state).toMatchObject({ path: '/songs/Song.collabgod', name: 'Song' });
    expect(app.states.at(-1)).toEqual({ title: 'Song - CollabGod', unsaved: false });
    const before = canonical(project.view);
    const history = project.history;

    // A new start of the app: the same install, a new controller.
    const again = new ProjectController(app, new Person());
    await again.start();
    expect(await again.openPath('/songs/Song.collabgod')).toBe(true);
    expect(canonical(again.view)).toBe(before);
    expect(again.history).toEqual(history);
    expect(again.state.member).toBe(project.state.member);
    expect(again.unsaved).toBe(false);

    // Undo goes on where it left off, and redo too.
    expect(await again.redo()).toBe(true);
    expect(again.view.timeline.tempo).toBe(150);
    await again.undo();
    await again.undo();
    expect(again.view.tracks.size).toBe(0);
  });

  it('saves again to the same file without asking where', async () => {
    const { app, project } = setup();
    await project.start();
    app.pick = ['/songs/Song.collabgod'];
    await project.save();
    await project.edit({ type: 'tempo.set', tempo: 99 });
    expect(await project.save()).toBe(true);
    expect(app.calls.filter((c) => c === 'chooseFile')).toHaveLength(1);
    expect(app.files.get('/songs/Song.collabgod.backup')).toBeDefined();
  });

  it('stays unsaved, and says why, when a save fails', async () => {
    const { app, person, project } = setup();
    await project.start();
    await project.edit({ type: 'tempo.set', tempo: 99 });
    app.pick = ['/songs/Locked.collabgod'];
    app.failWrites = true;
    expect(await project.save()).toBe(false);
    expect(project.unsaved).toBe(true);
    expect(person.told[0]).toContain('"Locked" could not be saved');
    expect(person.told[0]).toContain('read-only');
  });

  it('does nothing when the dialog is cancelled', async () => {
    const { app, project } = setup();
    await project.start();
    await project.edit({ type: 'tempo.set', tempo: 99 });
    app.pick = [null];
    expect(await project.save()).toBe(false);
    expect(app.writes).toEqual([]);
    expect(project.unsaved).toBe(true);
  });
});

describe('save as', () => {
  it('Save As writes another copy of the same project, with the same id', async () => {
    const { app, project } = setup();
    await project.start();
    await project.edit({ type: 'tempo.set', tempo: 99 });
    app.pick = ['/a/One.collabgod', '/b/Two.collabgod'];
    await project.save();
    const id = project.view.projectId;
    expect(await project.saveAs()).toBe(true);
    const one = loadProject(app.files.get('/a/One.collabgod')!);
    const two = loadProject(app.files.get('/b/Two.collabgod')!);
    expect(one.ok && two.ok && two.project.session.projectId).toBe(id);
    expect(one.ok && one.project.session.projectId).toBe(id);
    expect(project.state.path).toBe('/b/Two.collabgod');
  });

  it('Save as a new project gives the copy a new id, keeps its members, and keeps this install their member', async () => {
    const { app, project } = setup();
    await project.start();
    await project.edit({ type: 'tempo.set', tempo: 99 });
    app.pick = ['/a/One.collabgod', '/a/One copy.collabgod'];
    await project.save();
    const id = project.view.projectId;
    const member = project.state.member!;

    expect(await project.saveAsNewProject()).toBe(true);
    const copy = loadProject(app.files.get('/a/One copy.collabgod')!);
    expect(copy.ok).toBe(true);
    if (!copy.ok) return;
    expect(copy.project.session.projectId).not.toBe(id);
    expect(copy.project.session.members.map((m) => m.id)).toEqual([member]);
    const shared = app.calls.findIndex((c) => c.startsWith('shareMembership'));
    expect(shared).toBeGreaterThanOrEqual(0);
    expect(shared).toBeLessThan(app.calls.indexOf('write /a/One copy.collabgod'));
    expect(project.view.projectId).toBe(copy.project.session.projectId);
    expect(project.state.member).toBe(member);
    expect(app.table.get(copy.project.session.projectId)).toContain(member);
    // The original is untouched.
    expect(loadProject(app.files.get('/a/One.collabgod')!).ok && id).toBe(id);
  });
});

describe("someone else's project", () => {
  it('opens like any other, and looking at it changes nothing', async () => {
    const { app, project } = setup();
    app.files.set('/in/Theirs.collabgod', othersFile());
    await project.start();
    expect(await project.openPath('/in/Theirs.collabgod')).toBe(true);
    expect(project.state.member).toBeNull();
    expect(project.unsaved).toBe(false);
    expect(app.states.at(-1)).toEqual({ title: 'Theirs - CollabGod', unsaved: false });
    expect(await project.undo()).toBe(false);
    expect(app.calls.filter((c) => c.startsWith('newMember'))).toEqual([]);
    expect(await project.confirmClose()).toBe(true);
  });

  it('is joined on the first edit, as a new member, touching nobody else', async () => {
    const { app, project } = setup();
    app.files.set('/in/Theirs.collabgod', othersFile());
    await project.openPath('/in/Theirs.collabgod');
    const theirs = memberOf(project.view, 'other');
    const clip = project.view.clips.get('c1');

    expect(await project.edit({ type: 'tempo.set', tempo: 101 })).toBe(true);
    const me = project.state.member!;
    expect(me).toMatch(/^m-/);
    expect(app.table.get('p-theirs')).toEqual([me]);
    expect(memberOf(project.view, 'other')).toEqual(theirs);
    expect(project.view.clips.get('c1')).toEqual(clip);
    expect(memberOf(project.view, me)!.colour).not.toBe(theirs!.colour);
    expect(project.view.timeline.by.tempo).toBe(me);

    // Undo takes back the edit, never the membership.
    await project.undo();
    expect(project.view.timeline.tempo).toBe(100);
    expect(project.view.timeline.by.tempo).toBe('other');
    expect(await project.undo()).toBe(false);
    expect(memberOf(project.view, me)).toBeDefined();
  });

  it('opened again after saving, finds this install as the member it became', async () => {
    const { app, project } = setup();
    app.files.set('/in/Theirs.collabgod', othersFile());
    await project.openPath('/in/Theirs.collabgod');
    await project.edit({ type: 'tempo.set', tempo: 101 });
    const me = project.state.member;
    await project.save();
    await project.openPath('/in/Theirs.collabgod');
    expect(project.state.member).toBe(me);
  });

  it('is where an install that lost its data folder finds its own projects', async () => {
    const { app, project } = setup();
    await project.start();
    await project.edit({ type: 'tempo.set', tempo: 99 });
    app.pick = ['/songs/Mine.collabgod'];
    await project.save();
    const before = project.state.member!;

    app.table.clear(); // the table is gone, or could not be read
    await project.openPath('/songs/Mine.collabgod');
    expect(project.state.member).toBeNull();
    expect(project.unsaved).toBe(false);
    await project.edit({ type: 'tempo.set', tempo: 98 });
    const after = project.state.member!;
    expect(after).not.toBe(before);
    expect([...project.view.members.keys()].sort()).toEqual([before, after].sort());
  });
});

describe('opening a file that cannot be read', () => {
  it('says why, in words, for each reason', () => {
    expect(describeLoadError('Song', { kind: 'not-a-project', detail: 'x' })).toBe(
      '"Song" is not a CollabGod project, or it is too damaged to read.',
    );
    expect(describeLoadError('Song', { kind: 'newer-version', detail: 'x', version: 7 })).toContain(
      'newer version of CollabGod (project format 7). Update CollabGod',
    );
    expect(describeLoadError('Song', { kind: 'unsupported-version', detail: 'x', version: 0 })).toContain(
      'can no longer open',
    );
    expect(describeLoadError('Song', { kind: 'damaged', detail: 'x' })).toContain('"Song" is damaged');
  });

  it('tells the person, and leaves the open project as it was', async () => {
    const { app, person, project } = setup();
    await project.start();
    const id = project.view.projectId;
    app.files.set('/x/Notes.collabgod', 'not json');
    app.files.set('/x/Future.collabgod', '{"format":"collabgod.project","version":99}');
    expect(await project.openPath('/x/Notes.collabgod')).toBe(false);
    expect(await project.openPath('/x/Future.collabgod')).toBe(false);
    expect(await project.openPath('/x/Gone.collabgod')).toBe(false);
    expect(person.cannot.map((c) => c.message)).toEqual([
      '"Notes" is not a CollabGod project, or it is too damaged to read.',
      expect.stringContaining('newer version of CollabGod') as string,
      '"Gone" could not be opened. There is no file at /x/Gone.collabgod',
    ]);
    expect(person.cannot.every((c) => !c.offerBackup)).toBe(true);
    expect(project.view.projectId).toBe(id);
  });

  it('offers the backup beside a damaged project, and opens it only if the person says so', async () => {
    const { app, person, project } = setup();
    app.files.set('/x/Song.collabgod', othersFile('p-song'));
    app.files.set('/x/Song.collabgod.backup', othersFile('p-song'));
    app.files.set('/x/Song.collabgod', '{"format":"collabgod.project","version":1,"projectId":3}');
    await project.start();
    const id = project.view.projectId;

    expect(await project.openPath('/x/Song.collabgod')).toBe(false);
    expect(person.cannot.at(-1)).toEqual({
      message: expect.stringContaining('A backup of its last save is beside it.') as string,
      offerBackup: true,
    });
    expect(project.view.projectId).toBe(id);

    person.openBackup = true;
    expect(await project.openPath('/x/Song.collabgod')).toBe(true);
    expect(project.view.projectId).toBe('p-song');
    expect(project.state.path).toBe('/x/Song.collabgod');
    expect(project.unsaved).toBe(true);

    // Saving over the damaged file leaves the good backup alone: a failed save keeps one good copy.
    const backup = app.files.get('/x/Song.collabgod.backup');
    await project.save();
    expect(app.writes.at(-1)).toEqual({ path: '/x/Song.collabgod', keepOriginalOfVersion: 0, restoresBackup: true });
    expect(app.files.get('/x/Song.collabgod.backup')).toBe(backup);
    expect(project.unsaved).toBe(false);

    // Once saved, the file is good again, and the next save backs it up as usual.
    await project.save();
    expect(app.writes.at(-1)?.restoresBackup).toBe(false);
  });

  it('offers the backup for a file that is not a project at all, but not for one from a newer app', async () => {
    const { app, person, project } = setup();
    app.files.set('/x/A.collabgod', 'garbage');
    app.files.set('/x/A.collabgod.backup', othersFile());
    app.files.set('/x/B.collabgod', '{"format":"collabgod.project","version":99}');
    app.files.set('/x/B.collabgod.backup', othersFile());
    await project.openPath('/x/A.collabgod');
    await project.openPath('/x/B.collabgod');
    expect(person.cannot.map((c) => c.offerBackup)).toEqual([true, false]);
  });
});

describe('a file migrated on open', () => {
  // As loadProject says of a file it migrated from an older version.
  const migratedFrom1 = (text: string) => {
    const loaded = loadProject(text);
    return loaded.ok ? { ...loaded, migratedFrom: 1 } : loaded;
  };

  it('asks the app to keep its original on the first save over it, and only then', async () => {
    const app = new MemoryApp();
    const project = new ProjectController(app, new Person(), { load: migratedFrom1 });
    app.files.set('/old/Song.collabgod', othersFile());
    expect(await project.openPath('/old/Song.collabgod')).toBe(true);
    expect(project.unsaved).toBe(false);
    await project.save();
    await project.save();
    expect(app.writes.map((w) => w.keepOriginalOfVersion)).toEqual([1, 0]);
  });

  it('keeps no original when it is saved somewhere else: the file it came from stays as it was', async () => {
    const app = new MemoryApp();
    const project = new ProjectController(app, new Person(), { load: migratedFrom1 });
    app.files.set('/old/Song.collabgod', othersFile());
    await project.openPath('/old/Song.collabgod');
    app.pick = ['/new/Song.collabgod'];
    await project.saveAs();
    expect(app.writes).toEqual([{ path: '/new/Song.collabgod', keepOriginalOfVersion: 0, restoresBackup: false }]);
  });

  it('keeps no original when it was opened from its backup: the file there is the damaged one', async () => {
    const app = new MemoryApp();
    const person = new Person();
    person.openBackup = true;
    // The damaged file does not load; the backup loads as migrated from version 1.
    const project = new ProjectController(app, person, {
      load: (text) => (text === 'damaged' ? loadProject(text) : migratedFrom1(text)),
    });
    app.files.set('/old/Song.collabgod', 'damaged');
    app.files.set('/old/Song.collabgod.backup', othersFile());
    expect(await project.openPath('/old/Song.collabgod')).toBe(true);
    await project.save();
    expect(app.writes).toEqual([{ path: '/old/Song.collabgod', keepOriginalOfVersion: 0, restoresBackup: true }]);
  });
});

describe('unsaved changes', () => {
  it('are asked about before New, Open and closing; cancel keeps everything', async () => {
    const { app, person, project } = setup();
    await project.start();
    await project.edit({ type: 'tempo.set', tempo: 99 });
    app.files.set('/in/Theirs.collabgod', othersFile());
    app.pick = ['/in/Theirs.collabgod'];

    person.unsaved = ['cancel', 'cancel', 'cancel'];
    expect(await project.newProject()).toBe(false);
    expect(await project.open()).toBe(false);
    expect(await project.confirmClose()).toBe(false);
    expect(person.asked).toEqual(['new Untitled', 'open Untitled', 'close Untitled']);
    expect(project.view.timeline.tempo).toBe(99);
    expect(app.calls).not.toContain('chooseFile');
  });

  it('discard goes ahead, and save saves first', async () => {
    const { app, person, project } = setup();
    await project.start();
    await project.edit({ type: 'tempo.set', tempo: 99 });
    app.files.set('/in/Theirs.collabgod', othersFile());

    person.unsaved = ['save'];
    app.pick = ['/songs/Kept.collabgod', '/in/Theirs.collabgod'];
    expect(await project.open()).toBe(true);
    expect(app.files.has('/songs/Kept.collabgod')).toBe(true);
    expect(project.view.projectId).toBe('p-theirs');

    await project.edit({ type: 'tempo.set', tempo: 120 });
    person.unsaved = ['discard'];
    expect(await project.confirmClose()).toBe(true);
  });

  it('a save that fails on closing keeps the app open', async () => {
    const { app, person, project } = setup();
    await project.start();
    await project.edit({ type: 'tempo.set', tempo: 99 });
    person.unsaved = ['save'];
    app.pick = ['/songs/X.collabgod'];
    app.failWrites = true;
    expect(await project.confirmClose()).toBe(false);
  });
});

describe('samples', () => {
  it('are looked up in the sample location table; one not found leaves the project open with the clip missing', async () => {
    const { app, project } = setup();
    app.files.set('/in/Theirs.collabgod', othersFile());
    // kick.wav (hash 1) was recorded at two paths; the first has changed since.
    const table = SampleLocations.empty();
    table.record({ path: '/s/changed.wav', size: 10, modifiedMs: 5, fileHash: hex(1) });
    table.record({ path: '/s/kick.wav', size: 10, modifiedMs: 5, fileHash: hex(1) });
    app.locations = table.encode();
    app.stats.set('/s/changed.wav', { exists: true, size: 11, modifiedMs: 6 });
    app.stats.set('/s/kick.wav', { exists: true, size: 10, modifiedMs: 5 });

    expect(await project.openPath('/in/Theirs.collabgod')).toBe(true);
    expect(project.sampleResolutions.get(hex(1))).toEqual({ kind: 'found', path: '/s/kick.wav', match: 'file' });
    expect(app.calls).toContain('writeSampleLocations');
    expect(app.locations).not.toContain('/s/changed.wav');

    app.stats.delete('/s/kick.wav');
    expect(await project.openPath('/in/Theirs.collabgod')).toBe(true);
    expect(project.sampleResolutions.get(hex(1))).toEqual({ kind: 'missing' });
    expect(project.view.clips.size).toBe(1);
  });

  it("reads how long a sample's file is when nothing here has read it yet, asking once at a time (#195)", async () => {
    const { app, project, log } = setup();
    app.files.set('/in/Theirs.collabgod', othersFile());
    const table = SampleLocations.empty();
    table.record({ path: '/s/kick.wav', size: 10, modifiedMs: 5, fileHash: hex(1) });
    app.locations = table.encode();
    app.stats.set('/s/kick.wav', { exists: true, size: 10, modifiedMs: 5 });
    expect(await project.openPath('/in/Theirs.collabgod')).toBe(true);
    const clip = [...project.view.clips.values()][0];
    if (clip === undefined) throw new Error('no clip');
    const asked = (): string[] => app.calls.filter((c) => c.startsWith('sampleLength'));

    // Just opened: its waveform has not been read, so its length is not known.
    expect(project.sampleSeconds(clip.sample)).toBeUndefined();
    // A file the app cannot read has none, and the log says why.
    expect(await project.readSampleLength(clip.sample)).toBeUndefined();
    expect(log.at(-1)).toContain('How long /s/kick.wav is could not be read');

    app.audio.set('/s/kick.wav', audioFile('/s/kick.wav', 1, 3));
    const both = await Promise.all([project.readSampleLength(clip.sample), project.readSampleLength(clip.sample)]);
    expect(both).toEqual([3, 3]);
    expect(project.sampleSeconds(clip.sample)).toBe(3);
    expect(await project.readSampleLength(clip.sample)).toBe(3);
    expect(asked()).toEqual(['sampleLength /s/kick.wav', 'sampleLength /s/kick.wav']);

    // A file that is not on this machine is not asked about.
    app.stats.delete('/s/kick.wav');
    expect(await project.openPath('/in/Theirs.collabgod')).toBe(true);
    expect(await project.readSampleLength(clip.sample)).toBeUndefined();
    expect(asked()).toHaveLength(2);
  });

  it('opens with every sample missing when the table is unreadable', async () => {
    const { app, project } = setup();
    app.files.set('/in/Theirs.collabgod', othersFile());
    app.locations = '{ damaged';
    expect(await project.openPath('/in/Theirs.collabgod')).toBe(true);
    expect(project.sampleResolutions.get(hex(1))).toEqual({ kind: 'missing' });
  });
});

/** An audio file as the app reads it. */
function audioFile(path: string, n: number, seconds = 2): AnalysedSample {
  return {
    path,
    name: path.split('/').pop() ?? path,
    fileHash: hex(n),
    audioHash: n % 2 === 0 ? '' : hex(n + 1000),
    size: 1000 + n,
    modifiedMs: 1_700_000_000_000 + n,
    sampleRate: 48_000,
    channels: 2,
    frames: 48_000 * seconds,
  };
}

describe('adding audio (#32)', () => {
  async function withTrack() {
    const parts = setup();
    await parts.project.start();
    const trackId = await parts.project.addTrack('Drums');
    if (trackId === undefined) throw new Error('no track');
    return { ...parts, trackId };
  }

  it('adds a track as one edit', async () => {
    const { project, trackId } = await withTrack();
    expect(project.view.trackOrder).toEqual([trackId]);
    expect(project.history.undo).toHaveLength(1);
    expect(await project.addTrack()).toBeDefined();
    expect(project.view.trackOrder[0]).toBe(trackId);
  });

  it('hashes each file before its clip is made, and puts its hashes and name in the session, never its path', async () => {
    const { app, project, trackId } = await withTrack();
    app.audio.set('/music/kick.wav', audioFile('/music/kick.wav', 1));
    app.audio.set('/music/loop.mp3', audioFile('/music/loop.mp3', 2, 4));
    const found: string[] = [];
    project.onSamplesFound = (hashes) => found.push(...hashes);

    expect(await project.importFiles(['/music/kick.wav', '/music/loop.mp3'], { trackId, start: 1920 })).toBe(2);
    const clips = [...project.view.clips.values()].sort((a, b) => a.start - b.start);
    // 2 s at 120 BPM is 3840 ticks; the second follows the first.
    expect(clips.map((c) => [c.trackId, c.start, c.length, c.offset, c.gain, c.fadeIn, c.fadeOut])).toEqual([
      [trackId, 1920, 3840, 0, 0, 0, 0],
      [trackId, 5760, 7680, 0, 0, 0, 0],
    ]);
    expect(clips[0]?.sample).toEqual({ fileHash: hex(1), audioHash: hex(1001), name: 'kick.wav' });
    expect(clips[1]?.sample).toEqual({ fileHash: hex(2), name: 'loop.mp3' });
    expect(canonical(project.view)).not.toContain('/music');
    const calls = app.calls.filter((c) => c.startsWith('analyseSample'));
    expect(calls).toEqual(['analyseSample /music/kick.wav', 'analyseSample /music/loop.mp3']);
    // Both clips are one batch: one edit, one undo step (ADR-0025).
    expect(project.history.undo).toHaveLength(2);
    expect(found.sort()).toEqual([hex(1), hex(2)]);
    expect(await project.undo()).toBe(true);
    expect(project.view.clips.size).toBe(0);
    expect(project.view.trackOrder).toEqual([trackId]);
  });

  it("records each file's path, size, time and hashes in this install's sample location table", async () => {
    const { app, project, trackId } = await withTrack();
    app.audio.set('/music/kick.wav', audioFile('/music/kick.wav', 1));
    await project.importFiles(['/music/kick.wav'], { trackId, start: 0 });
    const table = SampleLocations.decode(app.locations ?? '');
    app.stats.set('/music/kick.wav', { exists: true, size: 1001, modifiedMs: 1_700_000_000_001 });
    const stat = (path: string) => {
      const s = app.stats.get(path);
      return Promise.resolve(s === undefined ? null : s);
    };
    expect((await table.resolve({ fileHash: hex(1), name: 'x' }, stat)).resolution).toEqual({
      kind: 'found',
      path: '/music/kick.wav',
      match: 'file',
    });
    const clip = [...project.view.clips.values()][0];
    expect(clip === undefined ? undefined : project.samplePath(clip.sample)).toBe('/music/kick.wav');
    expect(clip === undefined ? undefined : project.sampleSeconds(clip.sample)).toBe(2);
  });

  it('lists the files it could not add, together, and adds the rest', async () => {
    const { app, person, project, trackId } = await withTrack();
    app.audio.set('/music/kick.wav', audioFile('/music/kick.wav', 1));
    expect(
      await project.importFiles(['/music/notes.txt', '/music/kick.wav', '/music/gone.wav'], { trackId, start: 0 }),
    ).toBe(1);
    expect(person.told).toEqual([
      'These files were not added:\nnotes.txt: "/music/notes.txt" is not audio that CollabGod can play\ngone.wav: "/music/gone.wav" is not audio that CollabGod can play',
    ]);
  });

  it('goes on with edits, undo and saves while a file is hashed, and adds it after them', async () => {
    const { app, project, trackId } = await withTrack();
    let hashed: (sample: AnalysedSample) => void = () => undefined;
    app.analyseSample = () => new Promise((resolve) => (hashed = resolve));
    const importing = project.importFiles(['/music/long.wav'], { trackId, start: 0 });
    // The edit and the undo are made while the file is still being read.
    expect(await project.edit({ type: 'track.rename', trackId, name: 'Kit' })).toBe(true);
    expect(await project.undo()).toBe(true);
    expect(project.view.tracks.get(trackId)?.name).toBe('Drums');
    hashed(audioFile('/music/long.wav', 1));
    expect(await importing).toBe(1);
    expect(project.view.clips.size).toBe(1);
  });

  it('says which files were not added when the track went while they were hashed', async () => {
    const { app, person, project, trackId } = await withTrack();
    const notices: string[] = [];
    project.onNotice = (text) => notices.push(text);
    const waiting: (() => void)[] = [];
    app.analyseSample = (path) =>
      new Promise((resolve) => waiting.push(() => resolve(audioFile(path, waiting.length + 1))));
    const importing = project.importFiles(['/music/kick.wav', '/music/snare.wav'], { trackId, start: 0 });
    expect(await project.edit({ type: 'track.remove', trackId })).toBe(true);
    for (const done of waiting) done();
    expect(await importing).toBe(0);
    expect(notices).toEqual(['The new clips had no effect: the track it was going to is no longer there.']);
    expect(person.told).toEqual([
      'These files were not added:\nkick.wav: not added, since the import had no effect\nsnare.wav: not added, since the import had no effect',
    ]);
    expect(project.view.clips.size).toBe(0);
  });

  it('adds nothing to a project opened, or made, while the files were read, and lists them as not added', async () => {
    for (const next of ['open', 'new'] as const) {
      const { app, person, project, trackId } = await withTrack();
      app.files.set('/in/Theirs.collabgod', othersFile());
      app.pick = ['/in/Theirs.collabgod'];
      person.unsaved = ['discard'];
      const waiting: (() => void)[] = [];
      app.analyseSample = (path) =>
        new Promise((resolve) => waiting.push(() => resolve(audioFile(path, waiting.length + 1))));
      // A drop below the last track, and one onto a track, both for the project open now.
      const below = project.importFiles(['/music/kick.wav'], { trackId: undefined, start: 0 });
      const onto = project.importFiles(['/music/snare.wav'], { trackId, start: 0 });
      expect(await (next === 'open' ? project.open() : project.newProject())).toBe(true);
      const before = canonical(project.view);
      for (const done of waiting) done();
      expect(await below).toBe(0);
      expect(await onto).toBe(0);
      expect(canonical(project.view)).toBe(before);
      expect(project.unsaved).toBe(false);
      expect(person.told).toEqual([
        'This file was not added:\nkick.wav: not added, since another project was opened while it was read',
        'This file was not added:\nsnare.wav: not added, since another project was opened while it was read',
      ]);
    }
  });

  it('makes a track for files put where there is none, named after the first file, in the same undo step', async () => {
    const { app, project } = setup();
    await project.start();
    app.audio.set('/music/kick.wav', audioFile('/music/kick.wav', 1));
    app.audio.set('/music/snare.wav', audioFile('/music/snare.wav', 3));
    expect(await project.importFiles(['/music/kick.wav', '/music/snare.wav'], { trackId: undefined, start: 0 })).toBe(
      2,
    );
    expect(project.view.trackOrder).toHaveLength(1);
    const trackId = project.view.trackOrder[0] ?? '';
    expect(project.view.tracks.get(trackId)?.name).toBe('kick');
    expect([...project.view.clips.values()].every((c) => c.trackId === trackId)).toBe(true);
    // The track and both clips are one batch: one undo takes them all away, and one redo brings them back.
    expect(project.history.undo).toHaveLength(1);
    expect(await project.undo()).toBe(true);
    expect(project.view.trackOrder).toHaveLength(0);
    expect(project.view.clips.size).toBe(0);
    expect(await project.redo()).toBe(true);
    expect(project.view.trackOrder).toEqual([trackId]);
    expect(project.view.clips.size).toBe(2);
    // Nothing read, no track.
    expect(await project.importFiles(['/music/notes.txt'], { trackId: undefined, start: 0 })).toBe(0);
    expect(project.view.trackOrder).toHaveLength(1);
  });

  it('tells the page what an undo or redo changed, so it can select it', async () => {
    const { project, trackId } = await withTrack();
    const told: string[] = [];
    project.onHistory = (changes) => told.push(changes.map((c) => c.type).join(','));
    await project.edit({ type: 'track.rename', trackId, name: 'Kit' });
    await project.undo();
    await project.redo();
    // Undo makes the session's exact inverse of the edit, and redo the inverse of that.
    expect(told).toEqual(['track.patch', 'track.patch']);
  });

  it('does not undo a batch someone else changed part of, says why, and undoes the edit before on the next undo', async () => {
    // A file saved by member `other`, whose last edit, two clips added as one batch, member
    // `bob` changed afterwards by moving one of them.
    const other = new Replica({ author: 'other', nextOpId: opIdSource('other:r:'), session: Session.empty('p-undo') });
    const order = new Sequencer();
    const edit = (change: Parameters<Replica['submit']>[0]): void => {
      const result = other.submit(change);
      if (!result.applied) throw new Error(result.reason);
      for (const op of result.send) other.receive(order.next(op));
    };
    const verifier = { scheme: 'sha256', value: hex(7) } as const;
    edit({ type: 'member.add', member: { id: 'other', name: 'Alex', colour: MEMBER_COLOURS[0]!, verifier } });
    edit({ type: 'track.add', track: { id: 't1', name: 'Drums', position: 'i' } });
    edit({ type: 'track.rename', trackId: 't1', name: 'Kit' });
    const clip = (id: string, start: number) => ({
      id,
      sample: { fileHash: hex(1), name: 'kick.wav' },
      trackId: 't1',
      start,
      length: 960,
      offset: 0,
      gain: 0,
      fadeIn: 0,
      fadeOut: 0,
      fadeInCurve: 0,
      fadeOutCurve: 0,
    });
    edit({
      type: 'batch',
      changes: [
        { type: 'clip.add', clip: clip('c1', 0) },
        { type: 'clip.add', clip: clip('c2', 960) },
      ],
    });
    const batchId = other.history.undo.at(-1)?.opId ?? '';
    other.receive(
      order.next({
        id: 'bob:r:1',
        author: 'bob',
        change: { type: 'clip.move', clipId: 'c2', trackId: 't1', start: 9600 },
      }),
    );
    const { app, project } = setup();
    app.files.set('/p.collabgod', saveProject(projectOf(other)));
    app.table.set('p-undo', ['other']);
    app.pick.push('/p.collabgod');
    expect(await project.open()).toBe(true);
    const notices: string[] = [];
    project.onNotice = (text) => notices.push(text);

    // The batch is not undone, in part or at all, and nothing older is undone in its place.
    expect(await project.undo()).toBe(false);
    expect(notices).toEqual([stoppedNotice('undo')]);
    expect([...project.view.clips.keys()].sort()).toEqual(['c1', 'c2']);
    expect(project.view.tracks.get('t1')?.name).toBe('Kit');
    // The batch has gone from the history, which is saved with the project, so the project has
    // changed: saved and opened again, the next undo does not stop at it again.
    expect(project.unsaved).toBe(true);
    expect(project.history.undo.map((entry) => entry.opId)).not.toContain(batchId);
    expect(await project.save()).toBe(true);
    expect(await project.openPath('/p.collabgod')).toBe(true);
    expect(project.history.undo.map((entry) => entry.opId)).not.toContain(batchId);
    // The next undo takes back the rename before it.
    expect(await project.undo()).toBe(true);
    expect(notices).toHaveLength(1);
    expect([...project.view.clips.keys()].sort()).toEqual(['c1', 'c2']);
    expect(project.view.tracks.get('t1')?.name).toBe('Drums');
  });

  it('imports what the dialog picks', async () => {
    const { app, project } = setup();
    await project.start();
    const trackId = (await project.addTrack()) ?? '';
    app.audio.set('/music/kick.wav', audioFile('/music/kick.wav', 1));
    app.audioPicks = ['/music/kick.wav'];
    expect(await project.importAudio({ trackId, start: 0 })).toBe(1);
    app.audioPicks = [];
    expect(await project.importAudio({ trackId, start: 0 })).toBe(0);
  });

  it('tells the person when an edit had no effect because its target was gone, and makes no undo step', async () => {
    const { project, trackId } = await withTrack();
    const notices: string[] = [];
    project.onNotice = (text) => notices.push(text);
    expect(await project.edit({ type: 'clip.gain', clipId: 'gone', gain: 3 })).toBe(false);
    expect(await project.edit({ type: 'track.rename', trackId, name: 'Drums' })).toBe(false);
    expect(notices).toEqual(['The gain change had no effect: the clip is no longer there.']);
    expect(project.history.undo).toHaveLength(1);
  });

  it('keeps sample names to what the session allows', () => {
    expect(sampleName('/a/b/kick.wav')).toBe('kick.wav');
    expect(sampleName('C:\\Samples\\snare.aif')).toBe('snare.aif');
    expect(sampleName('   ')).toBe('audio');
    expect(sampleName('x'.repeat(300))).toHaveLength(255);
  });
});

/** A promise and the function that settles it, for an answer the test gives later. */
function later<T>(): { promise: Promise<T>; answer: (value: T) => void } {
  let answer: (value: T) => void = () => undefined;
  const promise = new Promise<T>((resolve) => (answer = resolve));
  return { promise, answer };
}

/** Lets every promise that can settle now settle. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe('nothing in the queue waits for the person (#197)', () => {
  it('makes edits, undo and redo while a save dialog is open, and saves them when it is answered', async () => {
    for (const which of ['save', 'saveAs', 'saveAsNewProject'] as const) {
      const { app, project } = setup();
      await project.start();
      await project.edit({ type: 'tempo.set', tempo: 99 });
      const dialog = later<string | null>();
      app.chooseFile = () => dialog.promise;
      const saving = project[which]();
      await settle();

      expect(await project.edit({ type: 'tempo.set', tempo: 130 })).toBe(true);
      expect(await project.undo()).toBe(true);
      expect(await project.redo()).toBe(true);
      expect(await project.addTrack('Bass')).toBeDefined();
      expect(project.busyWith).toBeUndefined();
      expect(app.writes, which).toEqual([]);

      dialog.answer('/songs/Song.collabgod');
      expect(await saving, which).toBe(true);
      const saved = loadProject(app.files.get('/songs/Song.collabgod') ?? '');
      if (!saved.ok) throw new Error(`${which}: the save did not load`);
      expect(saved.project.session.timeline.tempo, which).toBe(130);
      expect(
        saved.project.session.tracks.map((t) => t.name),
        which,
      ).toEqual(['Bass']);
      expect(project.unsaved, which).toBe(false);
    }
  });

  it('makes edits while the unsaved-changes question is open, and asks again if Do not save would lose them', async () => {
    for (const doing of ['new', 'open', 'close'] as const) {
      const { app, person, project } = setup();
      await project.start();
      await project.edit({ type: 'tempo.set', tempo: 99 });
      app.files.set('/in/Theirs.collabgod', othersFile());
      app.pick = ['/in/Theirs.collabgod'];
      const answers = [later<UnsavedAnswer>(), later<UnsavedAnswer>()];
      person.unsavedChanges = (name, asked) => {
        person.asked.push(`${asked} ${name}`);
        return answers[person.asked.length - 1]?.promise ?? Promise.resolve('cancel');
      };
      const replacing =
        doing === 'new' ? project.newProject() : doing === 'open' ? project.open() : project.confirmClose();
      await settle();
      expect(person.asked, doing).toEqual([`${doing} Untitled`]);

      // An edit made while the question is open is made at once.
      expect(await project.edit({ type: 'tempo.set', tempo: 130 })).toBe(true);
      expect(project.view.timeline.tempo).toBe(130);

      // Do not save was about the changes when it was asked: the one since is asked about again.
      answers[0]?.answer('discard');
      await settle();
      expect(person.asked, doing).toEqual([`${doing} Untitled`, `${doing} Untitled`]);
      expect(project.view.timeline.tempo).toBe(130);

      // Asked again, with nothing edited meanwhile, Do not save goes ahead.
      answers[1]?.answer('discard');
      expect(await replacing, doing).toBe(true);
      if (doing === 'new') expect(project.view.timeline.tempo).not.toBe(130);
      if (doing === 'open') expect(project.view.projectId).toBe('p-theirs');
    }
  });

  it('asks again before Open replaces the project, if it was edited while the open dialog was open', async () => {
    const { app, person, project } = setup();
    await project.start();
    await project.edit({ type: 'tempo.set', tempo: 99 });
    app.files.set('/in/Theirs.collabgod', othersFile());
    // Save first, as the person says: a new project, so the save dialog asks where.
    person.unsaved = ['save', 'cancel'];
    const dialog = later<string | null>();
    // The first dialog is the save's, the second the open's.
    let dialogs = 0;
    app.chooseFile = () => (++dialogs === 1 ? Promise.resolve('/songs/Kept.collabgod') : dialog.promise);
    const opening = project.open();
    await settle();
    expect(app.files.has('/songs/Kept.collabgod')).toBe(true);
    expect(project.unsaved).toBe(false);

    // The open dialog is open: an edit is made, and is not saved yet.
    expect(await project.edit({ type: 'tempo.set', tempo: 130 })).toBe(true);
    dialog.answer('/in/Theirs.collabgod');

    // So the question comes again, and Cancel keeps the project, edit and all.
    expect(await opening).toBe(false);
    expect(person.asked).toEqual(['open Untitled', 'open Kept']);
    expect(project.view.timeline.tempo).toBe(130);
    expect(project.state.path).toBe('/songs/Kept.collabgod');
  });

  it('reads the file again when the question asked again saved over it, so the edit is not lost', async () => {
    const { app, person, project } = setup();
    await project.start();
    await project.edit({ type: 'tempo.set', tempo: 99 });
    app.pick = ['/a/Song.collabgod'];
    expect(await project.save()).toBe(true);

    // Nothing unsaved, so Open asks nothing before its dialog. A clip is edited while it is open,
    // then the same file is picked: it is read as it was saved, tempo 99.
    const dialog = later<string | null>();
    app.chooseFile = () => dialog.promise;
    const opening = project.open();
    await settle();
    expect(person.asked).toEqual([]);
    expect(await project.edit({ type: 'tempo.set', tempo: 130 })).toBe(true);
    person.unsaved = ['save'];
    dialog.answer('/a/Song.collabgod');

    // The question comes for the edit, and Save writes it to that same file. What was read
    // before is out of date, so the file is read again and opens with the edit in it.
    expect(await opening).toBe(true);
    expect(person.asked).toEqual(['open Song']);
    expect(app.calls.filter((call) => call === 'read /a/Song.collabgod')).toHaveLength(2);
    expect(project.view.timeline.tempo).toBe(130);
    expect(project.unsaved).toBe(false);
  });

  it('makes edits while a file that would not open is explained, and a failed save too', async () => {
    const { app, person, project } = setup();
    await project.start();
    const explained = later<boolean>();
    person.cannotOpen = (message, offerBackup) => {
      person.cannot.push({ message, offerBackup });
      return explained.promise;
    };
    const opening = project.openPath('/nowhere.collabgod');
    await settle();
    expect(person.cannot).toHaveLength(1);
    expect(await project.edit({ type: 'tempo.set', tempo: 130 })).toBe(true);
    explained.answer(false);
    expect(await opening).toBe(false);

    const told = later<undefined>();
    person.tell = (message) => {
      person.told.push(message);
      return told.promise;
    };
    app.failWrites = true;
    app.pick = ['/songs/X.collabgod'];
    const saving = project.save();
    await settle();
    expect(person.told).toEqual(['"X" could not be saved. /songs/X.collabgod is read-only']);
    expect(await project.edit({ type: 'tempo.set', tempo: 131 })).toBe(true);
    told.answer(undefined);
    expect(await saving).toBe(false);
    expect(project.unsaved).toBe(true);
  });

  it("asks one thing at a time: a second command waits for the first one's dialog", async () => {
    const { app, project } = setup();
    await project.start();
    const dialogs: ReturnType<typeof later<string | null>>[] = [];
    app.chooseFile = () => {
      const dialog = later<string | null>();
      dialogs.push(dialog);
      return dialog.promise;
    };
    const first = project.saveAs();
    const second = project.saveAs();
    await settle();
    expect(dialogs).toHaveLength(1);
    dialogs[0]?.answer(null);
    expect(await first).toBe(false);
    await settle();
    expect(dialogs).toHaveLength(2);
    dialogs[1]?.answer(null);
    expect(await second).toBe(false);
  });

  it('says what an edit waits for while a save is written, and makes it once the save is done', async () => {
    const { app, project } = setup();
    await project.start();
    const written = later<undefined>();
    const write = app.write.bind(app);
    app.write = async (...args) => {
      await written.promise;
      return write(...args);
    };
    app.pick = ['/songs/Song.collabgod'];
    const saving = project.save();
    await settle();
    expect(project.busyWith).toBe('Saving "Song"');
    let made = false;
    const editing = project.edit({ type: 'tempo.set', tempo: 130 }).then((ok) => (made = ok));
    await settle();
    expect(made).toBe(false);
    written.answer(undefined);
    expect(await saving).toBe(true);
    await editing;
    expect(made).toBe(true);
    expect(project.busyWith).toBeUndefined();
    // Saved before the edit was made.
    expect(project.unsaved).toBe(true);
  });
});

describe('helpers', () => {
  it('names a project after its file', () => {
    expect(projectName('/a/b/Song.collabgod')).toBe('Song');
    expect(projectName('C:\\Music\\Beat.CollabGod')).toBe('Beat');
    expect(projectName('/a/notes.txt')).toBe('notes.txt');
  });

  it('picks a colour no member has', () => {
    const session = Session.empty('p');
    for (const [i, colour] of MEMBER_COLOURS.entries()) {
      expect(freeColour(session, 'm')).toBe(colour);
      session.apply({
        id: `o${i}`,
        author: `m${i}`,
        change: {
          type: 'member.add',
          member: { id: `m${i}`, name: 'X', colour, verifier: { scheme: 'sha256', value: hex(i) } },
        },
      });
    }
    const extra = freeColour(session, 'm-new');
    expect(extra).toMatch(/^#[0-9a-f]{6}$/);
    expect(MEMBER_COLOURS).not.toContain(extra);
  });
});
