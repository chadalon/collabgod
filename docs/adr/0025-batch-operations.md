# ADR-0025: A batch is one operation made of several changes, applied all or nothing

- **Status:** Proposed
- **Date:** 2026-12-08
- **Deciders:** Chad

## Context

Every change to a session is one operation, and undo takes back one operation at a time (ADR-0004, ADR-0014). Some things a person does are several changes: dropping a file below the last track makes a track and a clip on it, importing ten files makes ten clips, and dragging a clip below the last track makes a track and moves the clip onto it (#32). Made as separate operations they are separate undo steps, so undoing the drop takes away the clip and leaves an empty track behind, and a second undo is needed for the track. Chad asked for one undo step for each of these (PR #186).

Separate operations can also land half way. Between the `track.add` and its first `clip.add`, someone else's edit can be ordered by the relay, and if that edit removes the new track, the clips fail and the track stays removed: nobody asked for the result. The same can happen to an undo of several operations taken back one by one.

## Decision

A new kind of change, `batch`, holds a list of other changes and applies them in order as one operation with one id: all of them, or none. If any part has no effect, the parts already applied are taken back with their exact inverses, and the whole batch has no effect and reports the failing part's reason. Its inverse is a batch of the parts' inverses in reverse order, so undoing a batch is one undo step and, like any inverse, applies only if every part still applies: if someone else has changed anything the batch did, undoing it changes nothing, the replica skips it as an edit no longer in effect and says so, and undo goes on to the next older edit as it does for any other operation (ADR-0004).

A batch may not hold another batch, `member.add` or `member.unadd` (adding a member is not undoable, ADR-0014), and holds at least 1 and at most 10,000 changes (`MAX_BATCH_CHANGES`).

## Alternatives considered

- **`track.add` that carries the clips to put on the new track.** One operation and one undo step for the drop and the import, but it covers only those two: moving a clip to a new track, or any later gesture that makes several changes, would need its own compound operation each time, each with its own inverse to get exact.
- **Undo groups in the replica.** Separate operations sent together, with the history marking them as one step. Nothing is all or nothing: another person's edit can still land between them, and undoing the group is several operations that can half apply. Saving and loading the history would have to keep the groups too.
- **Leave it as separate steps.** What was there before; Chad asked for one step.

## Consequences

- The relay and the operation log see one operation, so a batch is ordered as a whole and nobody's edit lands inside it.
- A batch's inverse is checked part by part like any other inverse, so the inverse property test covers it: the random edits include batches of 1 to 4 changes, some of which do not apply.
- The project file's undo history (`docs/project-format.md`) can hold a batch as an inverse with no new format version: the history is checked when undo applies it, and a build that does not know batches would skip such an entry as an edit no longer in effect rather than apply it wrongly.
- An undo of a batch is all or nothing as well. If someone else moved one of the clips a person imported, undoing the import takes away none of them, and the person removes the others by hand. That was Chad's choice over taking back the parts nobody touched.
- The interface must say why an undo skipped a batch: it says so for any skipped edit.
- A batch is a new kind of change, so anything that looks at `change.type` (the interface's notices and selection after undo) handles it by looking at its parts.

## How we will know

Whether people find a skipped undo of a batch confusing, once two people edit together in Phase 2. If they do, the undo could take back the parts still in effect instead, which is a change to this rule and to ADR-0004's, not to the format.
