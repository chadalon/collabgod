# ADR-0022: A project file opens for anyone, and a non-member joins it by editing

- **Status:** Accepted
- **Date:** 2026-12-02 (accepted 2026-12-03)
- **Deciders:** Chad

## Context

A project file holds its member list and each member's verifier (ADR-0006, ADR-0017), and each install keeps, in its own data folder, which member it is in each project and that member's secret (#161). That raises a question when a file reaches someone it does not list: a friend sent the file, the same person on a second computer, or an install that lost its data folder and so no longer knows it is a member of its own projects.

An earlier proposal on #161 was to refuse such a file, so that membership could only be gained through admission (ADR-0007). Chad decided against it on 2026-11-27: sending a file to someone must never be hindered. Until now that decision was written only on #161 and #40. It shapes membership from here on, so it is recorded here.

## Decision

1. **A project file opens for anyone who has it.** Whether the install is one of its members does not matter to opening. Looking at it, playing it and closing it change nothing: the file is not marked as changed.
2. **A non-member joins by editing.** On the person's first edit the app first adds this install as a new member, with a new member id, a new secret and its verifier, exactly as for a new project, and then makes the edit as that member. Nobody else's member, authorship or verifier is touched. A new project gets its creator's member the same way, on its first edit or its first save, so a project started and closed untouched makes no member.
3. **Joining is not an undo step**, in an opened project or a new one. Undo never takes a person's own membership away (`member.add` has an inverse, `member.unadd`, which the app keeps out of the undo history).
4. **Admission (ADR-0007) is for live lobbies only.** It decides who may join a lobby the relay is running. It does not govern a file on someone's disk.
5. **An install that lost its data folder is in the same position for its own projects**: it opens them, and comes back as a new member on its first edit. The same goes for a membership table that cannot be read, which is moved aside first (`memberships.unreadable-<time>.json`) rather than written over, so its secrets can still be recovered by hand. The one exception is a table written by a newer version of the app: it is left where it is and never written over, so this install opens projects but cannot join one until that version runs again (`docs/project-format.md`, "This install's data").

## Alternatives considered

- **Refuse a file whose members do not include this install** (the earlier proposal on #161). It would make a member list mean "who may open this", but a file is a file: anyone who has it can read it with a text editor, so refusing protects nothing and only gets in the way of sending a song to a friend.
- **Open it read-only until the person asks to join.** One more step and one more state to explain, for no protection the file does not already lack. Joining silently on the first edit gives the same result.
- **Make the person who opens it a member as soon as it opens.** Then looking at a file would change it, and a file opened by mistake would gain a member. Waiting for an edit means only people who change something are recorded.
- **Reuse a member already in the file** (by name, or by asking the person which one they are). Nothing proves which member a person is without the secret, which only that member's install has. Choosing someone else's member would make their authorship and their undo history this person's.

## Consequences

- A member list records who has edited a copy of the project, not who may open it. Two copies edited apart by different people each gain their own members; bringing copies back together is #40.
- The same person on two computers, or after losing their data folder, appears as two members. Showing them as one is for accounts (#93) or for a later way to merge members; until then it is accepted.
- Saving a project as a new one gives it a new `projectId`, and this install keeps the same member and secret under both ids, so it stays the same member of the copy.
- A file gives away its member list, display names and verifiers to whoever it is sent to. What a sent file reveals is #73's.
- Who may enter a live lobby is still decided by admission. A person who received a file and edited it is a member of their copy; whether they may join the original's lobby is ADR-0007's question, answered when they try.
- `packages/interface/src/project.ts` holds the rule: it finds this install's member from its membership table (`findMembership`) and, if there is none, adds one (`newMember`, then `member.add`) before the first edit.

## How we will know

The page's tests (`packages/interface/test/project.test.ts`) open someone else's file and check it is not marked as changed, that the first edit adds a new member and touches nobody else, that undo never removes it, and that an install without its table comes back to its own project as a new member. If people find the extra members confusing once projects are shared, or #40 cannot bring copies together with them, this is revisited.
