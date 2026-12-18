// SPDX-License-Identifier: GPL-3.0-or-later
//
// The engine projection (#29): project, diff, the reference semantics of the engine
// commands, the shared examples, and the projector against a fake engine.

import type { Command } from '@collabgod/bridge';
import { Session } from '@collabgod/session';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { diff, rebuildCommands } from '../src/engine/diff';
import {
  defaultTimeline,
  type EngineClip,
  type EngineDocument,
  emptyDocument,
  firstDifference,
  noSamples,
  project,
  type SampleResolver,
} from '../src/engine/document';
import { EngineProjector, holdsEngineCommands, MAX_REFUSALS_IN_A_ROW } from '../src/engine/projector';
import { applyCommands, fadeLevel } from '../src/engine/reference';
import {
  env,
  exampleTexts,
  FakeLink,
  FC_SCALE,
  hash,
  Random,
  RANDOM_EXAMPLE,
  randomEdits,
  randomExample,
  readExamples,
  resolver,
  sample,
  writeExample,
} from './engineHelpers';

const run = (commands: readonly Command[], from: EngineDocument = emptyDocument): EngineDocument => {
  const outcome = applyCommands(from, commands);
  if (outcome.error !== undefined) throw new Error(`refused at ${outcome.failedAt}: ${outcome.error}`);
  return outcome.document;
};

/** A session with two tracks and three clips, one of them on a sample this machine lacks. */
function smallSession(): Session {
  const session = Session.empty('p');
  const apply = (change: Parameters<Session['apply']>[0]['change']): void => {
    const result = session.apply({
      id: `s${session.clips.size}${session.tracks.size}${Math.random()}`,
      author: 'm1',
      change,
    });
    if (!result.applied) throw new Error(`${change.type}: ${result.reason}`);
  };
  apply({ type: 'track.add', track: { id: 'drums', name: 'Drums', position: 'i' } });
  apply({ type: 'track.add', track: { id: 'bass', name: 'Bass', position: 'r' } });
  const clip = { offset: 0.5, gain: -6, fadeIn: 0, fadeOut: 0, fadeInCurve: 0, fadeOutCurve: 0 };
  apply({
    type: 'clip.add',
    clip: { id: 'k', trackId: 'drums', start: 960, length: 1920, sample: sample(1), ...clip },
  });
  apply({ type: 'clip.add', clip: { id: 'b', trackId: 'bass', start: 0, length: 480, sample: sample(2), ...clip } });
  apply({ type: 'clip.add', clip: { id: 'x', trackId: 'bass', start: 0, length: 480, sample: sample(9), ...clip } });
  return session;
}

describe('project', () => {
  it('turns ticks into seconds at the tempo, and keeps offsets in seconds of the file', () => {
    const session = smallSession();
    const { document } = project(session, resolver);
    const kick = document.tracks[0]?.clips[0];
    // 960 ticks is a quarter note: half a second at 120.
    expect(kick).toEqual({
      id: 'k',
      trackId: 'drums',
      start: 0.5,
      length: 1,
      offset: 0.5,
      gainDb: -6,
      fadeIn: 0,
      fadeOut: 0,
      fadeInCurve: 0,
      fadeOutCurve: 0,
      sampleHash: hash(1),
      file: '${samples}/a.wav',
    });

    session.apply({ id: 'tempo', author: 'm1', change: { type: 'tempo.set', tempo: 60 } });
    const slower = project(session, resolver).document.tracks[0]?.clips[0];
    expect(slower?.start).toBe(1);
    expect(slower?.length).toBe(2);
    expect(slower?.offset).toBe(0.5);
  });

  it('keeps tracks in the session order and clips sorted by id', () => {
    const { document } = project(smallSession(), resolver);
    expect(document.tracks.map((t) => t.id)).toEqual(['drums', 'bass']);
  });

  it('leaves out a clip whose sample is not on this machine, and lists it as missing', () => {
    const { document, missing } = project(smallSession(), resolver);
    expect(missing).toEqual(['x']);
    expect(document.tracks[1]?.clips.map((c) => c.id)).toEqual(['b']);
    expect(project(smallSession(), noSamples).missing).toEqual(['b', 'k', 'x']);
  });

  it('sends the fades that should sound, shrunk to fit a clip trimmed under them', () => {
    const session = smallSession();
    session.apply({ id: 'f', author: 'm1', change: { type: 'clip.fade', clipId: 'b', fadeIn: 480, fadeOut: 480 } });
    const b = project(session, resolver).document.tracks[1]?.clips[0];
    // 480 ticks of clip, fades of 480 each: they meet in the middle.
    expect(b?.fadeIn).toBeCloseTo(0.125, 9);
    expect(b?.fadeOut).toBeCloseTo(0.125, 9);
    expect((b?.fadeIn ?? 0) + (b?.fadeOut ?? 0)).toBeLessThanOrEqual(b?.length ?? 0);
  });

  it('sends each fade’s curve, and a change of curve alone as a clipSet', () => {
    const session = smallSession();
    const change = {
      type: 'clip.fade',
      clipId: 'b',
      fadeIn: 120,
      fadeOut: 0,
      fadeInCurve: -0.5,
      fadeOutCurve: 1,
    } as const;
    session.apply({ id: 'f', author: 'm1', change });
    const before = project(session, resolver).document;
    expect(before.tracks[1]?.clips[0]).toMatchObject({ fadeIn: 0.0625, fadeInCurve: -0.5, fadeOutCurve: 1 });
    const curve = { type: 'clip.fade', clipId: 'b', fadeIn: 120, fadeOut: 0, fadeInCurve: 0.25 } as const;
    session.apply({ id: 'g', author: 'm1', change: curve });
    const commands = diff(before, project(session, resolver).document);
    expect(commands).toEqual([{ type: 'clipSet', args: expect.objectContaining({ id: 'b', fadeInCurve: 0.25 }) }]);
  });
});

// ---------------------------------------------------------------------------- random documents

const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
const clipArb = (trackIds: readonly string[]) =>
  fc.record({
    id: fc.constantFrom(...ids),
    trackId: fc.constantFrom(...trackIds),
    start: fc.integer({ min: 0, max: 40 }).map((n) => n / 4),
    length: fc.integer({ min: 1, max: 16 }).map((n) => n / 8),
    offset: fc.integer({ min: 0, max: 4 }).map((n) => n / 8),
    gainDb: fc.integer({ min: -96, max: 24 }),
    fadeIn: fc.constant(0),
    fadeOut: fc.integer({ min: 0, max: 1 }).map((n) => n / 16),
    fadeInCurve: fc.constant(0),
    fadeOutCurve: fc.integer({ min: -2, max: 2 }).map((n) => n / 2),
    sampleHash: fc.constantFrom(hash(1), hash(2)),
    file: fc.constantFrom('/s/a.wav', '/s/b.wav'),
  });

/** Mostly the default, so most diffs send no timelineSet, as most edits do not. */
const timelineArb = fc.oneof(
  { weight: 3, arbitrary: fc.constant(defaultTimeline) },
  {
    weight: 1,
    arbitrary: fc.record({
      tempo: fc.constantFrom(60, 90.5, 120, 300, 480),
      numerator: fc.constantFrom(3, 4, 7),
      denominator: fc.constantFrom(4, 8),
    }),
  },
);

const documentArb: fc.Arbitrary<EngineDocument> = fc
  .uniqueArray(fc.constantFrom('t1', 't2', 't3', 't4', 't5'), { maxLength: 5 })
  .chain((trackIds) =>
    (trackIds.length === 0
      ? fc.constant<EngineClip[]>([])
      : (fc.uniqueArray(clipArb(trackIds), { selector: (c) => c.id }) as fc.Arbitrary<EngineClip[]>)
    ).chain((clips) =>
      timelineArb.map((timeline) => ({
        tracks: trackIds.map((id) => ({
          id,
          clips: clips.filter((c) => c.trackId === id).sort((a, b) => (a.id < b.id ? -1 : 1)),
        })),
        timeline,
      })),
    ),
  );

describe('diff', () => {
  it('turns any document into any other, in commands the engine accepts', () => {
    fc.assert(
      fc.property(documentArb, documentArb, (from, to) => {
        const after = run(diff(from, to), from);
        expect(firstDifference(after, to)).toBeUndefined();
      }),
      { numRuns: 500 * FC_SCALE },
    );
  });

  it('sends nothing when nothing changed', () => {
    fc.assert(
      fc.property(documentArb, (doc) => {
        expect(diff(doc, doc)).toEqual([]);
      }),
      { numRuns: 100 * FC_SCALE },
    );
  });

  it('rebuilds any document from any engine state', () => {
    fc.assert(
      fc.property(documentArb, documentArb, (engine, to) => {
        expect(firstDifference(run(rebuildCommands(to, 'test'), engine), to)).toBeUndefined();
      }),
      { numRuns: 200 * FC_SCALE },
    );
  });

  it('moves a clip with one clipSet carrying all its values', () => {
    const clip: EngineClip = {
      id: 'a',
      trackId: 't1',
      start: 1,
      length: 1,
      offset: 0,
      gainDb: 0,
      fadeIn: 0,
      fadeOut: 0,
      fadeInCurve: 0,
      fadeOutCurve: 0,
      sampleHash: hash(1),
      file: '/s/a.wav',
    };
    const from = { tracks: [{ id: 't1', clips: [clip] }], timeline: defaultTimeline };
    const to = { tracks: [{ id: 't1', clips: [{ ...clip, start: 2 }] }], timeline: defaultTimeline };
    expect(diff(from, to)).toEqual([
      {
        type: 'clipSet',
        args: {
          id: 'a',
          trackId: 't1',
          start: 2,
          length: 1,
          offset: 0,
          gainDb: 0,
          fadeIn: 0,
          fadeOut: 0,
          fadeInCurve: 0,
          fadeOutCurve: 0,
        },
      },
    ]);
  });

  it('adds every new track in the batch before any clip goes onto one', () => {
    fc.assert(
      fc.property(documentArb, documentArb, (from, to) => {
        const commands = diff(from, to);
        const lastTrackAdd = commands.map((c) => c.type).lastIndexOf('trackAdd');
        const firstClipAdd = commands.findIndex((c) => c.type === 'clipAdd');
        if (lastTrackAdd >= 0 && firstClipAdd >= 0) {
          // A clip whose file changed is removed first, so only clipRemove may come before the tracks.
          expect(commands.slice(0, firstClipAdd).every((c) => c.type !== 'clipSet')).toBe(true);
          expect(lastTrackAdd).toBeLessThan(firstClipAdd);
        }
      }),
      { numRuns: 200 * FC_SCALE },
    );
  });
});

// ---------------------------------------------------------------------------- incremental and rebuilt

describe('the two ways to the engine', () => {
  it('give the same engine for random edits to a session: batch by batch, or rebuilt at the end', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 1_000_000 }), fc.integer({ min: 5, max: 80 }), (seed, edits) => {
        const session = Session.empty('p');
        let engine = emptyDocument;
        let sent = emptyDocument;
        randomEdits(session, new Random(seed), edits, (s) => {
          const { document } = project(s, resolver);
          engine = run(diff(sent, document), engine);
          sent = document;
        });
        const target = project(session, resolver).document;
        expect(firstDifference(engine, target)).toBeUndefined();
        const rebuilt = run(rebuildCommands(target, 'test'), engine);
        expect(firstDifference(rebuilt, engine)).toBeUndefined();
        expect(firstDifference(run(rebuildCommands(target, 'test')), engine)).toBeUndefined();
      }),
      { numRuns: 100 * FC_SCALE },
    );
  });
});

// ---------------------------------------------------------------------------- shared examples

describe('the examples the app also runs through Tracktion', () => {
  const examples = readExamples();

  it('are all here', () => {
    expect(examples.map((e) => e.name)).toContain(RANDOM_EXAMPLE.file);
    expect(examples.length).toBeGreaterThanOrEqual(7);
  });

  for (const example of examples) {
    it(`${example.name}: ${example.description.split('.')[0] ?? ''}`, () => {
      if (example.commands !== undefined) {
        const outcome = applyCommands(emptyDocument, example.commands);
        expect(outcome.failedAt).toBe(example.failedAt);
        expect(firstDifference(outcome.document, example.readback)).toBeUndefined();
      }
      if (example.setup !== undefined && example.refusals !== undefined) {
        const base = run(example.setup);
        for (const refusal of example.refusals) {
          const outcome = applyCommands(base, refusal.commands);
          expect(outcome.failedAt, refusal.what).toBe(0);
          expect(firstDifference(outcome.document, example.readback), refusal.what).toBeUndefined();
        }
      }
      if (example.levels !== undefined) {
        // The formula, in the page's model and in the reference engine, against the numbers the app is held to.
        const clips = new Map(example.readback.tracks.flatMap((t) => t.clips).map((c) => [c.id, c]));
        for (const { clip: id, at, level } of example.levels) {
          const clip = clips.get(id);
          if (clip === undefined) throw new Error(`${example.name}: no clip ${id}`);
          expect(fadeLevel(clip, at), `${id} at ${at} s`).toBeCloseTo(level, 12);
        }
      }
      if (example.batches !== undefined && example.rebuild !== undefined) {
        const incremental = example.batches.reduce((doc, batch) => run(batch, doc), emptyDocument);
        expect(firstDifference(incremental, example.readback)).toBeUndefined();
        expect(firstDifference(run(example.rebuild, incremental), example.readback)).toBeUndefined();
      }
    });
  }

  it(`${RANDOM_EXAMPLE.file} is what its generator makes now`, async () => {
    const text = `${JSON.stringify(randomExample(), null, 2)}\n`;
    if (env['UPDATE_EXAMPLES'] === '1') await writeExample(RANDOM_EXAMPLE.file, text);
    else expect(exampleTexts.get(RANDOM_EXAMPLE.file)).toBe(text);
  });
});

// ---------------------------------------------------------------------------- the projector

function projector(session: Session = smallSession()) {
  const link = new FakeLink();
  const warnings: string[] = [];
  const p = new EngineProjector(link, resolver, (_level, text) => warnings.push(text));
  link.produce = () => p.produce();
  link.onRefused = (e, batch) => p.batchRefused(e, batch);
  p.setSession(session);
  return { link, p, session, warnings };
}

describe('EngineProjector', () => {
  it('sends nothing until the frame, then one batch for every change made in it', () => {
    const { link, p, session } = projector();
    expect(link.engine.batches).toHaveLength(0);
    link.frame();
    expect(link.engine.batches).toHaveLength(1);

    for (const start of [0, 960, 1920, 2880]) {
      session.apply({
        id: `m${start}`,
        author: 'm1',
        change: { type: 'clip.move', clipId: 'k', trackId: 'drums', start },
      });
      p.sessionChanged();
    }
    link.frame();
    expect(link.engine.batches).toHaveLength(2);
    // Four moves in one frame: one clipSet with where the clip ended up.
    expect(link.engine.batches[1]).toEqual([
      expect.objectContaining({ type: 'clipSet', args: expect.objectContaining({ id: 'k', start: 1.5 }) }),
    ]);
    expect(firstDifference(link.engine.document, project(session, resolver).document)).toBeUndefined();

    link.frame();
    expect(link.engine.batches).toHaveLength(2);
  });

  it('at start, reads the engine back and replaces whatever an earlier page left in it', async () => {
    const link = new FakeLink();
    link.engine.document = run([
      { type: 'trackAdd', args: { id: 'old', after: '' } },
      { type: 'trackAdd', args: { id: 'drums', after: 'old' } },
    ]);
    const p = new EngineProjector(link, resolver);
    link.produce = () => p.produce();
    p.setSession(smallSession());
    await p.reconcile('start');
    link.frame();
    expect(firstDifference(link.engine.document, project(smallSession(), resolver).document)).toBeUndefined();
  });

  it('finds a command the engine lost without an error, and puts it right', async () => {
    const { link, p, session, warnings } = projector();
    link.frame();
    link.engine.loseNext = true;
    session.apply({ id: 'mv', author: 'm1', change: { type: 'clip.move', clipId: 'b', trackId: 'drums', start: 0 } });
    p.sessionChanged();
    link.frame();
    const expected = project(session, resolver).document;
    expect(firstDifference(link.engine.document, expected)).toBeDefined();

    const result = await p.check();
    expect(result.drift).toContain('drums');
    expect(warnings.join('\n')).toContain('drifted');
    link.frame();
    expect(firstDifference(link.engine.document, expected)).toBeUndefined();
    expect(p.status().drifts).toBe(1);

    expect((await p.check()).drift).toBeUndefined();
  });

  it('after a refused batch, reads back and sends what is still needed', async () => {
    const { link, p, session } = projector();
    link.frame();
    // Someone removed track bass from the engine behind the projector's back.
    link.engine.document = run([{ type: 'trackRemove', args: { id: 'bass' } }], link.engine.document);
    session.apply({ id: 'g', author: 'm1', change: { type: 'clip.gain', clipId: 'b', gain: -12 } });
    p.sessionChanged();
    link.frame(); // clipSet on a clip the engine no longer has: refused
    await Promise.resolve();
    await Promise.resolve();
    link.frame();
    expect(firstDifference(link.engine.document, project(session, resolver).document)).toBeUndefined();
  });

  it('leaves out a clip the engine always refuses, and every other edit still reaches the engine', async () => {
    // Clip k's file is one the engine refuses (a relative path); the others are fine.
    const link = new FakeLink();
    const warnings: string[] = [];
    const refusing: SampleResolver = (s) => (s.fileHash === hash(1) ? 'k.wav' : resolver(s));
    const session = smallSession();
    const p = new EngineProjector(link, refusing, (_level, text) => warnings.push(text));
    link.produce = () => p.produce();
    link.onRefused = (e, batch) => p.batchRefused(e, batch);
    p.setSession(session);
    const settle = async (): Promise<void> => {
      for (let i = 0; i < 6; i += 1) {
        link.frame();
        await Promise.resolve();
        await Promise.resolve();
      }
    };
    await settle();
    await p.check();
    await settle();

    // Everything but k is in the engine; k is listed as missing.
    const want = project(session, refusing).document;
    const withoutK = {
      tracks: want.tracks.map((t) => ({ id: t.id, clips: t.clips.filter((c) => c.id !== 'k') })),
      timeline: want.timeline,
    };
    expect(firstDifference(link.engine.document, withoutK)).toBeUndefined();
    expect(p.status().missing).toContain('k');
    expect(warnings.some((w) => w.includes('refused clip k'))).toBe(true);

    // An edit to another clip still reaches the engine, through a batch and a check.
    session.apply({ id: 'g2', author: 'm1', change: { type: 'clip.gain', clipId: 'b', gain: -9 } });
    p.sessionChanged();
    await settle();
    await p.check();
    await settle();
    const b = link.engine.document.tracks.flatMap((t) => t.clips).find((c) => c.id === 'b');
    expect(b?.gainDb).toBe(-9);
    expect(p.status().missing).toContain('k');
    // The app says which command it refused, so recovery goes in whole batches, never one by
    // one: the session's open, two refused tries, the rest, an edit and two checks.
    expect(link.engine.batches.length).toBeLessThanOrEqual(8);
    expect(warnings.filter((w) => w.includes('refused clip k'))).toHaveLength(1);
  });

  it('reports a clip refused again after the engine took it, and in another project', async () => {
    const { link, p, session, warnings } = projector();
    let refuseK = true;
    link.engine.refuse = (c) =>
      refuseK && (c.type === 'clipAdd' || c.type === 'clipSet') && c.args.id === 'k' ? 'no' : undefined;
    const settle = async (): Promise<void> => {
      for (let i = 0; i < 6; i += 1) {
        link.frame();
        await Promise.resolve();
        await Promise.resolve();
      }
    };
    const reports = (): number => warnings.filter((w) => w.includes('refused clip k')).length;
    await settle();
    await p.check();
    await settle();
    expect(reports()).toBe(1);

    // Put right: the engine takes it, and the next check sees it there.
    refuseK = false;
    await p.check();
    await settle();
    await p.check();
    expect(p.status().missing).not.toContain('k');

    // Refused again later: said again.
    refuseK = true;
    session.apply({ id: 'gk', author: 'm1', change: { type: 'clip.gain', clipId: 'k', gain: -3 } });
    p.sessionChanged();
    await settle();
    expect(reports()).toBe(2);

    // Another project with a clip k the engine refuses: said again there.
    p.setSession(smallSession());
    await settle();
    expect(reports()).toBe(3);
  });

  it('tries a refused clip again at the next check, since the refusal may not have been its fault', async () => {
    const { link, p, session } = projector();
    let refuseK = true;
    link.engine.refuse = (c) => (refuseK && c.type === 'clipAdd' && c.args.id === 'k' ? 'once' : undefined);
    const settle = async (): Promise<void> => {
      for (let i = 0; i < 6; i += 1) {
        link.frame();
        await Promise.resolve();
        await Promise.resolve();
      }
    };
    await settle();
    expect(p.status().missing).toContain('k');
    const engineClips = (): string[] => link.engine.document.tracks.flatMap((t) => t.clips.map((c) => c.id));
    expect(engineClips()).not.toContain('k');
    expect(engineClips()).toContain('b');

    refuseK = false;
    await p.check();
    await settle();
    expect(engineClips()).toContain('k');
    expect(firstDifference(link.engine.document, project(session, resolver).document)).toBeUndefined();
  });

  it('stops resending after batches keep being refused, until the next check', () => {
    const { p, warnings } = projector();
    for (let i = 0; i <= MAX_REFUSALS_IN_A_ROW; i += 1) p.batchRefused(new Error('no'));
    expect(warnings.at(-1)).toContain('in a row');
  });

  it('rebuilds the engine from the session, giving the same engine as the batches did', async () => {
    const session = Session.empty('p');
    const { link, p } = projector(session);
    randomEdits(session, new Random(7), 120, () => {
      p.sessionChanged();
      link.frame();
    });
    const incremental = link.engine.document;
    const result = await p.rebuild();
    link.frame();
    expect(result.commands).toBeGreaterThan(0);
    expect(link.engine.batches.at(-1)?.[0]?.type).toBe('engineReset');
    expect(firstDifference(link.engine.document, incremental)).toBeUndefined();
  });

  it('holds edits while a readback is on its way, and sends them after it', async () => {
    const { link, p, session } = projector();
    link.frame();
    const checking = p.check();
    session.apply({ id: 'mv2', author: 'm1', change: { type: 'clip.move', clipId: 'k', trackId: 'bass', start: 0 } });
    p.sessionChanged();
    link.frame();
    await checking;
    link.frame();
    expect(firstDifference(link.engine.document, project(session, resolver).document)).toBeUndefined();
  });

  it('lists as missing both clips without a sample here and clips whose file the engine could not read', async () => {
    const { link, p } = projector();
    link.engine.readable = (file) => file !== '${samples}/b.wav';
    link.frame();
    await p.check();
    expect(p.status().missing).toEqual(['b', 'x']);
  });

  it('tells engine batches from probes', () => {
    expect(holdsEngineCommands([{ type: 'probe', args: { id: 1 } }])).toBe(false);
    expect(holdsEngineCommands([{ type: 'clipRemove', args: { id: 'a' } }])).toBe(true);
  });
});
