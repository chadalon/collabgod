# Setting up a machine to work on CollabGod

How to go from a clean Windows or macOS machine to a built app with its tests passing, and what to do when that goes wrong. Where something is not settled or has not been tried, this guide says so. Where its figures were measured is at the [end](#where-these-figures-come-from).

Once you are set up, [`AGENTS.md`](../AGENTS.md#commands) has every command and [`CONTRIBUTING.md`](../CONTRIBUTING.md) the workflow.

> **What has been checked.** CI runs the build and test steps on GitHub's Windows and macOS images, which come with the compilers, CMake and Node. The install steps have not been walked through on a blank machine. On Windows, CI builds with Ninja; the Visual Studio generator this guide uses has built the app on Windows 11 with Visual Studio 2026, but CI does not check it. If a step is wrong or missing, fix it here.

## What you need

| | Windows | macOS |
| --- | --- | --- |
| System | Tested on Windows 11; no minimum decided yet (#145) | 13.5 or newer to build; 12 or newer to run |
| C++ compiler | Visual Studio 2022 or newer | Xcode 15 or newer |
| CMake | Comes with Visual Studio | 3.22 or newer |
| Node | 22 or newer | 22 or newer |
| Git | Git for Windows | Comes with the Xcode tools |
| Memory | 8 GB | 8 GB |
| Disk | About 2 GB | About 2 GB |

- **Windows version.** So far the app has run only on Windows 11 and on CI's Windows runner. The WebView2 runtime the interface uses comes with Windows 10 and 11.
- **macOS version.** Building needs a newer macOS than running does: see [Xcode and macOS 12](#xcode-and-macos-12). A Mac on macOS 11 can do neither today ([below](#npm-ci-fails-on-macos-11)).
- **Node.** Use the npm that comes with it. Older versions of Node are refused (`engine-strict` in `.npmrc`).
- **Memory.** The build picks how many files to compile at once from the machine's memory: 2 on 8 GB.
- **Network.** `npm ci` needs it, and so does the first configure, which fetches JUCE and Tracktion Engine (about 250 MB on disk) and, on Windows, the WebView2 SDK.

Nothing else is installed by hand. CMake fetches the C++ dependencies at the versions pinned in `cmake/Dependencies.cmake` and `cmake/WebView2.cmake`, and `npm run lint` installs the formatters and linters into `tools/lint` the first time it runs.

## Install the tools

The commands below are one way to install each tool, not a requirement. Any other way that puts these versions on the path works.

### Windows

1. Install **Visual Studio 2022 or newer** with the **Desktop development with C++** workload and its recommended components, which include CMake. This installs Visual Studio 2026:

   ```powershell
   winget install --id Microsoft.VisualStudio.Community --override "--wait --passive --add Microsoft.VisualStudio.Workload.NativeDesktop --includeRecommended"
   ```

   If Visual Studio is already installed, add the workload in the Visual Studio Installer instead.

2. Install **Git for Windows** and **Node 22 or newer**:

   ```powershell
   winget install --id Git.Git
   winget install --id OpenJS.NodeJS.LTS
   ```

3. Open the **Developer PowerShell for VS** and build from there: Visual Studio's CMake is on the path only in that shell (or the Developer Command Prompt). Check that each tool answers:

   ```powershell
   node --version
   cmake --version
   git --version
   ```

If you have also installed CMake yourself, the Developer PowerShell may use that one; `where.exe cmake` lists the one it uses first. It must know your Visual Studio: 4.2 or newer for Visual Studio 2026, 3.22 or newer for Visual Studio 2022. A CMake that finds no Visual Studio it knows falls back to NMake: configure then fails in a plain PowerShell, and in a Developer PowerShell it builds one file at a time, with no Visual Studio solution.

### macOS

1. Install **Xcode 15 or newer** from the App Store, or only its command line tools, which include Git:

   ```sh
   xcode-select --install
   ```

   If your Mac is on macOS 13 or older, read [Xcode and macOS 12](#xcode-and-macos-12) first.

2. Install **CMake 3.22 or newer** and **Node 22 or newer**, for example with [Homebrew](https://brew.sh):

   ```sh
   brew install cmake node
   ```

   This installs the newest Node. `node@22` works too, but Homebrew does not put it on the path by itself.

3. Check that each tool answers:

   ```sh
   node --version
   cmake --version
   git --version
   ```

## Build and test

From a terminal (on Windows, the Developer PowerShell if you use Visual Studio's CMake):

```sh
git clone https://github.com/chadalon/collabgod.git
cd collabgod
npm ci
npm run build
npm test
```

`npm ci` installs the TypeScript packages' pinned dependencies; run it again whenever `package-lock.json` changes. `npm run build` builds the TypeScript packages, then the app. `npm test` runs every test.

What to expect the first time:

- `npm run build` type checks and builds the TypeScript packages in seconds, then configures the app. **The first configure fetches JUCE and Tracktion Engine**, about 250 MB on disk, and takes a minute or two. Later configures take seconds.
- It then **compiles all of JUCE and Tracktion Engine, about 5 to 15 minutes** depending on the machine. It prints how many parallel jobs it chose from the machine's memory. After that, only what changed is compiled. Measured cold builds are under [Build times](#build-times).
- `npm test` runs the build scripts' tests, the TypeScript packages' tests and then the app's tests with `ctest`. The app's tests use simulated sound cards, so they need no audio device, and they open the app's window briefly for the bridge check.

Then run the app:

| | |
| --- | --- |
| Windows | `build\app\collabgod_artefacts\Release\CollabGod.exe` |
| macOS | `open build/app/collabgod_artefacts/Release/CollabGod.app`, or run `build/app/collabgod_artefacts/Release/CollabGod.app/Contents/MacOS/CollabGod` from a terminal to see its output |

**Ctrl+,** (**Cmd+,** on a Mac) opens the audio settings, where you choose the output device; **Ctrl+Shift+D** (**Cmd+Shift+D**) shows diagnostics. `--list-audio-devices` prints what the machine offers without opening anything, and `--help` lists the app's other options.

If you only work on the TypeScript packages, `npm run build:ts` and `npm run test:ts` need no C++ compiler, CMake or download.

## Day to day

- **After pulling**, run `npm ci` if `package-lock.json` changed, and `npm ci --prefix tools/lint` if `tools/lint/package-lock.json` changed: `npm run lint` installs its tools only when they are missing, so it would keep the old versions and pass where CI fails. Then run `npm run build`. It configures again every time, which takes seconds, so new source files and a moved JUCE or Tracktion Engine pin are picked up (unless you turned on `FETCHCONTENT_FULLY_DISCONNECTED`, [below](#the-first-build-takes-a-long-time-or-seems-stuck-downloading)).
- **A Debug build** goes in a folder of its own: `npm run build -- --config Debug --build-dir build-debug`, tested with `npm test -- --config Debug --build-dir build-debug`. On macOS and Linux the default generator builds one configuration per folder, so switching `build/` between Debug and Release compiles all of JUCE and Tracktion Engine again each time. A Debug build of the app reloads the interface's page when it changes; see [Working on the page](../packages/interface/README.md#working-on-the-page).
- **Before committing**, run `npm run format`, then `npm run lint` to see what is left. CI fails on anything `npm run lint` finds. clang-tidy runs in CI; `npm run lint:tidy` runs it locally on macOS, but not on Windows ([`tools/lint/README.md`](../tools/lint/README.md)).
- **In an IDE, or with `cmake --build`.** These build only the C++. After a change to `packages/bridge` or `packages/interface`, run `npm run build:ts` first: the app's CMake stops only when the bridge contract or the page is missing, not when it is out of date, so without it the app compiles against the old contract and ships the old page. On Windows, CMake's default generator is Visual Studio when CMake knows your version ([above](#windows)), so the `build` folder holds a Visual Studio solution. On macOS, configuring a separate folder with `-G Xcode` should give an Xcode project, but that has not been tried for the app.
- **Checking sound on your own machine.** `--edit-check` plays and edits a generated session on the output you chose and writes a report; see [Checking edits on a real machine](realtime.md#checking-edits-on-a-real-machine).

## Troubleshooting

### The compiler is killed, or the machine stalls or restarts

Memory, not the processor, limits a parallel build: some Tracktion Engine files need well over 1 GB each to compile, and a job can need over 3 GB. On a 7 GB Linux machine four jobs got the compiler killed; on an 8 GB MacBook four jobs made the machine stall and restart. Two jobs were fine on both.

`npm run build` picks the number from your memory, one job for every 3.5 GB (2 on 8 GB), and prints it. To choose fewer, for example while other programs need the memory:

```sh
npm run build -- --jobs 2
```

Setting `COLLABGOD_JOBS=2` does the same.

In PowerShell, quote the separator: `npm run build '--' --jobs 2` ([below](#powershell-drops----after-npm-run)).

### The first build takes a long time, or seems stuck downloading

That is expected once. The first configure fetches JUCE and Tracktion Engine, about 250 MB on disk together, plus the WebView2 SDK on Windows; the first build compiles both libraries, 5 to 15 minutes. Both are kept in `build/`, so later builds skip them. Deleting `build/` starts over.

Configure needs the network until it has downloaded everything once. After that, `cmake -S . -B build -DFETCHCONTENT_FULLY_DISCONNECTED=ON` configures without it. **The setting stays**: it is written into `build/CMakeCache.txt`, and every later configure, `npm run build` included, skips the fetch. When a pin moves, the build then keeps the old JUCE and Tracktion Engine without saying so. Turn it off again once you are online:

```sh
cmake -S . -B build -DFETCHCONTENT_FULLY_DISCONNECTED=OFF
```

A one-line change should rebuild in seconds. JUCE's link-time optimisation is off for that reason: with it, every relink took about 4 minutes; without it, 13 seconds. Leave `COLLABGOD_LTO` off unless you are making a release package.

### Build times

| Machine | Configure and download | Cold build |
| --- | --- | --- |
| Intel MacBook Pro (4 cores, 8 GB, macOS 13.7), 2 jobs | 2 min | 11 min 55 s |
| 2-core Linux machine in a cloud session | about 40 s | about 5 min |
| CI, `windows-latest`, 4 jobs | 80 s | 3 min 12 s |
| CI, `macos-latest`, 4 jobs | 75 s | 6 min 25 s |

These were measured on a spike that compiles the same two libraries; the app adds its own code on top. CI's whole app job on Windows, with no caches, took 10 min 4 s.

### Disk and download sizes

| | Size |
| --- | --- |
| JUCE, checked out | 130 MB |
| Tracktion Engine, checked out | 112 MB |
| Tracktion Engine, downloaded | about 40 MB |
| WebView2 SDK, Windows only | 9 MB |
| The app's `build` folder, Windows, Release | about 700 MB |
| A spike's sources and build | about 2 GB |

JUCE's download size, and the size of the app's `build` folder on macOS or with a Debug build, have not been measured.

### Xcode and macOS 12

Two different versions matter on a Mac: the macOS the app **runs** on, and the macOS you **build** on.

- **Running:** macOS 12.0 or newer. The app is built for 12.0 (`COLLABGOD_MACOS_MINIMUM` in the root `CMakeLists.txt`, the only place it is set), and `ctest` checks that the built program asks for exactly that.
- **Building:** macOS 13.5 or newer, because that is what Xcode 15 needs to run. Xcode 15.3 and later need macOS 14, so on macOS 13 the newest is 15.2. A Mac on macOS 12, or on 13.0 to 13.4, can run Xcode 14 and Apple clang 14 at most, and nobody has tried whether that builds the app.

**Xcode 15 is the version known to build the app for macOS 12.** Others:

- **Xcode 16 and newer** need macOS 14 or newer to run. CI builds with the newer Xcode on GitHub's `macos-latest` image and checks that the result asks for macOS 12.0. How long new Xcode versions will keep building for macOS 12 is not known (#145).
- **Xcode 14** has not been tried, and the maintainers do not expect to try it for a while. Until someone does, a Mac that cannot go past macOS 12 can run the app but not build it. If you try it, write the result here.

macOS 11 is an unsupported best effort. The app does not open there yet; that work is #226.

### macOS: `no matching constructor for initialization of 'ExportableUpdate'`, or `no matching function for call to 'construct_at'` for `ChannelMap::Entry`

These are Apple clang 15 (Xcode 15) errors: it lacks C++20's parenthesised aggregate initialisation, which Tracktion Engine used. Tracktion Engine has since fixed them, and `cmake/Dependencies.cmake` pins a commit with the fix, so a normal build should not show them.

If you see them:

- You may be building against your own Tracktion Engine checkout (`FETCHCONTENT_SOURCE_DIR_TRACKTION`) at an older commit. A local checkout is never patched; move it to the pinned commit.
- `FETCHCONTENT_FULLY_DISCONNECTED` may still be on in `build/CMakeCache.txt`, so the build kept a Tracktion Engine from before the pin moved. Turn it off ([above](#the-first-build-takes-a-long-time-or-seems-stuck-downloading)) and build again.
- Or a new pin, or new code, uses something else Apple clang 15 lacks. CI's `app-clang-15` job builds with open-source clang 15 as a stand-in, to catch this before it reaches a Mac, but it is only a stand-in. Report it on an issue, with the error.

### Configure prints `A patch no longer matches ...`

`cmake/TracktionPatches.cmake` and `cmake/JucePatches.cmake` patch the downloaded sources in place, in `build/_deps/tracktion-src` and `build/_deps/juce-src`, at configure time. The warning means configure did not find the text a patch replaces exactly once, and did not find its replacement either. There are three causes:

- **A change edited a patch without moving a pin.** The fetch leaves a tree that is already at the pinned commit alone, so your `build` folder still holds the old patched text, and the build compiles the old patch without saying so. Delete all of `build/` and build again. Deleting only the source folder in `build/_deps` is not enough: CMake still counts it as downloaded, and configure fails.
- **`FETCHCONTENT_FULLY_DISCONNECTED` is on**, so the build kept the sources from before a pin moved. Turn it off ([above](#the-first-build-takes-a-long-time-or-seems-stuck-downloading)).
- **Upstream changed the code a patch expects**, which should only happen in a change that moves a pin. Check whether upstream fixed it, and remove the patch if so; the comment on each patch says what it fixes and which test fails without it.

### New source files are not built

`npm run build` builds the TypeScript packages and configures before every build, so this should not happen with it. The app's source files are listed by name in `app/CMakeLists.txt`, so a change that adds one changes that file too, and a build started any other way normally configures again by itself. If a build from an IDE or from `cmake --build` still seems to miss new code, run `npm run build`. Configuring alone (`cmake -S . -B build`) picks up new C++ files, but not a changed bridge contract or page, which need `npm run build:ts`.

### Windows: the build cannot replace `CollabGod.exe`

Close the app first. Windows does not let the linker replace a program that is running.

### PowerShell drops `--` after `npm run`

Windows PowerShell drops an unquoted `--`, so npm takes the options after it as its own and the script runs without them: `npm run build -- --config Debug` gives a Release build. Quote it:

```powershell
npm run build '--' --config Debug
npm test '--' --config Debug
```

Command Prompt and Git Bash need no quotes.

### PowerShell does not expand `~`

Use `$HOME` instead: `"$HOME\sample-index.json"`, not `~\sample-index.json`.

### PowerShell gives the prompt back before the app has finished

The app is a windowed program, so PowerShell starts it and returns at once, and a test's output lands under the prompt. Pipe it to make PowerShell wait, then read the exit code:

```powershell
.\build\app\collabgod_artefacts\Release\CollabGod.exe --realtime-test | Out-Host
$LASTEXITCODE
```

`npm test` and `ctest` wait by themselves.

### `npm ci` fails on macOS 11

esbuild, which the workspace uses to build the page, needs macOS 12, so Node tooling does not install on macOS 11 (#142). Xcode 15 would not run there either. A Mac that cannot be updated past macOS 11 can only run a build made on another Mac, and today's build does not open on macOS 11 (#226). #142 describes a workaround that ran the sample spikes there; it is not a supported setup.

### `npm install` fails with `Cannot read properties of null (reading 'edgesOut')`

A bug in the npm 10 that comes with Node 22. Run `npx npm@11 install` to change the lockfile; `npm ci` with npm 10 reads the result fine. You only need `npm install` to add or change a dependency; otherwise use `npm ci`.

### `npm run lint` reports every file as changed on Windows

The repository asks for LF line endings in every working copy (`.gitattributes`), whatever `core.autocrlf` says, and the formatters write LF. A checkout with Windows line endings fails `npm run lint` until `npm run format` rewrites it.

## Linux

Linux is not a product platform, but the app builds and passes its tests there, which is how cloud sessions and CI's `app-clang-15` job work. A fresh Ubuntu machine needs JUCE's Linux packages first; the list is the `apt-get install` step of the `app-clang-15` job in `.github/workflows/ci.yml`. See [`AGENTS.md`](../AGENTS.md#the-products-build) for the compilers it has been checked with.

## Where these figures come from

For checking or updating a figure; you do not need these to set up a machine.

| What | Source |
| --- | --- |
| Memory per compile job, link times, build times, and which Xcode runs where | `spikes/engine-toolchain`, findings 6, 7 and 11 and its CI table |
| CI's 10 min 4 s Windows job, and why CI uses Ninja there | The comment above the `app` job in `.github/workflows/ci.yml` |
| Checked-out sizes | `spikes/engine-toolchain`, finding 4. ADR-0009 calls the 250 MB "downloads", but it is the size on disk |
| Tracktion Engine's download | `cmake/ShallowFetchCommit.cmake` |
| WebView2 SDK | `spikes/webview-ui` |
| The app's `build` folder on Windows | Measured in December 2026 on Windows 11 with Visual Studio 2026: 675 MB |
| Xcode 15 needs macOS 13.5; 15.3 needs macOS 14 | Apple's Xcode 15 release notes; Apple's developer forums |
| Visual Studio 2026 needs CMake 4.2 | Kitware's CMake 4.2 release notes |
| The Apple clang 15 fix | Tracktion/tracktion_engine#505, and `spikes/engine-toolchain`, finding 11 |
| esbuild on macOS 11 | #142 and `spikes/sample-transfer`'s two-homes results |
| PowerShell and `~` | `spikes/sample-index`'s README |
