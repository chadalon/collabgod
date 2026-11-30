# ADR-0019: Formatting, lint and static analysis

- **Status:** Proposed
- **Date:** 2026-11-30
- **Deciders:** Chad

## Context

ENG-4 asks for formatting, linting and static analysis enforced in CI, so that style and whole classes of bugs are settled by tools rather than in review (#21). The product has TypeScript in `packages/` and `scripts/`, and C++ in `app/src`, written in the style of JUCE and Tracktion Engine.

Two things constrain the choice. The workspace type checks with TypeScript 7, which is a native program with no compiler API, and typescript-eslint, the only way to lint TypeScript with type information in ESLint, needs that API (it supports TypeScript up to 6.0). And a formatter has to give the same result on every machine, or developers and CI disagree: clang-format's output changes between versions, and Windows, macOS and Linux each ship a different one, when they ship one at all.

## Decision

- **TypeScript and JavaScript:** Prettier for layout, ESLint with typescript-eslint's `strictTypeChecked` rules for bugs. They run from `tools/lint`, which has its own lockfile and TypeScript 6.0 for typescript-eslint, apart from the workspace. Tests may use `any`, non-null assertions and async fakes without `await`; product code may not.
- **C++:** clang-format 23, pinned in the same lockfile and run as WebAssembly (`@wasm-fmt/clang-format`), with JUCE's style. clang-tidy with the bug-finding groups (bugprone, cert, clang-analyzer, concurrency) and the performance, modernize, misc and readability groups, less the checks that fight JUCE's style; every finding is an error. It runs as clang-tidy 18 in a Linux CI job of its own, which configures the app without compiling it, so it runs beside the app builds.
- **Scope:** product code only. Spikes are throwaway, and Markdown is written by hand.
- **Commands:** `npm run lint` checks, `npm run format` fixes, `npm run lint:tidy` runs clang-tidy on a build. A rule is turned off for one line only, with a comment saying why.

## Alternatives considered

- **Lint TypeScript with oxlint and its TypeScript 7-based type-aware rules.** Fast and no second TypeScript, but the issue names ESLint, its type-aware rules were newer and fewer than typescript-eslint's, and a team that knows ESLint can read its configuration. Worth revisiting if the second TypeScript becomes a burden.
- **Use each machine's own clang-format.** No extra package, but versions differ between machines and CI, and Windows has none by default.
- **Run clang-tidy on every platform.** Windows builds with Visual Studio's generator, which writes no compile database, and macOS runners have no clang-tidy. The Linux job sees every platform-neutral file; only the Mac's `.mm` file and the Windows-only branches go unchecked in CI.
- **Lint the spikes too.** They answer a question and are thrown away; holding them to product rules costs more than it finds.

## Consequences

- The first run reformatted about 40 TypeScript files and 17 C++ files, and fixed what the linters found. Every later change is formatted by `npm run format`.
- Two copies of TypeScript, 7.0 in the workspace and 6.0 for the linter. They read the same `tsconfig.json` files; a syntax TypeScript 6 does not know would stop ESLint until typescript-eslint supports TypeScript 7, when `tools/lint` can join the root `package.json`.
- The `clang-tidy` job takes about five minutes: half a minute to configure, then about four for clang-tidy (14 files, each including JUCE and Tracktion Engine, on four cores). It adds nothing to the app jobs, which it runs beside. If it grows longer than they are, the next step is clang-tidy only on the files a pull request touched, and everything on `main`.
- Moving clang-format's pin means reformatting the app in the same pull request.

## How we will know

The `lint` job and the clang-tidy step fail pull requests that break the rules, and reviews stop discussing layout. If maintainers keep disabling the same check line by line, that check comes out of the settings.
