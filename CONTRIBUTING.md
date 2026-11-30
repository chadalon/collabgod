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

Work is planned in two-week sprints. Phase milestones hold the scope; a sprint is the subset of the current phase the team commits to. Sprint planning picks issues, sprint review demonstrates them, and the retro produces at most three changes to how the team works.

## Architecture decision records

Copy `docs/adr/0000-template.md`, number it, and open a PR. Status moves from **Proposed** to **Accepted**, **Rejected** or **Superseded**. Accepted records are not edited afterwards; a new record supersedes them.
