# @collabgod/interface

The app's interface: TypeScript running in JUCE's web view (WebView2 on Windows, WKWebView on macOS), with the timeline drawn on a GPU canvas (ADR-0002). It talks to the app only through [`@collabgod/bridge`](../bridge).

It is the app shell (#26), which connects to the app, keeps engine frames coming, and shows the diagnostics panel and the audio settings (#27), the timeline (#31), drawn with WebGL2, the open project with its New, Open and Save commands (#161), and the engine projection (#29), which keeps what the engine plays the same as the session. The design system comes with #33. Adding and editing clips comes with #32.

| Command | What it does |
| --- | --- |
| `npm run build` | Bundle the page into `dist/`, which the app serves and copies beside itself when it builds |
| `npm run dev` | The same, rebuilding on every save |
| `npm test` | Unit tests, including the self-check against a fake app |
| `npm run typecheck` | Strict TypeScript check |

Run them from the repository root with `-w @collabgod/interface`, or use the root `npm run build` and `npm test`, which run every package.

## Working on the page

A development build of the app serves the page from this folder's `dist/` and reloads it when it changes. Debug builds are development builds; any build is one with `--dev`, or with `--ui-dir <folder>` to serve another folder.

```sh
npm run dev -w @collabgod/interface         # in one terminal: rebuild on every save
npm run build -- --config Debug             # once: a Debug build of everything
```

Then start the Debug app (`build/app/collabgod_artefacts/Debug/CollabGod`; on macOS add `.app/Contents/MacOS/CollabGod`, on Windows `.exe`). Every save rebuilds the page and the app reloads it. A change to the bridge contract needs `npm run build` again, because the app's C++ is generated from it.

A Release build serves the copy beside it, so it runs without the source tree.

## The timeline

`src/timeline/` draws the session (UX-2): track headers, lanes, clips with their names and waveforms, the grid, the ruler and the playhead. It reads a `SessionView` and never changes it; every change is an operation, made elsewhere (#32). The model has no feed of what changed yet (ADR-0014), so whoever applies an operation calls `timeline.sessionChanged()` and the clips are laid out again before the next frame.

| Input | What it does |
| --- | --- |
| Wheel, or two fingers on a trackpad | Pan. Shift+wheel pans across |
| Ctrl+wheel (Cmd+wheel on a Mac), or pinch | Zoom time about the pointer |
| Alt+wheel | Zoom track height about the pointer |
| Middle-button drag | Pan |
| Click on the ruler | Move the playhead there on the grid, playing or not; hold Shift to place it between grid lines. Sent when the button comes up, so a drag never moves the playhead |
| Drag on the ruler | Take hold of the moment pressed: it stays under the pointer, so dragging sideways pans, and dragging down zooms in about it and up zooms out, both at once. The first 6 px up or down do not zoom, so a sideways pan stays at its zoom. While it drags, the pointer is locked and hidden where the web view allows it, so the drag never meets the edge of the screen; where it does not, holding the pointer at an edge of the screen goes on zooming or panning that way. The self-check logs which this web view offers |
| Drag in the loop band, the strip along the bottom of the ruler | On an end of the loop: move that end. In the middle: move the loop, keeping its length. Elsewhere: draw a new loop. On the grid unless Shift is held; any edit turns the loop on |
| **Snap** button | Snapping to the grid on or off. The grid follows the zoom, from a 1/64 note to many bars, so a snap always lands on a line you can see |

Until #32 there is no way to add a clip.

**Missing samples.** A clip whose sample is not on this machine is drawn striped, with "missing" after its name, never left out (engine-projection finding 9). Until #32 can find the file behind a clip, every real clip is missing: nothing maps a sample's hash to a file here yet.

**Waveforms.** Each sample's peaks are a pyramid: the lowest and highest sample of every 256 frames, then each level half the one below, down to one peak for the whole file (`peaks.ts`). A pixel column reads at most three peaks from the level that fits it, so a waveform costs the same at any zoom. Pyramids are built in a Web Worker, never on the page's main thread (`peakWorker.ts`). `build.mjs` bundles the worker into the page as text and the page starts it from a blob URL, so it needs nothing served beside the page. If a worker cannot start, peaks are built on the main thread and the diagnostics say so; the self-check fails on that. `PeakCache` keeps pyramids by file hash, so a sample used by many clips is built once, and drops the least recently used beyond 64 MB, never one on screen. Where a pyramid comes from is a `PeakSource`. Today only the benchmark's made-up audio has one; #32 adds the app's, which reads the file.

**Drawing.** Three programs in `src/shaders.ts`: flat rectangles, clips and text. Clips are instances in timeline coordinates, ticks and track rows, uploaded when the session or a sample's peaks change. Pan and zoom change uniforms only, until the label or waveform texture overflows: then it is cleared, refilled with only the clips near the screen, and from then until another session is shown every pan or zoom lays the clips out again (`timeline/overflow.ts`). Every peak is a texel of one RG8 texture. Text is drawn once per distinct label into a texture with Canvas 2D, at the display's pixel ratio, and placed texel for texel. The grid, ruler, headers and playhead are a few hundred rectangles rebuilt every frame.

| File | What it holds |
| --- | --- |
| `timeline/timeline.ts` | `Timeline`: the state, input, and the order of a frame |
| `timeline/camera.ts`, `timeline/grid.ts` | Pan and zoom; bars, beats, the grid, ruler labels and snapping. Pure |
| `timeline/ruler.ts` | What a press on the ruler and its loop band does: seek, zoom, pan or loop edit. Pure |
| `timeline/layout.ts` | From the session and camera to the buffers the GPU draws. Pure |
| `timeline/renderer.ts` | WebGL2: buffers, the waveform and label textures, the draw passes |
| `timeline/peaks.ts`, `peakWorker.ts`, `peakCache.ts` | Peak pyramids, the worker that builds them, and the cache |
| `timeline/labels.ts`, `timeline/palette.ts` | The label texture; colours and sizes until the design system (#33) |
| `timeline/benchmark.ts`, `timeline/generated.ts` | The 60 fps benchmark and its made-up session and audio |
| `timeline/check.ts` | The self-check's drawing test |

### The 60 fps check

Open the diagnostics (**Ctrl+Shift+D**, **Cmd+Shift+D** on a Mac) and press **B**. The timeline shows a generated session of 1,000 clips on 16 tracks, 20 of them with missing samples, and runs five phases, 24 seconds in all. Leave the window alone and in front while it runs: a covered window draws nothing.

| Phase | What it does |
| --- | --- |
| `still` | Every clip on screen, the camera still |
| `pan` | Every clip on screen, panning to and fro |
| `zoom` | From every clip into two bars and back |
| `tracks` | Track height growing to four times and back |
| `relayout` | Every clip on screen, all laid out and uploaded again every frame: the worst case for edits |

The panel shows the result, with the GPU that drew it, and the app's log has it with its numbers as JSON. A phase holds 60 fps if it averages at least 57 frames a second and fewer than 1% of its frames take over 25 ms, the webview-ui spike's rule. Every timing is rounded to whole milliseconds before it is compared, because WebKit gives them that way (webview-ui finding 14). Each phase reports how many clips were on screen. The session stays on screen afterwards, to pan around in; **Esc** goes back.

The check is judged on the maintainers' machines, in WebView2 and WKWebView. `--bridge-check` runs a second a phase and logs it, but never fails on it: CI runners draw in software (#20).

In a browser, the built page with `#benchmark` at the end of its address shows the same session with nothing measured, which is handy for working on how it looks.

## The engine projection

`src/engine/` keeps the engine playing what the session says (#29, [ADR-0023](../../docs/adr/0023-engine-projection.md)). It is pure TypeScript: no browser or bridge calls of its own, so its tests run it against a fake engine.

| File | What it holds |
| --- | --- |
| `engine/document.ts` | `project`: the session as the engine should hold it, in seconds, decibels and a file on this machine for each sample. A clip whose sample is not here is left out and listed as missing |
| `engine/diff.ts` | `diff`: the engine commands that turn one document into another. With an empty starting point, it rebuilds the engine from the session |
| `engine/reference.ts` | What each command means, on documents. The app carries the same commands out on Tracktion; both run the examples in `app/test/projection` |
| `engine/projector.ts` | `EngineProjector`: sends the difference as each frame's batch goes, and checks the engine with a readback |

The shell (`src/shell.ts`) owns the projector, and the projector follows the open project as the timeline does: Open and New give it the new session, and an edit, undo or redo is projected with the next batch, not only at the next check (`test/shell.test.ts`). It starts following once the page has read back what the engine holds, so nothing is sent before that. While the benchmark's session is on screen, the engine keeps playing the open project, and both follow it again after. The projector is a producer on the command queue: however many changes a frame holds, the engine gets one diff in one batch. It reads the engine back when the page starts (a reload in development finds the engine holding the last page's session), every 5 seconds, and when the app refuses a batch, and sends whatever makes the engine match. The app says which command it refused. A clip refused twice in a row is left out and listed as missing, so it cannot hold back the rest, until the session changes it or the next check tries it again. The open project finds where its samples are on this machine (#161), but the engine is not given them until #32 makes clips playable, so every real clip is missing and only tracks reach the engine; the self-check projects a session of its own through the real bridge.

The examples in `app/test/projection` are shared with the app. `07-random-edits.json` is generated by `test/engine.test.ts`; after changing the projection, `UPDATE_EXAMPLES=1 npm test -w @collabgod/interface` writes it again.

## The transport

`src/transport.ts` is this person's transport (#30, [ADR-0024](../../docs/adr/0024-transport.md)): play, stop, the playhead, the loop range and the metronome. None of it is an operation or part of the session (ADR-0005, ADR-0013); only the tempo and time signature are, and the bar edits them as any other edit, so they can be undone.

| Control | Keys | What it does |
| --- | --- | --- |
| **Play** | Space, wherever the focus is except a text field | Play or stop. Play waits until the engine has settled after an audio change; stop holds the playhead where it was heard |
| **Loop** | L | The loop on or off. With no range yet, four bars from the bar the playhead is in. As in other DAWs, the playhead plays into the loop from before it and plays on from its end or later, and a seek goes where it is asked |
| **Click** | | The metronome, accenting the first beat of each bar |
| Tempo, time signature | | The project's one tempo (20 to 999) and time signature, as edits to the session |

`Transport` keeps what the person asked for in ticks and sends it as commands in the frame's batch, so a seek or play reaches the engine within a display frame. When the tempo changes, the projector moves every clip in one batch with `timelineSet`, and the transport adds the playhead and the loop at their new places in seconds to the same batch (`test/transport.test.ts`). The engine reports the transport in every frame, at the position being heard; `PlayheadClock` moves the playhead on from that position and the frame's timestamp, never by counting frames, eases in small differences and jumps on a seek. Opening or starting a project stops the transport at the start, with no loop; the metronome stays as the person left it.

## Projects

`src/project.ts` holds the open project (#161): a `ProjectController` owns the session (a `Replica`, with every operation confirmed at once while working alone) and carries out the toolbar's commands. The app moves the bytes and keeps this install's secrets; the page decides what a file means. Plain HTML until the design system (#33).

| Command | Keys | What it does |
| --- | --- | --- |
| **New** | Ctrl+N, Cmd+N | A new, empty project with a new random `projectId` (ADR-0017, decision 8) |
| **Open…** | Ctrl+O, Cmd+O | The system's open dialog, then `loadProject`. A file that will not open says why, in words, for each of its reasons; a damaged one with a backup beside it offers the backup |
| **Save** | Ctrl+S, Cmd+S | Saves to the file it came from, or asks where for a new project. The app keeps what it replaces as a backup (`docs/project-format.md`, "Writing") |
| **Save As…** | Ctrl+Shift+S, Cmd+Shift+S | Another copy of the **same** project somewhere else: the same `projectId` |
| **Save as New Project…** | | A copy that becomes a **different** project, with a new `projectId` (`asNewProject`), for another song or a template. This install stays the same member of it |
| Undo, redo | Ctrl+Z, Ctrl+Shift+Z or Ctrl+Y (Cmd on a Mac) | This member's own edits (SYN-5) |

New, Open and closing the window ask first when there are unsaved changes: save, do not save, or cancel. The app sends `closeRequested` when the window is closed with unsaved changes, and quits only when the page calls `quit`.

**Membership** ([ADR-0022](../../docs/adr/0022-project-file-opens-for-anyone.md)). On open the controller asks the app which of the project's members this install is (`findMembership`). A file whose members do not include it opens like any other and is not marked as changed by looking. Its first edit, and the first edit or save of a new project, first makes this install a member: a new member id and secret from the app (`newMember`), then `member.add` with the secret's verifier, a name from the system's user name and a colour no other member has. Joining is never an undo step.

**Samples.** On open each clip's sample is looked up in the install's sample location table (`SampleLocations` in `@collabgod/project`), checking each candidate with `statFiles`; entries the lookup forgot are written back. A sample not found leaves the project open and the clip missing. Until #32 the timeline still draws every real clip as missing, and until #29 nothing plays.

Everything the controller asks the person goes through `ProjectPrompts` (`src/prompts.ts` in the app, scripted answers in `test/project.test.ts`), and everything it needs from the app through `ProjectApp` (`bridgeProjectApp` over the bridge, files in memory in the tests).

## Diagnostics

**Ctrl+Shift+D** (**Cmd+Shift+D** on a Mac), or `--diagnostics` at start, opens a panel with:

- the bridge round trip (a ping to the app and back, once a second),
- how engine frames arrive, push or pull, and how many drawn frames had no new engine frame (**P** switches, to compare them; ADR-0016),
- how long a command takes to show in a frame,
- the engine commands sent, and in how many batches,
- the audio output: device, rate, block size, audio threads, whether the engine has settled, late audio callbacks (timed by the app itself, since CoreAudio counts none) and the dropouts the driver reports, if it counts them,
- the timeline: clips, tracks, missing samples, clips waiting for peaks, the page's work per frame, whether peaks are built in a worker, and the GPU drawing it (WKWebView names every GPU "Apple GPU"),
- the engine: the tracks and clips it was sent, clips missing here, commands and batches, how long Tracktion's graph rebuilds take, fades on edits, how often it was checked against the session and how often it had drifted,
- the last timeline benchmark (**B** runs it).

## Audio settings

**Ctrl+,** (**Cmd+,** on a Mac), or the Audio button, opens the audio settings (`src/audio.ts`): driver type, output device, sample rate, block size and audio threads. Every change is sent to the app at once with `chooseAudioOutput`; the app opens it, remembers it in its settings file, and answers with what is open. Picking a driver type always names a device: the one open now if that type has it, otherwise the type's devices in turn until one opens, since a type's default can be a driver with no hardware behind it. If the chosen device is unplugged the app plays through another one and sends `audioChanged`, and the panel goes on showing the chosen type and device, marked unplugged, with rate and block size locked, until it is back. A change made meanwhile (audio threads, say) starts from that choice, never from the fallback ([ADR-0018](../../docs/adr/0018-audio-output.md)). Plain HTML until the design system (#33) restyles it.

The page also sends these to the app every 30 seconds, which writes them to its log: `~/Library/Logs/CollabGod/CollabGod.log` on macOS, `%APPDATA%\CollabGod\CollabGod.log` on Windows.

## Must hold

- **Draw with WebGL2**, since WKWebView on the Intel Mac has no WebGPU, and test every shader in both web views, because WebKit refused one that Chromium accepted (`webview-ui` findings 2 and 3). Every program goes in `src/shaders.ts` and is built with `buildProgram` from `src/glsl.ts`; `test/shaders.test.ts` fails if GLSL appears anywhere else. The unit tests check each program's uniform precisions, and `CollabGod --bridge-check`, which CI runs on Windows and macOS, compiles and links each one in the real web view (#20).
- **Redraw the moment the size changes**, in the `ResizeObserver` callback, as `src/surface.ts` does (`webview-ui` finding 11).
- **Pan and zoom change uniforms, never clip data**, except after a texture has overflowed, as above. Clips are uploaded when the session or a sample's peaks change. The benchmark's `relayout` phase measures the cost of laying them all out every frame.
- **Build waveform peaks off the main thread**, in the peak worker. The self-check fails if no worker starts.
- **Draw a clip whose sample is missing**, as a placeholder; never leave it out (`engine-projection` finding 9). The self-check reads the pixels back.
- **Compare frame timings in whole milliseconds** (`webview-ui` finding 14). Any frame-rate check in CI is informational, never a gate (#20).
- **Animate from timestamps, never by counting frames**: the app's display refresh and the page's do not line up (`webview-ui` finding 6). `FrameFeed.hostTimeNowMs` gives the app's clock now.
- **Send engine commands only through `CommandQueue`**: at most one batch per display frame.
- **Change the transport only through `Transport`**, and keep it personal: never an operation, never in the session or the project file (ADR-0024).
- **Change what the engine plays only through the projector** (`src/engine/projector.ts`): never send a track or clip command yourself, and never change the session from a readback. The engine is a projection of the session, one way (ADR-0023).
- **Nothing but drawing may depend on the drawing loop.** A covered or minimised window stops `requestAnimationFrame`: on the Mac it stopped entirely in the #26 checks. Pulled engine frames stop with it (ADR-0016). Work that must go on while the window is out of sight, such as applying another member's edits, runs from the bridge's events and timers, never from frames. `CommandQueue` already sends after 100 ms when no frame comes.
- **The background colour is the contract's `backgroundColour`**, so the web view and the window match the page before it draws. `test/page.test.ts` checks `index.html`.
