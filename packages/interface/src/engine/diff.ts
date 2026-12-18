// SPDX-License-Identifier: GPL-3.0-or-later
//
// The smallest ordered list of engine commands that turns one engine document into
// another (#29, engine-projection finding 1).
//
// Used two ways:
// - after an edit, from the document last sent to the new projection;
// - to rebuild, from what the engine reports it holds, or from nothing, to the
//   projection. That is how the engine can be rebuilt from the model at any time.
//
// Order matters: a clip can only go onto a track that exists, and an id can only be
// used again once the old item is gone. The commands go:
//   0. the tempo and time signature, if they changed. They move no clip in the engine:
//      a tempo change moves clips in seconds, so step 4 sets every one of them, in the
//      same batch (engine-projection finding 9)
//   1. remove clips whose file changed (step 3 adds them again)
//   2. add and move tracks into the target order
//   3. add clips
//   4. set clips whose values changed, all their values at once (clipSet)
//   5. remove clips that are gone, except those on tracks about to go
//   6. remove tracks that are gone, with whatever is still on them
//
// New tracks all come in one batch, which matters because the engine's level meters
// allocate once on the audio thread for each batch that adds tracks (docs/realtime.md, E8).
//
// Pure.

import type { Command } from '@collabgod/bridge';
import { type EngineClip, type EngineDocument, emptyDocument, sameSource, sameTimeline, sameValues } from './document';

function clipsById(document: EngineDocument): Map<string, EngineClip> {
  const clips = new Map<string, EngineClip>();
  for (const track of document.tracks) for (const clip of track.clips) clips.set(clip.id, clip);
  return clips;
}

export function diff(from: EngineDocument, to: EngineDocument): Command[] {
  const commands: Command[] = [];
  const fromClips = clipsById(from);
  const toClips = clipsById(to);
  const toTrackIds = new Set(to.tracks.map((t) => t.id));
  const removedTracks = new Set(from.tracks.map((t) => t.id).filter((id) => !toTrackIds.has(id)));

  // 0. The tempo and time signature.
  if (!sameTimeline(from.timeline, to.timeline)) commands.push({ type: 'timelineSet', args: { ...to.timeline } });

  // 1. A clip whose file changed is removed here and added again in step 3.
  const readd = new Set<string>();
  for (const [id, before] of fromClips) {
    const after = toClips.get(id);
    if (after !== undefined && !sameSource(before, after)) {
      readd.add(id);
      commands.push({ type: 'clipRemove', args: { id } });
    }
  }

  // 2. Tracks into the target order. Tracks about to go are left where they are: only
  //    the order of the tracks that stay matters, and step 6 removes the others.
  const order = from.tracks.map((t) => t.id).filter((id) => !removedTracks.has(id));
  for (const [i, track] of to.tracks.entries()) {
    if (order[i] === track.id) continue;
    const after = i === 0 ? '' : (to.tracks[i - 1]?.id ?? '');
    const existing = order.indexOf(track.id);
    if (existing >= 0) {
      order.splice(existing, 1);
      commands.push({ type: 'trackMove', args: { id: track.id, after } });
    } else {
      commands.push({ type: 'trackAdd', args: { id: track.id, after } });
    }
    order.splice(i, 0, track.id);
  }

  // 3. New clips, and those removed in step 1.
  for (const [id, clip] of toClips) {
    if (fromClips.has(id) && !readd.has(id)) continue;
    commands.push({ type: 'clipAdd', args: { ...clip } });
  }

  // 4. Clips that moved or changed: every value at once, which the engine writes whole.
  for (const [id, after] of toClips) {
    const before = fromClips.get(id);
    if (before === undefined || readd.has(id) || sameValues(before, after)) continue;
    const { sampleHash: _hash, file: _file, ...values } = after;
    commands.push({ type: 'clipSet', args: values });
  }

  // 5. Clips that are gone, unless their track is going too.
  for (const [id, before] of fromClips) {
    if (!toClips.has(id) && !removedTracks.has(before.trackId)) commands.push({ type: 'clipRemove', args: { id } });
  }

  // 6. Tracks that are gone.
  for (const id of removedTracks) commands.push({ type: 'trackRemove', args: { id } });

  return commands;
}

/** Everything that rebuilds the engine from nothing: empty it (which puts back the default timeline), then send the whole document. */
export function rebuildCommands(to: EngineDocument, reason: string): Command[] {
  return [{ type: 'engineReset', args: { reason } }, ...diff(emptyDocument, to)];
}
