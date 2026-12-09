# ADR-0025: A batch is one operation made of several changes, applied all or nothing, and an undo stops at an edit it cannot take back

- **Status:** Proposed
- **Date:** 2026-12-08
- **Deciders:** Chad

## Context

Every change to a session is one operation, and undo takes back one operation at a time (ADR-0004, ADR-0014). Some things a person does are several changes: dropping a file below the last track makes a track and a clip on it, importing ten files makes ten clips, and dragging a clip below the last track makes a track and moves the clip onto it (#32). Made as separate operations they are separate undo steps, so undoing the drop takes away the clip and leaves an empty track behind, and a second undo is needed for the track. Chad asked for one undo step for each of these (PR #186).

Separate operations can also land half way. Between the `track.add` and its first `clip.add`, someone else's edit can be ordered by the relay, and if that edit removes the new track, the clips fail and the track stays removed: nobody asked for the result. The same can happen to an undo of several operations taken back one by one.

Until now, an undo that met an edit of this person's that was no longer in effect, because someone else had changed what it changed, skipped it and went on to their next older edit in the same press (ADR-0004). With batches that can be a whole import, Chad asked for the undo of a touched batch to do nothing and say why (PR #186).

## Decision

A new kind of change, `batch`, holds a list of other changes and applies them in order as one operation with one id: all of them, or none. If any part has no effect, the parts already applied are taken back with their exact inverses, and the whole batch has no effect and reports the failing part's reason. Its inverse is a batch of the parts' inverses in reverse order, so undoing a batch is one undo step and, like any inverse, applies only if every part still applies.

A batch may not hold another batch, `member.add` or `member.unadd` (adding a member is not undoable, ADR-0014), and holds at least 1 and at most 10,000 changes (`MAX_BATCH_CHANGES`).

**An undo stops at an edit it cannot take back.** When this person's newest step is no longer in effect, a batch or any single edit, the undo does nothing, in part or at all. The step is forgotten, and the interface says why. The next undo goes on to the step before it. Redo works the same. This amends ADR-0004, under which the same press went on to the older step.

## Alternatives considered

- **`track.add` that carries the clips to put on the new track.** One operation and one undo step for the drop and the import, but it covers only those two: moving a clip to a new track, or any later gesture that makes several changes, would need its own compound operation each time, each with its own inverse to get exact.
- **Undo groups in the replica.** Separate operations sent together, with the history marking them as one step. Nothing is all or nothing: another person's edit can still land between them, and undoing the group is several operations that can half apply. Saving and loading the history would have to keep the groups too.
- **Leave it as separate steps.** What was there before; Chad asked for one step.
- **An undo that meets a step it cannot take back goes on to the older one in the same press** (ADR-0004 as it was). Every press does something, so undo never seems stuck, and several overwritten steps take one press, not several. Against it: the press can undo something the person did not aim at, older, half forgotten or off screen, and a burst of presses can reach much further back than they expect. The notice comes only after the older step is undone. Single-person editors, every DAW among them, take back exactly the newest step on each press and never skip one, and that is what musicians will expect. Collaborative editors such as Google Docs and Figma undo only a person's own changes, as here, but mostly adapt the undo to the other person's change rather than refuse it, so they set no clear convention for this case. Stopping keeps one press to one step, can never quietly undo the wrong thing, and is what Chad chose.

## Consequences

- The relay and the operation log see one operation, so a batch is ordered as a whole and nobody's edit lands inside it.
- A batch's inverse is checked part by part like any other inverse, so the inverse property test covers it: the random edits include batches of 1 to 4 changes, some of which do not apply.
- The project file's undo history (`docs/project-format.md`) can hold a batch as an inverse with no new format version: the history is checked when undo applies it, and a build that does not know batches would skip such an entry as an edit no longer in effect rather than apply it wrongly.
- An undo of a batch is all or nothing as well. If someone else moved one of the clips a person imported, undoing the import takes away none of them, and the person removes the others by hand. That was Chad's choice over taking back the parts nobody touched.
- An undo or redo that meets a step no longer in effect does nothing, and the interface must say why, for a batch or any other edit. Pressing again goes on to the step before. A press that does nothing can look broken if the notice is missed, so the notice must be easy to see.
- A batch is a new kind of change, so anything that looks at `change.type` (the interface's notices and selection after undo) handles it by looking at its parts.

## How we will know

Whether people find an undo that stops confusing, once two people edit together in Phase 2: they miss the notice and think undo is broken, or they find the second press tiresome when several of their steps were overwritten. Either could move the rule back to going on in the same press, or let the undo of a batch take back the parts still in effect. Both are changes to this rule, not to the format.
