# Formatters and linters

The tools behind `npm run lint`, `npm run format` and `npm run lint:tidy` at the repository root (#21, ENG-4). You do not run anything in this folder yourself: the root scripts install these tools here on first use and run them over the whole repository.

| Tool | Checks | Settings |
| --- | --- | --- |
| [Prettier](https://prettier.io) | How the TypeScript, JavaScript, JSON, HTML, CSS and YAML are laid out | `.prettierrc.json` and `.prettierignore` at the root |
| [ESLint](https://eslint.org) with [typescript-eslint](https://typescript-eslint.io) | Bugs and unsafe code in `packages/` and `scripts/`, with the type-aware `strictTypeChecked` rules | `eslint.config.mjs` here; the root's `eslint.config.mjs` loads it |
| [clang-format](https://clang.llvm.org/docs/ClangFormat.html) 23, as WebAssembly ([`@wasm-fmt/clang-format`](https://github.com/wasm-fmt/clang-format)) | How the app's C++ is laid out (`app/src`) | `.clang-format` at the root |
| [clang-tidy](https://clang.llvm.org/extra/clang-tidy/) | Bugs, undefined behaviour and slow code in the app's C++ | `.clang-tidy` at the root |

Spikes are not checked: they are throwaway (AGENTS.md). Markdown is not formatted: its tables and line breaks are written by hand.

## Commands

All from the repository root.

| Command | What it does |
| --- | --- |
| `npm run lint` | Prettier, ESLint and clang-format. Reports and changes nothing. CI runs this on every push |
| `npm run format` | The same three, applying every fix they can. Read the changes before committing them |
| `npm run lint:tidy` | clang-tidy on the app's C++. Needs a build, or only a configured one, and clang-tidy installed. Skips files that passed and have not changed since; `npm run lint:tidy -- --no-cache` checks them all |

What `npm run format` cannot fix, ESLint and clang-tidy explain. If a rule is wrong for one line, turn it off for that line with a comment saying why: `// eslint-disable-next-line <rule>` or `// NOLINTNEXTLINE(<check>)`. If it is wrong for the whole project, change the settings file and say why there.

## Why a folder of its own

typescript-eslint reads the code through TypeScript's compiler API, and TypeScript 7, which the workspace uses to type check and build, has none: it is a native program. So ESLint gets TypeScript 6.0 here, from its own lockfile, and the root workspace keeps TypeScript 7. Both read the same `tsconfig.json` files. If typescript-eslint comes to support TypeScript 7, these tools can move into the root `package.json` and this folder can go.

Everything is pinned to an exact version in `package.json` and `package-lock.json` here, so every machine formats and lints the same way. clang-format runs as WebAssembly, so it needs no install and gives the same result on Windows, macOS and Linux. `scripts/lint.mjs` names the style file (`--style=file:.clang-format`): left to find it, the WebAssembly build does not on Windows, and silently formats in LLVM's style instead. The root `.gitattributes` keeps working copies in LF on every machine, as the formatters write them. Formatting rules change between clang-format versions, so move its pin only together with a `npm run format` of the whole app.

clang-tidy cannot run that way: it needs the compiler's view of each file, from the `compile_commands.json` that configuring the app writes, and the one header JUCE generates, which `npm run lint:tidy` makes itself. So it needs no compiled code: `npm run build`, or just `npm run build -w @collabgod/bridge -w @collabgod/interface` then `cmake -S . -B build`, is enough. CI uses clang-tidy 18 in its own `clang-tidy` job, on Linux, which configures and does not compile, so it runs beside the app builds instead of adding to one. Locally, any clang-tidy from 18 on should do. Install it with `brew install llvm` (macOS; it is then in `$(brew --prefix llvm)/bin`) or `apt install clang-tidy` (Linux), or point `CLANG_TIDY` at it. Windows builds use Visual Studio's generator by default, which writes no compile database, so there clang-tidy is left to CI. The Mac's Objective-C++ file is compiled only on a Mac, so CI's clang-tidy does not check it; `npm run lint:tidy` on a Mac does.

clang-tidy takes about a minute a file, since each includes all of JUCE and Tracktion Engine, so `npm run lint:tidy` remembers each file that passed, in `build/clang-tidy-cache`, and does not check it again until something it reads changes (#168). The key is the file's preprocessed source, with every header it includes, its comments, so a NOLINT counts, and its `#define` lines, which some checks read; its compile command; every `.clang-tidy` from the root down to its folder; and clang-tidy's version. Only passes are kept, so a failing file is checked, and its findings shown, every time. The preprocessing is the build's own compiler's, so only a clang build's files are cached: GCC takes the other side of an `#if __clang__`, so a change there would not change its output. A plain Linux build uses GCC, so it checks every file every time; configure with `CC=clang CXX=clang++` to cache. Entries unused for 14 days are deleted. CI keeps the cache from `main`, so a pull request checks only the files its own changes reach.

## Changing a tool's version

In this folder, `npm install --save-dev <name>@<version>`, then run `npm run lint` at the root, fix what it finds, and list the new version in `THIRD_PARTY.md`. A new tool must be GPLv3-compatible.
