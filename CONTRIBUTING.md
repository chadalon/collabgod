# Contributing

New here, or an AI agent starting a fresh session? Read [`AGENTS.md`](AGENTS.md) first. It says where the context lives and how to pick work.

This project is run in short iterations with a small backlog that is kept honest. The rules below exist so that the code stays clean while the product changes shape.

## Workflow

1. **Every change starts as an issue.** Pick one from the current milestone, or open one using a template.
2. **Branch from `main`**: `feat/123-short-name`, `fix/123-short-name`, `spike/123-short-name`, `docs/123-short-name`.
3. **Keep pull requests small.** One issue, one concern. A PR that needs a long description is usually two PRs.
4. **Open the PR early** as a draft. Link the issue with `Closes #123`.
5. **Sign the contributor agreement** if this is your first pull request. Everyone except Chad signs, maintainers included. See [Contributor agreement](#contributor-agreement).
6. **CI must pass.** A maintainer reads every pull request before merging it. Agents and outside contributors never merge.
7. **Squash merge.** The squash title follows [Conventional Commits](https://www.conventionalcommits.org): `feat(sync): order edits through the relay`.

## Review flow

How a pull request usually gets looked at, in roughly this order: an agent or a person writes it; the maintainer gives feedback; an agent reviews it; the maintainer tests by hand whatever is heard, seen or done on a real machine; and often an agent reads it once more before the maintainer merges.

This describes a habit so that a new session knows what the comments on a pull request are. It is not a checklist and not a rule. The maintainer skips, repeats or reorders any of it. Nothing checks it, no label records it, and CI does not depend on it. The only gates are the ones under [Workflow](#workflow): CI passes, and a maintainer merges.

For agents: never tell the maintainer that a step is missing, required or still owed, and never hold a pull request back because the habit was not followed. Asked whether something is ready, say what has been looked at and what has not, for example which commits came after the last review and what they change, and give your own view of the risk in that code. A further review is something to suggest on the strength of what changed, never because of where the pull request is in this list.

When several pull requests are open, the `pr-status` skill (`.claude/skills/pr-status/SKILL.md`) reads them and says where each stands and in what order they could move. It only reads, and its answer is advice.

## Issue types

| Label | Meaning |
| --- | --- |
| `type: epic` | A phase or theme. Holds a checklist of child issues. |
| `type: spike` | Time-boxed throwaway work that answers a question. The deliverable is a written finding, not shippable code. |
| `type: feature` | User-visible behaviour, tied to one or more requirement IDs. |
| `type: chore` | Tooling, CI, refactoring, dependencies. |
| `type: decision` | A choice that needs an answer and usually an ADR. |
| `type: research` | Reading, testing other products, legal or licensing checks. |
| `type: bug` | Something that worked and no longer does, or never matched its acceptance criteria. |
| `idea` | Parked. Not designed, not estimated, not scheduled. |
| `needs: local machine` | Depends on the maintainers' real hardware, plugins or sample libraries. Cannot be finished from a cloud session. |

Priority labels match [`docs/requirements.md`](docs/requirements.md): `priority: must`, `priority: should`, `priority: later`.

## Definition of done

A feature issue is done when:

- [ ] Its acceptance criteria are met and demonstrated in the PR.
- [ ] New logic has unit tests. Sync logic also has a property-based test for convergence.
- [ ] CI is green on Windows and macOS.
- [ ] No new warnings from the linters or static analysis: `npm run lint` passes, and clang-tidy in CI (`npm run lint:tidy` locally).
- [ ] User-visible behaviour is documented where a user would look for it.
- [ ] Any decision with lasting consequences has an ADR.

A spike is done when its question is answered in writing in the issue, with numbers where the question was about performance, and the related ADR is updated.

## Engineering rules

These are enforced in review and, where possible, in CI.

- **The session model has no dependencies on the interface or the audio engine.** It is a pure library that can run in a test, in the app, in the relay and in a browser.
- **Every edit is an operation.** State changes only by applying operations. There is no other way to mutate the session.
- **The audio thread never blocks.** No locks, no allocation, no file or network calls, no logging on the audio thread. Cross-thread communication uses lock-free queues.
- **A remote edit must never cause a dropout.**
- **Tests come with the change**, not after it.
- **Record decisions.** If a reviewer would ask "why is it like this?", the answer belongs in an ADR in `docs/adr`.
- **No copied code from other DAWs** unless its license is compatible and the origin is credited in the file and in `THIRD_PARTY.md`.

## Contributor agreement

The project is GPL-3.0-or-later. Everyone except Chad, who holds the rights the agreement grants, agrees to the [Contributor License Agreement](CLA.md) before their first contribution is merged. That includes anyone who later becomes a maintainer. You keep your copyright. The agreement lets the maintainer license your contribution under other terms, and promises that any release containing it is also available under a free and open-source license. [ADR-0012](docs/adr/0012-contributor-agreement.md) has the reasoning.

To agree, add your own line to [`CLA-SIGNATURES.md`](CLA-SIGNATURES.md) in your first pull request. You do this once. Before merging, Chad checks that the GitHub username on the line is the pull request's author; a line added by anyone else does not count.

An AI agent working for Chad does not sign: its work is Chad's contribution. An agent working for anyone else must not add a line; the person it works for adds their own.

## Sprints

Work is planned in two-week sprints. Phase milestones hold the scope; a sprint is the subset of the current phase the team commits to. The maintainers live in different cities and keep different hours, so every ceremony happens in writing on GitHub. There are no meetings.

### Cadence

A sprint starts on a Wednesday and ends on the Tuesday two weeks later. Wednesday is the changeover: the review and retro of the sprint that just ended, and the plan for the next one, are all written that day.

### The sprint issue

Each sprint has one issue, opened from the **Sprint** template and titled `Sprint 4: 2026-12-23 to 2027-01-05`. It holds all three ceremonies for that sprint, so the history of how the project was run is in one place per sprint.

1. **Planning**, when the sprint starts. Whoever opens the issue proposes what to commit to and a short stretch list, from the current phase's epic and in its order, sized against the time each maintainer has that sprint. The other maintainer agrees or asks for changes in a comment. The plan is settled when both have agreed, and the committed issues are then put in the sprint on the board. An agent can draft the plan when asked; a maintainer commits to it.
2. **Review**, when the sprint ends. For each committed issue: done, or not done and why. Done means merged and meeting the [definition of done](#definition-of-done). Anything that changes sound, visuals or the phase gate is demonstrated with a recording, a screenshot or the exact steps to try it, so the other maintainer can see it without a call. Unfinished issues go back to the backlog; they do not roll over automatically.
3. **Retro**, written with the review. What helped, what got in the way, and at most three changes to how the team works. Each change is made in the same week: an edit to this file or to `AGENTS.md`, or a new issue. A change nobody writes down is not made.

Close the sprint issue once the next one is open.

### Between the boundaries

There is no check-in in the middle of a sprint. The [project board](#the-project-board) is the status: each maintainer keeps their own cards current, and a blocker is written as a comment on the blocked issue, where the other maintainer sees it.

### The project board

The project board is a GitHub Project linked from the repository's **Projects** tab. Every open issue except parked `idea` issues is on it.

| Field | What it holds |
| --- | --- |
| Status | Todo, In progress, In review, Done. Closing an issue or merging its pull request moves it to Done. |
| Sprint | The two-week iteration an issue is committed to. Empty means backlog. |
| Size | S, M or L: under a day, two or three days, about a week of a maintainer's time, including review and checks on their own machines. An agent writes most of the code, so the size is mostly that. |
| Milestone | The phase, from the issue itself. |

The **Current sprint** view shows the sprint in progress by status. The **Backlog** view shows the current phase's issues that are not in a sprint, which is where planning starts. Maintainers keep the board; an agent working from a cloud session cannot edit it and leaves it alone.

## Architecture decision records

Copy `docs/adr/0000-template.md`, number it, and open a PR. Status moves from **Proposed** to **Accepted**, **Rejected** or **Superseded**. Accepted records are not edited afterwards; a new record supersedes them.
