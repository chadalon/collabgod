# @collabgod/interface

The app's interface: TypeScript running in JUCE's web view (WebView2 on Windows, WKWebView on macOS), with the timeline drawn on a GPU canvas (ADR-0002). It talks to the app only through [`@collabgod/bridge`](../bridge).

It is the app shell (#26), which connects to the app, keeps engine frames coming, and shows the diagnostics panel and the audio settings (#27), the timeline (#31), drawn with WebGL2, the open project with its New, Open and Save commands (#161), the engine projection (#29), which keeps what the engine plays the same as the session, adding and editing audio clips (#32), and the look of all of it, design system v0 in Signal Ink (#33, [ADR-0028](../../docs/adr/0028-design-system-signal.md)).

| Command | What it does |
| --- | --- |
| `npm run build` | Bundle the page into `dist/`, which the app serves and copies beside itself when it builds; then build the gallery into `gallery/dist`, so CI builds it too |
| `npm run dev` | The same, rebuilding on every save |
| `npm test` | Unit tests, including the self-check against a fake app |
| `npm run typecheck` | Strict TypeScript check |
| `npm run gallery` | Build the gallery of live examples into `gallery/dist` and serve it to a browser (see [The look](#the-look)) |

Run them from the repository root with `-w @collabgod/interface`, or use the root `npm run build` and `npm test`, which run every package.

## Working on the page

A development build of the app serves the page from this folder's `dist/` and reloads it when it changes. Debug builds are development builds; any build is one with `--dev`, or with `--ui-dir <folder>` to serve another folder.

```sh
npm run dev -w @collabgod/interface         # in one terminal: rebuild on every save
npm run build -- --config Debug             # once: a Debug build of everything
```

Then start the Debug app (`build/app/collabgod_artefacts/Debug/CollabGod`; on macOS add `.app/Contents/MacOS/CollabGod`, on Windows `.exe`). Every save rebuilds the page and the app reloads it. A change to the bridge contract needs `npm run build` again, because the app's C++ is generated from it.

A Release build serves the copy beside it, so it runs without the source tree.

## The look

The page is design system v0, Signal Ink (#33, [ADR-0028](../../docs/adr/0028-design-system-signal.md)). Its tokens and themes are [`@collabgod/design`](../design), which has its own README.

| File | What it holds |
| --- | --- |
| `dist/theme.css` | Written by `build.mjs`: the bundled fonts' `@font-face` rules ([ADR-0029](../../docs/adr/0029-bundled-fonts.md)), then Ink's custom properties. Generated; never edit it |
| `dist/fonts/` | Manrope and JetBrains Mono, Latin and Latin Extended, with each family's licence, copied from the pinned font packages |
| `src/app.css` | Every component's style: buttons, the transport bar, the project menu, the position readout, fields, the audio panel, the prompt dialog, the notice, the diagnostics and the no-WebGL message. Reads only tokens; copied to `dist/app.css` |
| `index.html` | The page: the first-paint background, then `theme.css` and `app.css`, the icons as an inline SVG sprite, and the transport bar |
| `src/fieldDrag.ts` | Dragging the tempo and the beats in a bar up or down to change them, one edit when the button comes up |
| `src/toolbar.ts` | Fitting the transport bar to the window (full, then labels hidden, then wrapped onto more lines, so it never covers the ruler), the project menu, and shortcut hints written for the platform |
| `src/timeline/palette.ts` | `createPalette(theme)`: the timeline's colours as RGBA, sizes, clip geometry, shader parameters and font strings |

Tab reaches every control, buttons included, in both web views. WebKit on the Mac reaches buttons and other form controls by Tab only with the system's Keyboard navigation (full keyboard access) on, or with the web view's `tabFocusesLinks` preference, which the app sets (`letTabReachEveryControl` in `app/src/WebViewFocus_mac.mm`); WebView2 always reaches them. It adds Tab stops and never removes one. With Keyboard navigation off, Option+Tab then skips buttons, as with Safari's "Press Tab to highlight each item". In a browser, the browser's own setting applies.

The focus ring is carried in a `--ring` custom property, so a component adds it to its own shadows rather than lose it to them. The prompt dialog draws its own scrim inside the dialog, since `::backdrop` does not inherit custom properties in older web views. Without `<dialog>` (WebKit before 15.4) the questions still show, take the focus and close on Escape (`src/prompts.ts`).

**The gallery** (`gallery/`) is the live examples: every token of each theme with its contrast, the type scale, spacing, radius and motion; the real components with the real CSS, in every state; real `Timeline` instances drawing a sample session with every clip state, the playhead and the loop; a switch between Ink, Velvet and Daylight that swaps the custom properties and the timeline's palette at run time; and the presence colour table (ADR-0030). It needs no app. `npm run gallery -w @collabgod/interface` serves it to a browser; `CollabGod --ui-dir packages/interface/gallery/dist` opens it in the app's real web view. It is built to `gallery/dist`, outside `dist/`, so it never ships with the app.

The self-check (`--bridge-check`) loads each bundled font and checks the presence golden values (`@collabgod/design`) in the real web view, besides the shaders, the timeline's pixels and the background.

## The timeline

`src/timeline/` draws the session (UX-2): track headers, lanes, clips with their names and waveforms, the grid, the ruler and the playhead. It reads a `SessionView` and never changes it; every change is an operation, made by the clip editor (see [Editing clips](#editing-clips)). The model has no feed of what changed yet (ADR-0014), so whoever applies an operation calls `timeline.sessionChanged()` and the clips are laid out again before the next frame.

| Input | What it does |
| --- | --- |
| Wheel, or two fingers on a trackpad | Pan. Shift+wheel pans across |
| Ctrl+wheel (Cmd+wheel on a Mac), or pinch | Zoom time about the pointer |
| Alt+wheel | Zoom track height about the pointer |
| Middle-button drag | Pan |
| Click on the ruler | Move the playhead there on the grid, playing or not; hold Shift to place it between grid lines. Sent when the button comes up, so a drag never moves the playhead |
| Drag on the ruler | Take hold of the moment pressed: it stays under the pointer, so dragging sideways pans, and dragging down zooms in about it and up zooms out, both at once. The first 6 px up or down do not zoom, so a sideways pan stays at its zoom. While it drags, the pointer is locked and hidden where the web view allows it, so the drag never meets the edge of the screen; where it does not, the drag follows the pointer, and where the pointer is stopped at the edge of the screen, the mouse's own movement if the web view reports it there. Nothing zooms by itself while the mouse is still. The self-check logs which this web view offers. The view stops at the start on the left. To the right it goes on 10,000 bars past the content's end, so scrolling and zooming never catch on anything; Home brings it back to bar 1 |
| Drag the playhead on the ruler | Press on the playhead's tab, on the ruler's bottom edge, or within 5 px either side of it, unless an end of the loop there is as near or nearer. Above the tab the ruler pans, zooms and seeks as anywhere else, so a drag that starts over the playhead does not take it (#237). It moves with the pointer, on the grid unless Shift is held, playing or not, seeking as it goes (#187). A click there puts it where it was pressed. The pointer shows it can be dragged there |
| Drag in the loop band, the strip along the bottom of the ruler | Except within 5 px of the playhead, where the playhead's tab wins over all but an end of the loop as near or nearer (a new loop starts at the playhead's bar, so its start is often under the playhead). On an end of the loop: move that end. Alt-drag in the middle: move the loop, keeping its length. Anywhere else, over the old loop too: draw a new loop. On the grid unless Shift is held; any edit turns the loop on |
| Click on the loop in the loop band | Turn the loop on or off |
| **Snap** button | Snapping to the grid on or off. The grid follows the zoom, from a 1/64 note to many bars, so a snap always lands on a line you can see |
| Main button in the arrangement | Selects and edits clips: see [Editing clips](#editing-clips) |

**Missing samples.** A clip whose sample is not on this machine is drawn striped with a dashed edge, a warning mark before its name and "Not on this machine" at its foot, never left out (engine-projection finding 9). A clip too narrow for the words shows the mark alone, and on tracks too short for a name strip only the stripes and the dashed edge. A sample is on this machine when the install's sample location table finds its file: when the project opened, or once it is imported or dropped here.

**Waveforms.** Each sample's peaks are a pyramid: the lowest and highest sample of every 256 frames, then each level half the one below, down to one peak for the whole file (`peaks.ts`). A pixel column reads at most three peaks from the level that fits it, so a waveform costs the same at any zoom. Pyramids are built in a Web Worker, never on the page's main thread (`peakWorker.ts`). `build.mjs` bundles the worker into the page as text and the page starts it from a blob URL, so it needs nothing served beside the page. If a worker cannot start, peaks are built on the main thread and the diagnostics say so; the self-check fails on that. `PeakCache` keeps pyramids by file hash, so a sample used by many clips is built once, and drops the least recently used beyond 64 MB, never one on screen. Where a pyramid comes from is a `PeakSource`. The app's (`appSource`) finds a clip's file through the open project and has the app decode it into the finest level (`samplePeaks`, base64); the worker builds the rest of the pyramid from that. The benchmark's made-up audio has its own.

**Drawing.** Four programs in `src/shaders.ts`: flat rectangles, clips, text, and marks (rounded boxes, rings, circles and the playhead's tab as signed distance fields, with an optional keyline and dash). Clips are instances in timeline coordinates, ticks and track rows, uploaded when the session or a sample's peaks change. Pan and zoom change uniforms only, until the label or waveform texture overflows: then it is cleared, refilled with only the clips near the screen, and from then until another session is shown every pan or zoom lays the clips out again (`timeline/overflow.ts`). Every peak is a texel of one RG8 texture. Text is drawn once per distinct label into a texture with Canvas 2D, at the display's pixel ratio, and placed texel for texel; after the texture is cleared, only the rows in use are uploaded. The selected clip's name stays among the clips' names, hidden by its index, and is drawn again clear of its handles, so a new selection lays nothing out again. The grid, ruler, headers and playhead are a few hundred rectangles and marks rebuilt every frame, and uploaded only when they changed. The renderer keeps what it last set in WebGL, every uniform, the program, the vertex array and the rest, and sets only what changed, because each call has a fixed cost in WKWebView (#171). Every colour, size and font comes from the palette (see [The look](#the-look)).

| File | What it holds |
| --- | --- |
| `timeline/timeline.ts` | `Timeline`: the state, input, and the order of a frame |
| `timeline/camera.ts`, `timeline/grid.ts` | Pan and zoom; bars, beats, the grid, ruler labels and snapping. Pure |
| `timeline/ruler.ts` | What a press on the ruler and its loop band does: seek, zoom, pan or loop edit. Pure |
| `timeline/layout.ts` | From the session and camera to the buffers the GPU draws. Pure |
| `timeline/renderer.ts` | WebGL2: buffers, the waveform and label textures, the draw passes |
| `timeline/peaks.ts`, `peakWorker.ts`, `peakCache.ts` | Peak pyramids, the worker that builds them, and the cache |
| `timeline/labels.ts`, `timeline/palette.ts` | The label texture, with the warning mark drawn into it; the palette, everything the timeline draws with, made from a theme |
| `timeline/benchmark.ts`, `timeline/generated.ts` | The 60 fps benchmark and its made-up session and audio |
| `timeline/check.ts` | The self-check's drawing test |

### The 60 fps check

Open the diagnostics (**Ctrl+Shift+D**, **Cmd+Shift+D** on a Mac) and press **B**. The timeline shows a generated session of 1,000 clips on 16 tracks, 20 of them with missing samples, and runs six phases, about 29 seconds in all. Leave the window alone and in front while it runs: a covered window draws nothing.

| Phase | What it does |
| --- | --- |
| `still` | Every clip on screen, the camera still. Half a second of frames that are not judged comes first, and goes on until a frame lays nothing out, so the phase starts laid out, uploaded and idle; before that, `still` began in the frame that laid out every clip once the last peaks came, so older runs' `still` can differ for that reason alone |
| `pan` | Every clip on screen, panning to and fro |
| `zoom` | From every clip into two bars and back |
| `tracks` | Track height growing to four times and back |
| `relayout` | Every clip on screen, all laid out and uploaded again every frame: the worst case for edits |
| `still again` | As `still`, at the end, settling first the same way. `still` runs right after the session is made, while the page's collector and JIT may still be settling, and `still again` right after `relayout`'s garbage, so a difference between the two is the order, not the work. Judged like every other phase |

The panel shows the result, with the GPU that drew it, and the app's log has it with its numbers as JSON. Each phase also says what it asked of WebGL: calls a frame, bytes uploaded, how many times every clip was laid out again, and how many times the label texture was cleared, and of those how many for a font (#171). A phase holds 60 fps if it averages at least 57 frames a second and fewer than 1% of its frames take over 25 ms, the webview-ui spike's rule. Every timing is rounded to whole milliseconds before it is compared, because WebKit gives them that way (webview-ui finding 14). Each phase reports how many clips were on screen.

The header also gives the canvas's size in CSS and device pixels and its pixel ratio, since the frame time grows with pixels, and WebGL's round trip: before the phases, in a frame of its own, it times 1,000 `getError` calls as one interval, each a WebGL call that waits for an answer. Tens of microseconds or more means WebGL runs in another process (the GPU process), about 1 that it runs in the page's own; under WebKit's millisecond clock, 1,000 calls that take less than one read as "under 1 microsecond". No judged frame calls `getError`. The next line says whether flat outputs were taken from the first vertex (`WEBGL_provoking_vertex`); if not, in WebKit 613.2 to 614 (Safari 15.5 to 16.3) every clip, name and mark draw waits for the GPU (ADR-0021).

Under each phase's line, three more say where its frames went:

- **Page work in parts.** Each part is the time between two `performance.now()` stamps that every draw takes (`Stamp` in `src/timeline/renderer.ts`, nine a frame, always taken since they cost far less than the millisecond WebKit's clock resolves): `layout` (the checks before layout, a clear of the label texture when one is due, and every clip laid out again when it is), `upload` (the clips and names sent), `frame layout` (`layoutFrame`), `labels` (new labels and peaks uploaded, after the label pixels are read back from their canvas), `lists` (the per-frame lists sent), `clear`, `clips` (the lanes and the clips drawn) and `rest` (the other draws). Each is a mean over the phase's drawn frames, to 0.1 ms, with how many frames had it at 3 ms or more. A part that is high on the Mac is where to look next.
- **Label readbacks** count the regions read back, each a `getImageData` that waits for an answer, since WebKit 615's defaults put Canvas 2D in the GPU process on macOS (not measured in the app). Many in a phase with slow frames would point at the labels.
- **After the page** is the time from the end of the page's frame callback to a message it posted to its own window then: the browser's rendering update after the page's work (style, layout, the canvas handed to the compositor, which in WebKit 615 waits for the GPU's frame 3 before), plus any task queued ahead of the message. A window message is one task, with no other process on its way; a `MessageChannel` would not do, since WebKit fetches a port's messages from the network process. If the next frame's callback comes first, it is taken up to then and counted as cut short: such a frame may include idle time, and if many are, the phase's numbers after the page mean little. A high mean with many frames at 8 ms or more says the GPU is behind, not the page. The probe posts one message a frame, so while the benchmark runs the page does a little more than usual.
- **Rest of the callback** is the frame callback less the timeline's draw: the command queue, the transport bar, the status and the diagnostics panel.
- **Late start** is the mean time from the frame's timestamp to the page's callback. In WebView2, where the timestamp is when the frame began, it includes the main thread being busy then; in WebKit the timestamp is when the rendering update began, so it is 0 by construction and says nothing.
- **Over 25 ms** takes each frame over 25 ms and counts it under every share of it that took 8 ms or more: page work, the rest of the callback, after the page (and of those, how many were cut short); `none of them` had no such share, so the time went before the callback (a late start, a busy main thread) or somewhere not measured. This is what says what the few slow frames of a phase were.

Every one of these is over the same frames as the phase's line: the frames that begin one of its intervals. WebKit's clock reads whole milliseconds, so a part reads floor(end) - floor(start): read "at 3 ms or more" as about 2 to 3 ms or more, and compare two means only when they differ by more than about 0.3 ms, since a frame's start falls on only about three places within the millisecond at 60 Hz. The session stays on screen afterwards, to pan around in; **Esc** goes back.

The check is judged on the maintainers' machines, in WebView2 and WKWebView. `--bridge-check` runs a second a phase and logs it, but never fails on it: CI runners draw in software (#20).

In a browser, the built page with `#benchmark` at the end of its address shows the same session with nothing measured, which is handy for working on how it looks.

## Editing clips

#32 (DAW-2). Every gesture is one operation in the session model and one undo step, made when the gesture ends; one that makes several changes, such as a clip moved onto a new track, makes them as one `batch`, all or nothing (ADR-0025). While a drag moves, the timeline and the engine show a **preview**: a copy of the session made when the drag starts, with the gesture's operation applied, each new position taking the last back by its exact inverse (`Preview` in `src/editing.ts`). The engine hears it through the projector like any change, so at most one batch a display frame, and a clip edited while it sounds is faded by the engine, not cut (ADR-0023). If the project changes during a drag, someone else's edit or an undo, the preview is copied again from it. An edit that has no effect, because what it edited was removed first, is no undo step, and a notice says why (`describeRejection`; nothing is said for an edit that asked for what was already there).

| Input | What it does |
| --- | --- |
| Click a clip | Select it. Click an empty lane to select nothing; Escape too |
| Drag a clip | Move it, along its track or onto another, to the grid unless Shift is held. Below the last track, onto a new track named after its file, in the same undo step |
| Alt+drag a clip (Option on a Mac) | A copy of it where it is let go, which is then selected; below the last track, on a new track. Let go where the clip already is, it makes no copy. Alt decides for the whole drag: let go of it to move the clip instead, press it again to copy, even with the pointer still; whichever it is when the button is let go is the one operation made. Shift does the same for the grid |
| Drag a clip's left or right edge | Trim it. A clip too narrow for edges inside it has them just outside it, so one trimmed very short can be made longer again. Trimming from the left moves its offset into the file with it, so the audio that remains stays where it was; it stops at the start of the file. The right edge stops at the end of the audio. Until the page knows the file's length (from importing it, its waveform, or `sampleLength`, which the drag asks for and which reads only the file's format), and for a file not on this machine, it stops where the clip ends now: shortened, never lengthened (#195) |
| Drag the handle at a top corner of the selected clip | Fade in or out, from the clip's edge to the handle, to the grid unless Shift is held. Only sideways counts: the drag waits until it has gone 3 pixels sideways, so a drag up or down changes nothing (Chad's review: it set the length to the grid under the pointer), and the operation holds only the lengths that change. A fade stops where the other begins; where the handles meet, leftwards moves the fade in and rightwards the fade out. Handles are only on the selected clip, and only where they are drawn: a clip too narrow for them only moves |
| Drag a fade's curve on the selected clip | Up and down bends it (#198), from −1 to +1 with 0 a straight line, up bowing it up (loud sooner) and down bowing it down, 0.01 a pixel, 0.002 with Shift. The curve is the line the fade draws between its shaded part and the waveform; a press within 5 pixels of it grabs it, all along it at any zoom and up its steep ends, where the clip's handles and edges are not, and the cursor shows up and down there. Sideways does nothing. One undo step, holding only the curve, so a length someone else changes meanwhile stays theirs. The status line shows the length and the curve. A fade under 8 pixels wide has no curve to grab |
| Double-click a fade's curve | Back to a straight line, one undo step, which holds only that curve. Only when both presses were on it: a double click that selects a clip, whose curves could not be grabbed at its first press, does nothing |
| Drag the handle at the top centre of the selected clip | Clip gain: up is louder, 0.25 dB a pixel, 0.05 with Shift, from −96 to +24 dB. The status line shows the value |
| Escape during a drag | The drag has no effect. The clip keys below, and undo and redo, do nothing until a drag has ended and its edit is made |
| Delete, Backspace | Delete the selected clip |
| Ctrl+D, Cmd+D | A copy of the selected clip straight after it |
| S, Ctrl+E, Cmd+E | Split the selected clip at the playhead |
| **Add track**, Ctrl+T, Cmd+T | A new track at the end |
| **Import audio…**, Ctrl+I, Cmd+I | The system's file dialog; the files go on the selected clip's track, or the first, at the playhead, one after another, as one undo step. With no tracks, on a new one, in the same step |
| Drop files from the file browser on a track | The same, where they were dropped, on the grid. The lane they would land on is lit while they are dragged. Below the last track, they go on a new track named after the first file, in the same undo step |
| Ctrl+Z, Ctrl+Y or Ctrl+Shift+Z, Cmd+Z, Cmd+Shift+Z | Undo and redo. The clip an undo or redo brought back or changed is selected. If someone else has changed your last step since, undo does nothing, in part or at all, and a notice says why; pressing again undoes the step before it (ADR-0025). Redo works the same |

The clip's waveform is drawn with its gain and its fades, each fade along its curve as the engine plays it (`fadeGain` in `@collabgod/session`, ADR-0027), so a change shows as it is made. The selection, its trim bars, the fade and gain handles and the gain line are marks in the frame's `over` list, named for what they are (`FrameMark`) and given their shape and colour by the layout from the palette, drawn after the clips. A press while the last drag's edit is still being made does nothing, since its preview, not the session, is what is drawn.

Importing and dropping wait for the person and for the app's hashing outside the project's queue of commands, so edits, undo and saves go on meanwhile; only recording the files and adding their clips take a turn in it. The clips, and the new track if there is one, are one `batch`: if it has no effect (its track went meanwhile), none of the files are added, and the list of files not added says so. If another project is opened or made while the files are read, nothing is added to it, and the files are listed as not added.

**Adding audio.** Each file is read and hashed by the app before its clip is made (`analyseSample`: the file hash, the audio hash for PCM WAV and AIFF, the same as the sample-index spike, ADR-0008), and recorded with its path, size and modified time in this install's sample location table (`SampleLocations.record`). The clip names its sample by those hashes and the file's name; its path never goes into the session. Its length is the file's, at the project's tempo. Files that cannot be added are listed together, and the rest are added. All the clips of one import or drop are one operation, and one undo step (ADR-0025); at most 10,000 files at once.

**Dropped files** ([ADR-0024](../../docs/adr/0024-dropped-file-paths.md)). No web view gives a page a dropped file's path. In WebView2 the page posts the dropped File objects with a `droppedFiles` call, and a patch to JUCE reads their paths; in WKWebView the app takes the drop itself and sends `filesDropped` with the paths and the point (`src/drop.ts`). Elsewhere, such as WebKitGTK on Linux, a drop says to use Import audio.

| File | What it holds |
| --- | --- |
| `editing.ts` | What part of a clip is under the pointer, the one operation each gesture makes, the preview, and what to tell the person. Pure |
| `clipEditor.ts` | `ClipEditor`: the selection, the gesture under way, the keys, and the marks drawn over the clips. No DOM |
| `drop.ts` | Files dragged onto the timeline, and their paths from WebView2 |
| `project.ts` | `addTrack`, `importAudio` and `importFiles`, and the notices for edits with no effect |

## The engine projection

`src/engine/` keeps the engine playing what the session says (#29, [ADR-0023](../../docs/adr/0023-engine-projection.md)). It is pure TypeScript: no browser or bridge calls of its own, so its tests run it against a fake engine.

| File | What it holds |
| --- | --- |
| `engine/document.ts` | `project`: the session as the engine should hold it, in seconds, decibels and a file on this machine for each sample. A clip whose sample is not here is left out and listed as missing |
| `engine/diff.ts` | `diff`: the engine commands that turn one document into another. With an empty starting point, it rebuilds the engine from the session |
| `engine/reference.ts` | What each command means, on documents. The app carries the same commands out on Tracktion; both run the examples in `app/test/projection` |
| `engine/projector.ts` | `EngineProjector`: sends the difference as each frame's batch goes, and checks the engine with a readback |

The shell (`src/shell.ts`) owns the projector, and the projector follows the open project as the timeline does: Open and New give it the new session, and an edit, undo or redo is projected with the next batch, not only at the next check (`test/shell.test.ts`). It starts following once the page has read back what the engine holds, so nothing is sent before that. While the benchmark's session is on screen, the engine keeps playing the open project, and both follow it again after. The projector is a producer on the command queue: however many changes a frame holds, the engine gets one diff in one batch. It reads the engine back when the page starts (a reload in development finds the engine holding the last page's session), every 5 seconds, and when the app refuses a batch, and sends whatever makes the engine match. The app says which command it refused. A clip refused twice in a row is left out and listed as missing, so it cannot hold back the rest, until the session changes it or the next check tries it again. It finds each sample's file through the open project (`ProjectController.samplePath`); a clip whose sample is not here is left out and listed as missing. While a clip is dragged it projects the drag's preview, then the project again (see [Editing clips](#editing-clips)). The self-check projects a session of its own through the real bridge, and an imported tone that the engine must be able to play.

The examples in `app/test/projection` are shared with the app. `07-random-edits.json` is generated by `test/engine.test.ts`; after changing the projection, `UPDATE_EXAMPLES=1 npm test -w @collabgod/interface` writes it again.

## The transport

`src/transport.ts` is this person's transport (#30, [ADR-0026](../../docs/adr/0026-transport.md)): play, stop, the playhead, the loop range and the metronome. None of it is an operation or part of the session (ADR-0005, ADR-0013); only the tempo and time signature are, and the bar edits them as any other edit, so they can be undone.

| Control | Keys | What it does |
| --- | --- | --- |
| **Play** | Space, wherever the focus is except a text field | Play or stop: one button, which shows stop while playing. Play waits until the engine has settled after an audio change; stop holds the playhead where it is shown, and the engine stops there (#187) |
| **Home** | Home | The playhead to the start, playing or not, and the view back to bar 1 at the zoom it has |
| **Loop** | L | The loop on or off. With no range yet, four bars from the bar the playhead is in. As in other DAWs, the playhead plays into the loop from before it and plays on from its end or later, and a seek goes where it is asked |
| **Metronome** | | The metronome, accenting the first beat of each bar |
| Tempo, time signature | | The project's one tempo (20 to 999) and time signature, as edits to the session. Drag the tempo or the beats in a bar up or down to change them: a BPM every 4 px (Shift: 0.01 a pixel), a beat every 12 px. The field shows the value as it moves, and it becomes one edit, one undo step, when the button comes up. A click types in the field instead (`src/fieldDrag.ts`) |

`Transport` keeps what the person asked for in ticks and sends it as commands in the frame's batch, so a seek or play reaches the engine within a display frame. When the tempo changes, the projector moves every clip in one batch with `timelineSet`, and the transport adds the playhead and the loop at their new places in seconds to the same batch (`test/transport.test.ts`). The engine reports the transport in every frame, at the position being heard; `PlayheadClock` moves the playhead on from that position and the frame's timestamp, never by counting frames, eases in small differences and jumps on a seek. Opening or starting a project stops the transport at the start, with no loop; the metronome stays as the person left it.

## Projects

`src/project.ts` holds the open project (#161): a `ProjectController` owns the session (a `Replica`, with every operation confirmed at once while working alone) and carries out the toolbar's commands. The app moves the bytes and keeps this install's secrets; the page decides what a file means. New, Open and the saves are in the project menu, under the project's name at the left of the transport bar, which shows "edited" while there are unsaved changes; Undo and Redo are buttons beside it, disabled when there is nothing to undo or redo.

| Command | Keys | What it does |
| --- | --- | --- |
| **New** | Ctrl+N, Cmd+N | A new, empty project with a new random `projectId` (ADR-0017, decision 8) |
| **Open…** | Ctrl+O, Cmd+O | The system's open dialog, then `loadProject`. A file that will not open says why, in words, for each of its reasons; a damaged one with a backup beside it offers the backup |
| **Save** | Ctrl+S, Cmd+S | Saves to the file it came from, or asks where for a new project. The app keeps what it replaces as a backup (`docs/project-format.md`, "Writing") |
| **Save As…** | Ctrl+Shift+S, Cmd+Shift+S | Another copy of the **same** project somewhere else: the same `projectId` |
| **Save as New Project…** | | A copy that becomes a **different** project, with a new `projectId` (`asNewProject`), for another song or a template. This install stays the same member of it |
| Undo, redo | Ctrl+Z, Ctrl+Shift+Z or Ctrl+Y (Cmd on a Mac) | This member's own edits (SYN-5) |

`test/shell-keys.test.ts` presses each of these keys, with Ctrl and with Cmd, through the shell's own key handler, and keys beside them that must do nothing (#202).

New, Open and closing the window ask first when there are unsaved changes: save, do not save, or cancel. The app sends `closeRequested` when the window is closed with unsaved changes, and quits only when the page calls `quit`. While the page's own question (a modal `<dialog>`) is open, a key is the question's wherever the focus is, even after a click on its text: no project command, clip edit, undo, redo or transport key runs behind it, then or once the question is answered (#197).

**Membership** ([ADR-0022](../../docs/adr/0022-project-file-opens-for-anyone.md)). On open the controller asks the app which of the project's members this install is (`findMembership`). A file whose members do not include it opens like any other and is not marked as changed by looking. Its first edit, and the first edit or save of a new project, first makes this install a member: a new member id and secret from the app (`newMember`), then `member.add` with the secret's verifier, a name from the system's user name and a colour no other member has. Joining is never an undo step.

**Samples.** On open each clip's sample is looked up in the install's sample location table (`SampleLocations` in `@collabgod/project`), checking each candidate with `statFiles`; entries the lookup forgot are written back. A sample not found leaves the project open and the clip missing; one found is drawn with its waveform and played. Importing or dropping a file records it in the table (see [Editing clips](#editing-clips)).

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

**Ctrl+,** (**Cmd+,** on a Mac), or the Audio button, opens the audio settings (`src/audio.ts`): driver type, output device, sample rate, block size and audio threads. Every change is sent to the app at once with `chooseAudioOutput`; the app opens it, remembers it in its settings file, and answers with what is open. Picking a driver type always names a device: the one open now if that type has it, otherwise the type's devices in turn until one opens, since a type's default can be a driver with no hardware behind it. If the chosen device is unplugged the app plays through another one and sends `audioChanged`, and the panel goes on showing the chosen type and device, marked unplugged, with rate and block size locked, until it is back. A change made meanwhile (audio threads, say) starts from that choice, never from the fallback ([ADR-0018](../../docs/adr/0018-audio-output.md)). Its selects stay the system's own, so they work from the keyboard as the system's do (`test/audio-panel-focus.test.ts`).

The page also sends these to the app every 30 seconds, which writes them to its log: `~/Library/Logs/CollabGod/CollabGod.log` on macOS, `%APPDATA%\CollabGod\CollabGod.log` on Windows.

## Must hold

- **Draw with WebGL2**, since WKWebView on the Intel Mac has no WebGPU, and test every shader in both web views, because WebKit refused one that Chromium accepted (`webview-ui` findings 2 and 3). Every program goes in `src/shaders.ts` and is built with `buildProgram` from `src/glsl.ts`; `test/shaders.test.ts` fails if GLSL appears anywhere else. The unit tests check each program's uniform precisions, and `CollabGod --bridge-check`, which CI runs on Windows and macOS, compiles and links each one in the real web view (#20).
- **Redraw the moment the size changes**, in the `ResizeObserver` callback, as `src/surface.ts` does (`webview-ui` finding 11).
- **Pan and zoom change uniforms, never clip data**, except after a texture has overflowed, as above. So does a new selection. Clips and their names are uploaded when the session or a sample's peaks change, each time to the next of four buffers: WebKit's WebGL on Metal waits for the GPU before it writes into a STATIC_DRAW buffer a frame may still be drawing from (ANGLE's `BufferMtl` in Safari 15.0, 15.4 and 16.6, #171). On the maintainer's Mac (WebKit 615, Safari 16.6), WebGL runs in the page's own process, so the wait would be inside `bufferSubData`, in the page's work. WebKit keeps at most 3 frames in flight. With at most one upload a frame (a resize can make two), 4 is the fewest buffers that never wait (ADR-0021). The benchmark's `relayout` phase measures the cost of laying them all out every frame.
- **Take flat outputs from the first vertex.** The renderer asks for `WEBGL_provoking_vertex`'s first-vertex convention, which spares ANGLE on Metal a wait for the GPU on every draw with `flat` outputs (ADR-0021), so a new flat output must be the same on every vertex of an instance: never worked out from `a_corner`. `test/shaders.test.ts` fails if one is.
- **Build waveform peaks off the main thread**, in the peak worker. The self-check fails if no worker starts.
- **Draw a clip whose sample is missing**, as a placeholder; never leave it out (`engine-projection` finding 9). The self-check reads the pixels back.
- **Compare frame timings in whole milliseconds** (`webview-ui` finding 14). Any frame-rate check in CI is informational, never a gate (#20).
- **Animate from timestamps, never by counting frames**: the app's display refresh and the page's do not line up (`webview-ui` finding 6). `FrameFeed.hostTimeNowMs` gives the app's clock now.
- **Send engine commands only through `CommandQueue`**: at most one batch per display frame.
- **Change the transport only through `Transport`**, and keep it personal: never an operation, never in the session or the project file (ADR-0026).
- **Make one operation per gesture, when it ends.** A drag shows a preview; the session gets nothing until the pointer is let go (#32).
- **Never put a path in the session.** A sample is named by its hashes and its file's name; its path goes only in this install's sample location table (ADR-0008).
- **Draw a fade with the curve the engine plays**: the shader's `fadeGain` and the layout's exponents use `fadeExponent` from `@collabgod/session`, the formula the reference projection and the app use too (ADR-0027).
- **Change what the engine plays only through the projector** (`src/engine/projector.ts`): never send a track or clip command yourself, and never change the session from a readback. The engine is a projection of the session, one way (ADR-0023).
- **Nothing but drawing may depend on the drawing loop.** A covered or minimised window stops `requestAnimationFrame`: on the Mac it stopped entirely in the #26 checks. Pulled engine frames stop with it (ADR-0016). Work that must go on while the window is out of sight, such as applying another member's edits, runs from the bridge's events and timers, never from frames. `CommandQueue` already sends after 100 ms when no frame comes.
- **The background colour is the contract's `backgroundColour`**, so the web view and the window match the page before it draws. It is Signal Ink's `--color-bg`, and the one literal colour in `index.html`, inline so it applies before any stylesheet loads. `test/page.test.ts` checks `index.html`, and `test/theme.test.ts` checks Ink against the contract.
- **Components read tokens, never literals** (ADR-0028). `src/app.css` uses only `var(--token)` from `theme.css`, which `build.mjs` writes from `@collabgod/design`; a value changes there. `test/css.test.ts` fails on a literal colour, length, duration or opacity in `app.css`, or a `var()` that is neither one of Ink's tokens nor one `app.css` sets itself.
- **The timeline draws only with its palette.** Every colour, size and font in `src/timeline/` and `src/clipEditor.ts` comes from `createPalette(theme)`; drawing code holds no constant of its own. `Timeline.setPalette` swaps it at run time, laying the clips out again and clearing the label texture.
- **Keep the CSS to Safari 15.0's WebKit**, the oldest web view the app supports. No `color-mix()`, `:has()`, container queries, nesting, `@layer`, `@property` or `oklch()`; `:focus-visible` only inside `@supports selector(:focus-visible)`, with the ring on `:focus` outside it; and the prompt dialog styled so it shows without the browser's own `<dialog>` styles. `test/css.test.ts` scans `index.html`, `app.css` and every theme's `theme.css`.
- **Wait for the fonts before drawing text into the label texture.** The timeline asks `document.fonts.load` for each label font, with a letter in every bundled subset (`FONT_SAMPLE`; `test/fonts.test.ts` fails if a subset has none), and draws its labels again when that resolves. That is the only redraw in WKWebView, which never fires `FontFaceSet`'s `loadingdone` event (WebKit's `FontFaceSet.cpp` in Safari 15.0 and 15.4 and on its main branch), so a bundled face must never be left to load when a name first needs it. In WebView2 and Chromium the timeline also listens for `loadingdone`, and draws its labels again once for each face in a family the labels use, never for a face the page loads for itself. The self-check fails if a bundled font does not load (ADR-0029).
- **Call WebGL only through the renderer's helpers** (`useProgram`, `uniform4f`, `scissorTest` and the rest in `src/timeline/renderer.ts`). They remember what is set and skip a call that changes nothing, so a call made around them would leave them wrong. A lost context gets a new renderer, which starts with nothing remembered.
