# Working on CollabGod

This file is for anyone starting cold: an AI agent in a new session, a different model, or a new human contributor. It tells you where the context lives, how to pick work, and which rules are easy to break. Keep it short and current. If you add a package, a command or a rule, update this file in the same pull request.

## Read these first

1. [`README.md`](README.md): what the product is and how a lobby works.
2. [`docs/requirements.md`](docs/requirements.md): the v1 requirements. Issues refer to their IDs.
3. [`docs/roadmap.md`](docs/roadmap.md): the six phases and the gate at the end of each.
4. [`docs/adr`](docs/adr): why things are the way they are. A record marked Proposed is not settled.
5. [`CONTRIBUTING.md`](CONTRIBUTING.md): workflow, issue types and the definition of done.
6. [`docs/development.md`](docs/development.md): setting up a Windows or macOS machine, and troubleshooting the build. Keep it current when a prerequisite, a build step or a known pitfall changes.

Do not rely on anything outside this repository. If you learned something a later contributor will need, put it in the repo: a finding on the issue, an ADR, or a doc.

## Where the project stands

The current phase is the earliest [milestone](../../milestones) that still has open issues. Its epic issue lists the work in order. The current sprint is the open issue titled `Sprint N: ...`; prefer its committed issues. How sprints run is in [`CONTRIBUTING.md`](CONTRIBUTING.md#sprints). Phases 0 and 1 are specified in detail. Later phases are deliberately coarse and get refined when they start, so do not build ahead of the current phase.

To see where the open pull requests stand and what order they should move in, use the `pr-status` skill (`.claude/skills/pr-status/SKILL.md`). It only reads, and its answer is advice: nothing about how a pull request gets reviewed is a rule beyond CI passing and a maintainer merging.

## Picking work

- Take one open issue from the current milestone. One issue, one pull request.
- Before starting, check that no open pull request or branch already covers it, then comment on the issue that you are starting.
- `type: decision` issues belong to the maintainer. Prepare the options if asked. Do not decide.
- `needs: local machine` means the work depends on the maintainers' real hardware, plugins or sample libraries. From a cloud session you can write the code and the steps to run it, but you cannot finish the issue. Say so in the pull request.
- `idea` issues are parked. Do not design or build them.
- If an issue is unclear, ask on the issue instead of guessing.

## Rules that are easy to break

- **The session model is pure.** No dependency on the interface, the audio engine or Node-only APIs. It must run in a test, in the app, in the relay and in a browser.
- **Every change to a session is an operation.** There is no other way to mutate state. Operations are deterministic, define what happens when their target is gone, and return an exact inverse. A new kind of operation without an exact inverse fails `packages/session`'s inverse property test. One thing a person does that needs several changes is one `batch` operation: one undo step, all or nothing (ADR-0025).
- **Undo is guarded by revisions, not values.** See ADR-0004, ADR-0014 and `packages/session`. Comparing values was tried in the spike and was wrong.
- **The audio thread never blocks.** No locks, allocation, waiting, file or network calls, logging or posted messages on it, in anything it calls. Messages go to and from it through `RealtimeQueue`, and anything a person moves live is smoothed there. The rules, the patterns and what Tracktion Engine itself does there are in [`docs/realtime.md`](docs/realtime.md); `app_realtime` fails on a break in the app's code or a new one in the engine's.
- **The transport is personal.** Play, the playhead, the loop and the metronome are never operations and never in the session or project file; only the tempo and time signature are. They reach the engine as commands in the frame's batch, and play goes through `EngineHost::whenSettled` (ADR-0026).
- **The engine plays a projection of the session, one way.** The page projects the session and sends the difference as engine commands, at most one batch a frame; the app's `EngineProjection` only carries them out and reads back. Nothing from the engine changes the session. A command that changes meaning changes both `packages/interface/src/engine/reference.ts` and `app/src/EngineProjection.cpp`, and the examples in `app/test/projection` that both run (ADR-0023).
- **Audio goes through `EngineHost`** (`app/src/EngineHost.h`, ADR-0018). It opens outputs only, keeps the one record of the person's choice, and says when the engine has settled. Anything that starts playback goes through `EngineHost::whenSettled`. A test never opens the machine's own sound card: it uses `SimulatedAudioDeviceType`.
- **A member is not a connection.** A person is a member saved in the project, with an opaque id the app makes. A dropped connection ends their presence, never their membership. Nothing in the protocol, the session format or the model may assume two people; the limit is a relay setting. See ADR-0006.
- **Samples are identified by content hash.** A local file path never goes into a session or over the network. Plugin files never leave a machine. The app hashes a file a person adds (`app/src/Samples.cpp`) exactly as the sample-index spike does; `--sample-test` fails if a hash differs from `app/test/samples/expected.json`.
- **A gesture on the timeline is one operation, made when it ends** (#32). While it moves, the timeline and the engine show a preview copy of the session (`packages/interface/src/editing.ts`), never the session itself.
- **The project file is a contract between versions.** Changing what it holds means a new format version, a migration and a new example file kept for good. See [`docs/project-format.md`](docs/project-format.md).
- **Spikes are throwaway.** Code under `spikes/` answers a question. Product code never imports from it.
- **Licensing.** The project is GPL-3.0-or-later. Do not copy code from other DAWs. A new dependency must be GPLv3-compatible and listed in `THIRD_PARTY.md` once that file exists. Everyone except Chad agrees to [`CLA.md`](CLA.md) by adding their own line to `CLA-SIGNATURES.md`, maintainers included; an agent never adds or edits a line there. Work you do for Chad is Chad's contribution and needs no line. Work you do for anyone else needs that person's own line.
- **Every shader lives in `packages/interface/src/shaders.ts`**, so CI compiles and links it in both WKWebView and WebView2 (#20). WebKit refuses shaders that Chromium accepts.
- **The timeline's pan and zoom never touch clip data, except after its label or waveform texture has overflowed in a session, when the layout follows the view; its waveform peaks are built in the peak worker, never on the page's main thread; and a clip whose sample is missing is drawn as a placeholder, never left out** (#31, ADR-0021). `--bridge-check` fails if the worker does not start or the placeholder is not drawn. The rest of the interface's rules are under "Must hold" in `packages/interface/README.md`.
- **CI runners have no sound card and no GPU.** A test that needs a sound card uses a simulated one, as the spikes do. A frame-rate or drawing-speed check in CI is informational, never a gate. See the tests section of `app/CMakeLists.txt`.
- **Formatting and lint are checked in CI** (#21, ADR-0019). Run `npm run format` before you commit, and `npm run lint` to see what is left. Do not turn a rule off to get green: fix the code, or disable the rule for one line with a comment saying why. clang-tidy runs in CI's `clang-tidy` job; locally it needs a configured build (`npm run lint:tidy`).
- **Decisions with lasting consequences get an ADR**, opened as Proposed.

## Commands

| Where | Command | What it does |
| --- | --- | --- |
| root | `npm ci` | Install the TypeScript packages' pinned dependencies (Node 22 or newer) |
| root | `npm run build` | Build everything: type check and build `packages/*`, then configure and build the app with CMake. First run downloads JUCE and Tracktion Engine and takes minutes. Picks parallel jobs from memory (2 on 8 GB); `-- --jobs N` or `COLLABGOD_JOBS=N` to change |
| root | `npm test` | Every test: the build scripts' own and the check that no product code imports a spike, every package's, then the app's with `ctest` (under `xvfb-run` on Linux). Build first |
| root | `npm run build:ts`, `npm run test:ts` | Only the TypeScript packages and build scripts; no C++ compiler needed |
| root | `npm run lint` | Check formatting (Prettier, clang-format) and lint (ESLint) without changing anything; installs the pinned tools into `tools/lint` on first use. CI runs it on every push |
| root | `npm run format` | Apply every fix Prettier, ESLint and clang-format can make |
| root | `npm run lint:tidy` | clang-tidy on the app's C++, from the build's `compile_commands.json`. Build or configure first; needs clang-tidy 18 or newer on the PATH or in `CLANG_TIDY`. Skips files that passed and have not changed since, in a build made with clang (`-- --no-cache` checks them all). Not on Windows (see `tools/lint/README.md`) |
| root | `npm run build:app`, `npm run test:app` | Only the app |
| root | `npm run build -- --config Debug` | A Debug build in `build/` (`Release` is the default); test it with `npm test -- --config Debug` |
| root | `npm test -w @collabgod/session` | Only the session model: unit, property, convergence and timing tests. `npm run typecheck -w @collabgod/session` checks it with no Node or browser types, so it stays pure |
| root | `FC_SCALE=40 npm test -w @collabgod/session` | The session model's property tests with 40 times as many random cases |
| root | `UPDATE_EXAMPLES=1 npm test -w @collabgod/interface` | Write the generated engine projection example, `app/test/projection/07-random-edits.json`, again after changing the projection; the test fails until it matches |
| root | `npm test -w @collabgod/project` | Only the project file: saving, loading, migrations, the example files, sample locations, and save-and-load of random sessions. `FC_SCALE=40` works here too |
| root | `npm run build -w @collabgod/bridge` | Generate the app's C++ side of the bridge contract into `packages/bridge/dist/cpp` (`npm run build` does this first) |
| root | `npm run dev -w @collabgod/interface` | Rebuild the interface's page on every save; a Debug build of the app, or any build with `--dev`, reloads it |
| root | `build/app/collabgod_artefacts/Release/CollabGod --bridge-check` | The app's path on Linux; on macOS it is inside the bundle, `build/app/collabgod_artefacts/Release/CollabGod.app/Contents/MacOS/CollabGod`, and on Windows `build\app\collabgod_artefacts\Release\CollabGod.exe`. Open the window and run every bridge message through the real web view, on simulated sound cards, then close it; exit 0 if it passed (`ctest` runs it). `--bridge-test` runs the app's contract tests without a window, `--audio-test` the audio output tests on simulated sound cards (devices chosen, remembered, unplugged and plugged in again), and `--project-file-test` the atomic save tests, with a writer killed while it saves, the backup of the last save, this install's membership table and the app's project functions, `--projection-test` the engine projection on Tracktion (the shared examples, fades on edits, fade curves, stopping inside a fade, loops with ACID tags or a tempo in their name played as they are, clips from files not read before, headroom), `--transport-test` the transport (play waiting for the engine to settle, seek, the loop, the metronome, tempo changes and play coming back after Tracktion stops it, ADR-0026), `--realtime-test` the audio thread's rules: the queue, the rule check, smoothing, and the engine at rest and through an edit storm (docs/realtime.md), and `--sample-test` reading audio files a person adds: their file and audio hashes against the sample-index spike's (`app/test/samples`), their format and peaks, and the sample functions through the bridge. `--help` lists the rest |
| root | `build/app/collabgod_artefacts/Release/CollabGod --edit-check` | On a person's own machine: play a generated session on the output chosen in the app, edit it while it plays, with and without busy CPUs, and write a report of late callbacks, dropouts, fades, rebuild times, clicks and missed reads to a folder in the home folder, with the engine bench. About 5 minutes; exit 0 if it passed. How to run it and what it checks: docs/realtime.md, "Checking edits on a real machine". `--simulated-audio` runs it here; ctest's `app_edit_check` runs a short one |
| root | `build/app/collabgod_artefacts/Release/CollabGod --list-audio-devices` | Print every driver type and its output devices without opening one. `--engine-bench` prints what an edit costs at 100, 1,000 and 5,000 clips, and what compressed and stretched clips cost to play; `--engine-bench --cold-files <folder>` instead plays the audio files in a folder the machine has not read yet, for a slow disk (docs/realtime.md, "Files not read before"); `--simulated-audio` runs the app on simulated sound cards, remembering nothing; `--audio-threads N` sets the audio threads for one run; `--realtime-stacks` logs where the audio thread broke a real-time rule, not only how often |
| `spikes/session-model` | `npm ci` | Install pinned dependencies (Node 22 or newer) |
| `spikes/session-model` | `npm test` | Unit, scenario and property tests |
| `spikes/session-model` | `npm run typecheck` | Strict TypeScript check |
| `spikes/session-model` | `FC_SCALE=40 npm test` | Property tests with 40 times as many random cases |
| `spikes/relay` | `npm ci` | Install pinned dependencies (Node 22 or newer) |
| `spikes/relay` | `npm test` | Relay tests over real sockets on this machine, including TLS where `openssl` is installed |
| `spikes/relay` | `npm run typecheck` | Strict TypeScript check |
| `spikes/relay` | `npm run relay -- serve` | Run a relay; `host` and `join` run the test between two locations (see its README) |
| `spikes/relay` | `deploy/gcloud.sh up` | Put the relay on a Google Cloud VM with TLS for tests between two locations; `update`, `status`, `logs` and `down` manage it (needs `gcloud` and a project; see its README). CI runs `shellcheck` on these scripts |
| `spikes/sample-index` | `npm ci` | Install pinned dependencies (Node 22 or newer) |
| `spikes/sample-index` | `npm test` | Hashing, scanning, rescans, near matches and overlap on generated files |
| `spikes/sample-index` | `npm run typecheck` | Strict TypeScript check |
| `spikes/sample-index` | `npm run samples -- scan <folder> --index <file>` | Index sample folders; `export`, `compare`, `near` and `generate` are in its README |
| `spikes/sample-transfer` | `npm ci` | Install pinned dependencies (Node 22 or newer). Run `npm ci` in `spikes/relay` too: this spike imports it |
| `spikes/sample-transfer` | `npm test` | Unit tests, and transfers through a real relay over sockets on this machine |
| `spikes/sample-transfer` | `npm run typecheck` | Strict TypeScript check |
| `spikes/sample-transfer` | `npm run transfer -- share` | `share` and `fetch` measure a transfer between two locations through a relay (see its README) |
| `spikes/plugin-inventory` | `cmake -S . -B build -DCMAKE_BUILD_TYPE=Release` | Configure; downloads pinned VST3 interface headers only (CMake 3.22 or newer, a C++20 compiler) |
| `spikes/plugin-inventory` | `cmake --build build --config Release --parallel` | Build `plugin_scan` and the fake test plugins, in seconds |
| `spikes/plugin-inventory` | `ctest --test-dir build -C Release --output-on-failure` | Scan fake plugins that crash, hang or misreport, each in its own process, and check the inventory |
| `spikes/plugin-inventory` | `build/plugin_scan scan --label NAME --out FILE` | Scan this machine's VST3 folders (`build/Release/plugin_scan.exe` on Windows; see its README) |
| `spikes/plugin-inventory/compare` | `npm ci`, `npm test`, `npm run typecheck` | Install, test and check the inventory comparison and identity rule (Node 22 or newer) |
| `spikes/plugin-inventory/compare` | `npm run inventory -- compare A.json B.json --out report.md` | Compare two machines' inventories; `summary A.json` checks one |
| `spikes/engine-toolchain` | `cmake -S . -B build -DCMAKE_BUILD_TYPE=Release` | Configure; downloads pinned JUCE and Tracktion Engine (CMake 3.22 or newer, a C++20 compiler) |
| `spikes/engine-toolchain` | `cmake --build build --config Release --parallel` | Build `engine_spike`. A cold build takes minutes; lower `--parallel` if the compiler runs out of memory |
| `spikes/engine-toolchain` | `ctest --test-dir build -C Release --output-on-failure` | Render a tone and a file offline and play them through a simulated sound card, checking both; also checks that a MIDI device change still stops playback (a known Tracktion behaviour, #101). Needs no audio device |
| `spikes/engine-projection` | `cmake -S . -B build -DCMAKE_BUILD_TYPE=Release` | Configure; same pinned JUCE and Tracktion Engine as `engine-toolchain`, whose `cmake/EngineDependencies.cmake` and `src/ToneCheck.cpp` it uses |
| `spikes/engine-projection` | `cmake --build build --config Release --parallel 2` | Build `engine_projection` |
| `spikes/engine-projection` | `ctest --test-dir build -C Release --output-on-failure` | Contract examples, edits during playback changing what plays, an edit storm watched by the click detector, and a rebuild while playing. Needs no audio device |
| `spikes/engine-projection/ts` | `npm ci` | Install pinned dependencies (Node 22 or newer). Imports `spikes/session-model/src`, which needs none |
| `spikes/engine-projection/ts` | `npm test` | Projection, diff and contract tests; with `ENGINE_PROJECTION_BIN` set to the built `engine_projection`, also end-to-end tests through Tracktion |
| `spikes/engine-projection/ts` | `npm run typecheck` | Strict TypeScript check |
| `spikes/engine-projection/ts` | `npm run dropout-check -- --bin <engine_projection>` | Edits the model 10 times a second while playing on the real device, and reports dropouts (see its README) |
| `spikes/webview-ui/ui` | `npm ci` | Install the page's pinned build and test tools (Node 22 or newer) |
| `spikes/webview-ui/ui` | `npm test` | Bridge contract, camera, scene, statistics and benchmark tests |
| `spikes/webview-ui/ui` | `npm run typecheck` | Strict TypeScript check |
| `spikes/webview-ui/ui` | `npm run build` | Bundle the page into `ui/dist`, which the app serves; run it before the app |
| `spikes/webview-ui` | `cmake -S . -B build -DCMAKE_BUILD_TYPE=Release` | Configure; same pinned JUCE and Tracktion Engine as `engine-toolchain` (`engine-toolchain/cmake/EngineDependencies.cmake`), plus the WebView2 SDK on Windows |
| `spikes/webview-ui` | `cmake --build build --config Release --parallel 2` | Build `webview_spike`. Two jobs on an 8 GB machine |
| `spikes/webview-ui` | `ctest --test-dir build -C Release --output-on-failure` | Self-test: page serving, bridge contract, engine settling, seek, looping, and resuming after a MIDI device change. Needs no window or audio device |
| `spikes/plugin-params` | `cmake -S . -B build-rules -DPLUGIN_PARAMS_CORE_ONLY=ON` then `cmake --build build-rules` and `ctest --test-dir build-rules` | The parameter and state sync rules alone, plain C++ with no JUCE: unit tests and random convergence of 2 to 4 members. About 15 seconds |
| `spikes/plugin-params` | `cmake -S . -B build -DCMAKE_BUILD_TYPE=Release` then `cmake --build build --config Release --parallel 2` | Configure and build the app and two versions of a test VST3; same pinned JUCE and Tracktion Engine as `engine-toolchain` |
| `spikes/plugin-params` | `ctest --test-dir build -C Release --output-on-failure` | The rules, then three members on this machine mirroring the test VST3 over TCP: sound, echoes, both people on one knob, automation, a member on version 2. Then its saved state (#13): hidden changes, hints, large states, silent presets, noise, settling, missing files, a version that refuses another's state; and the state probe on the test VST3. Needs no audio device; on Linux, a display (`xvfb-run`) |
| `spikes/plugin-params` | `build-rules/state_sync_tests --seeds 2000` | The state sync rules' random convergence with twenty times as many cases (the rules build also runs `state_sync_tests` in `ctest`) |
| `spikes/plugin-params` | `build/.../CollabGod Plugin Params Spike --probe-state <folder or .vst3>` | Measure real plugins' saved state, each in its own process; writes a Markdown report (see `README-STATE.md`) |

A new spike with tests gets its own job in `.github/workflows/spikes.yml`, added to the `needs` list of its `Spikes passed` job and to its checks, and its commands get rows in this table. Product jobs go in `.github/workflows/ci.yml` and in the `needs` list and checks of its `CI passed` job, the one check branch protection requires. Code that CI does not run is not protected by the required check. The `workspace` job runs every package's type check and tests, and the build scripts' tests, through `npm run build:ts` and `npm run test:ts` on every push; a new package in `packages/` is covered by it with no job of its own. The `lint` job runs `npm run lint` on every push, on Ubuntu only, since the pinned tools format the same everywhere. The `app` job builds and tests the app with `npm run build` and `npm run test:app` on Windows and macOS (the `workspace` job runs the TypeScript packages' tests), and `app-clang-15` builds and tests it on Linux with clang 15 as a stand-in for the Intel Mac's Apple clang 15 (see the comment above the job in `ci.yml`). The `clang-tidy` job runs beside them: it configures the app without compiling it, then runs `npm run lint:tidy`. All three run only when `app/`, `cmake/`, `CMakeLists.txt`, `.clang-tidy`, `scripts/`, `packages/bridge/`, `packages/interface/`, the root `package.json` or lockfile, or `ci.yml` changed. They restore the downloaded JUCE, Tracktion Engine and WebView2 sources from a cache, the app jobs a ccache compiler cache (Windows builds with Ninja so that it can have one), and `clang-tidy` the files that passed and have not changed since; only runs on `main` save them, so pull requests start from `main`'s caches. Each job on a typical product pull request should finish within 5 minutes with those caches (#168); the comments above the `app` and `clang-tidy` jobs say what was measured and what to try next. The `app-gcc` job builds and tests everything on Linux with Ubuntu's default GCC, with `npm run build` and `npm test` as a cloud session does, but only when `cmake/Dependencies.cmake`, `cmake/TracktionPatches.cmake` or `cmake/JucePatches.cmake` changed (a JUCE or Tracktion Engine pin or patch moved), on the Monday run and when CI is started by hand (#177): `app_realtime` matches the engine's known breaks by stack frame, GCC inlines differently from clang, and those frames move only with the engine, JUCE or Ubuntu's GCC. A change to the app's own code is covered by clang 15. It restores `app-clang-15`'s downloaded sources without saving them, and keeps a compiler cache of its own. `ci.yml` calls `spikes.yml`, and spike jobs run only when the `changes` job says something they use changed, since product code never imports a spike. A change to `ci.yml` runs none of them (#168): the quick spike jobs (the TypeScript spikes, the plugin inventory, the plugin parameter sync rules and the shell scripts) run when anything under `spikes/` or `spikes.yml` changed; the engine toolchain job when `spikes/engine-toolchain/` or `spikes.yml` changed; the web view and plugin parameter jobs when their own folder, `spikes/engine-toolchain/` (whose `cmake/EngineDependencies.cmake` they use) or `spikes.yml` changed; and the engine projection job when `spikes/engine-projection/`, `spikes/engine-toolchain/`, `spikes/session-model/src/` (whose model its end-to-end tests drive) or `spikes.yml` changed. Every job also runs on Mondays at 06:17 UTC, to catch a spike that stopped building as runners and actions changed, and when the CI workflow is started by hand from the Actions tab. A job that depends on files outside its own folder needs those paths in that check.

### The product's build

- The app is C++ in `app/`, built by the root `CMakeLists.txt`. Its dependencies are pinned in `cmake/Dependencies.cmake` (ADR-0009) and listed in `THIRD_PARTY.md`; change both together. The macOS minimum is set once, in the root `CMakeLists.txt`. CI's `app-clang-15` job is what fails if a Tracktion Engine or JUCE update stops building with Apple clang 15; move a pin only when it passes. Patches to Tracktion Engine live in `cmake/TracktionPatches.cmake` and to JUCE in `cmake/JucePatches.cmake`, each reported upstream; configure warns when one stops matching, and `--projection-test` fails if the resampler, graph player, clip reader, fade curve, edit hand-over, stop-inside-a-fade or missed-read patch stops working.
- On Linux the app builds and passes its tests with clang 15, which is what CI uses, and with GCC 13, Ubuntu's default compiler and what a plain `npm run build` picks in a cloud session (#174). CI builds with GCC only when an engine pin or patch moves, on the Monday run and when started by hand (the `app-gcc` job, #177), so a GCC-only failure can still first show up in a cloud session after Ubuntu's GCC changes. If `app_realtime` fails there on code you did not change, it is most likely a known engine break seen from a different frame: see "When it fails" in `docs/realtime.md`. A fresh Ubuntu machine needs JUCE's Linux packages first; the list is the `apt-get install` step of the `app-clang-15` job in `.github/workflows/ci.yml`.
- The app replaces `malloc`, the pthread locks and a few other C library functions on Linux, and `operator new` and `delete` everywhere, for the audio thread's rule check (`app/src/RealtimeHooks.cpp`, docs/realtime.md). Configure with `-DCOLLABGOD_REALTIME_CHECKS=OFF` for AddressSanitizer or anything else that replaces `malloc` itself.
- The app is built from two TypeScript packages, so the C++ build needs the TypeScript build first; `npm run build` and `npm run build -- --only app` do that. `packages/bridge` defines every message between the page and the app once and generates the app's C++ side (ADR-0015); change a message there, never in generated code. `packages/interface` is the page, which the app copies beside itself.
- The TypeScript packages are one npm workspace, `packages/*`, with one lockfile at the root. Build and test tools (TypeScript, Vitest, esbuild) are pinned once in the root `package.json`; a package lists only what it needs at run time. Every version is exact: `.npmrc` sets `save-exact`.
- In Windows PowerShell, quote the `--` that passes options to a script (`npm run build '--' --config Debug`), and pipe the app to `Out-Host` to wait for it and see its output. Why, and what to do when `npm install` fails with `edgesOut`, is under [Troubleshooting in `docs/development.md`](docs/development.md#troubleshooting).
- The formatters and linters are pinned in `tools/lint`, with their own lockfile and outside the workspace, because typescript-eslint needs TypeScript 6's compiler API and the workspace uses TypeScript 7 (`tools/lint/README.md`). Their settings are at the root: `.prettierrc.json`, `.prettierignore`, `eslint.config.mjs` (which loads `tools/lint/eslint.config.mjs`), `.clang-format` and `.clang-tidy`.
- Spikes keep their own lockfiles and are not in the workspace. The product never imports from `spikes/`; `npm test` fails if it does.

## Git and pull requests

- Never push to `main`. Branch as `feat/123-name`, `fix/123-name`, `spike/123-name`, `docs/123-name` or `chore/123-name`.
- Stage files by name. Do not use `git add -A` or `git add .`; that is how a generated test report was once committed by mistake.
- Never commit generated output, dependencies, secrets or local paths.
- Do not rewrite history on a branch someone else may have pulled.
- Commit and pull request titles follow Conventional Commits: `feat(sync): order edits through the relay`.
- Write `Closes #123` only if every acceptance criterion on the issue is met. Otherwise write `Refs #123` and list what is left.
- Use the pull request template. Under "How it was tested", say exactly what you ran and what you could not check. Do not claim a check you did not run.
- Do not merge. A maintainer reads and merges every pull request.
- Do not change repository settings, milestones or label meanings, and do not close an issue whose acceptance criteria are not all met.

## What an agent cannot verify

You cannot hear audio, see the interface on a real display, or run third-party plugins. For any change that affects sound, visuals or plugin behaviour, list the manual checks a person should do in the pull request, and do not describe the change as verified.

## Definition of done

See [`CONTRIBUTING.md`](CONTRIBUTING.md#definition-of-done). In short: acceptance criteria met and shown, tests with the change, CI green, no new warnings, docs and ADRs updated.
