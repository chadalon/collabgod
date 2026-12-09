// SPDX-License-Identifier: GPL-3.0-or-later

import { canonical, type Change, type Operation, opIdSource, Replica, Sequencer, Session } from '@collabgod/session';
import { type LoadResult, type Project, projectOf } from '../src';

export { runs } from '../../session/test/helpers';

/** A well-formed SHA-256 text for test number `n`. */
export const hash = (n: number): string => n.toString(16).padStart(64, '0');

/** One person working alone, as the app does before any lobby: every edit is ordered at once. */
/** The project the small example belongs to. */
export const SMALL = 'p-0123456789abcdef0123456789abcdef';

export function solo(author = 'chad', run = 'run1', projectId = SMALL) {
  const me = new Replica({ author, nextOpId: opIdSource(`${author}:${run}:`), session: Session.empty(projectId) });
  const order = new Sequencer();
  const send = (operations: readonly Operation[]): void => {
    for (const operation of operations) send(me.receive(order.next(operation)).send);
  };
  const edit = (change: Change): void => {
    const result = me.submit(change);
    if (!result.applied) throw new Error(`${change.type} did not apply: ${result.reason}`);
    send(result.send);
  };
  return { me, edit, send };
}

/** A small project: a member, two tracks, three clips (one with an audio hash), a few edits and an undo. */
export function smallProject(): Project {
  const { me, edit, send } = solo();
  edit({
    type: 'member.add',
    member: { id: 'chad', name: 'Chad', colour: '#ff8800', verifier: { scheme: 'sha256', value: hash(0x5ec) } },
  });
  edit({ type: 'tempo.set', tempo: 92.5 });
  edit({ type: 'timeSignature.set', timeSignature: { numerator: 7, denominator: 8 } });
  edit({ type: 'track.add', track: { id: 't1', name: 'Drums', position: 'i' } });
  edit({ type: 'track.add', track: { id: 't2', name: 'Bass', position: 'r' } });
  const clip = (id: string, trackId: string, start: number, length: number, n: number, name: string) =>
    edit({
      type: 'clip.add',
      clip: {
        id,
        trackId,
        start,
        length,
        offset: 0,
        gain: 0,
        fadeIn: 0,
        fadeOut: 0,
        fadeInCurve: 0,
        fadeOutCurve: 0,
        sample: n === 3 ? { fileHash: hash(n), audioHash: hash(33), name } : { fileHash: hash(n), name },
      },
    });
  clip('k1', 't1', 0, 960, 1, 'kick.wav');
  clip('k2', 't1', 1920, 960, 2, 'snare.wav');
  clip('k3', 't2', 0, 3840, 3, 'sub.aif');
  edit({ type: 'clip.trim', clipId: 'k3', from: 0.25 });
  edit({ type: 'clip.gain', clipId: 'k2', gain: -4.5 });
  const undone = me.undo();
  if (undone.applied) send(undone.send);
  return projectOf(me);
}

/**
 * The small project and then some fades with curves (#198): one clip with a curve on each fade,
 * another split through a curved fade out, and the split undone, so the history holds a split's
 * inverse too. The example of format version 2.
 */
export function curvedProject(): Project {
  const { me, edit, send } = solo();
  edit({
    type: 'member.add',
    member: { id: 'chad', name: 'Chad', colour: '#ff8800', verifier: { scheme: 'sha256', value: hash(0x5ec) } },
  });
  edit({ type: 'track.add', track: { id: 't1', name: 'Drums', position: 'i' } });
  for (const [id, start] of [
    ['k1', 0],
    ['k2', 1920],
  ] as const) {
    edit({
      type: 'clip.add',
      clip: {
        id,
        trackId: 't1',
        start,
        length: 1920,
        offset: 0,
        gain: 0,
        fadeIn: 0,
        fadeOut: 0,
        fadeInCurve: 0,
        fadeOutCurve: 0,
        sample: { fileHash: hash(1), name: 'kick.wav' },
      },
    });
  }
  edit({ type: 'clip.fade', clipId: 'k1', fadeIn: 240, fadeOut: 480, fadeInCurve: 0.5, fadeOutCurve: -0.25 });
  edit({ type: 'clip.fade', clipId: 'k2', fadeIn: 0, fadeOut: 960, fadeOutCurve: 1 });
  edit({ type: 'clip.split', clipId: 'k2', newClipId: 'k3', at: 1200 });
  edit({ type: 'clip.fade', clipId: 'k1', fadeIn: 240, fadeOut: 480, fadeInCurve: -1 });
  const undone = me.undo();
  if (undone.applied) send(undone.send);
  return projectOf(me);
}

/**
 * A current file written as version 1 would have held it: every fade curve taken out. Only for a
 * project whose curves are all linear and were never set on their own, which version 1 could hold.
 */
export function asVersion1(text: string): string {
  const strip = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(strip);
    if (typeof value !== 'object' || value === null) return value;
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => key !== 'fadeInCurve' && key !== 'fadeOutCurve')
        .map(([key, item]) => [key, strip(item)]),
    );
  };
  return JSON.stringify({ ...(strip(JSON.parse(text)) as object), version: 1 });
}

/**
 * Model state as `stateOf` or `canonical` give it, with the revision and author of every fade
 * curve made empty: what a version 1 file's linear fades get when it is migrated.
 */
export const withCurvesUnwritten = (state: string): string =>
  // Quotes may be escaped, once, where the state holds the session as JSON text.
  state.replace(/(\\?)"(fadeInCurve|fadeOutCurve)\1":\1"[^"\\]*\1"/g, '$1"$2$1":$1"$1"');

export function loaded(result: LoadResult): Project {
  if (!result.ok) throw new Error(`did not load: ${result.error.kind}: ${result.error.detail}`);
  return result.project;
}

/** The model state a project holds, as text: the session with revisions and authors, its seq, and the history. */
export function stateOf(project: Project): string {
  return JSON.stringify({
    session: canonical(Session.fromSnapshot(project.session)),
    seq: project.seq,
    history: project.history ?? null,
  });
}
