# ADR-0021: The timeline draws instanced clips, waveform peaks from one texture built in a worker, and text from a texture

- **Status:** Accepted
- **Date:** 2026-11-30 (accepted 2026-12-01)
- **Deciders:** Chad

## Context

The timeline (#31, UX-2) must hold 60 fps while panning and zooming 1,000 clips on screen, with waveforms, in WKWebView and WebView2. WebGL2 is the only drawing API both have on the maintainers' machines (ADR-0002, webview-ui finding 3). The webview-ui spike held 60 fps with 10,000 clips by keeping clips in one GPU buffer and changing only uniforms on pan and zoom. It drew no text and no waveforms, and its "Not covered" section names both as the hard parts.

Waveforms need peaks: the lowest and highest sample over each stretch of audio. A sample is known by its file hash (ADR-0008), and many clips play one sample. The page cannot read files. Until #32 nothing maps a hash to a file at all, so in #31 Chad chose to build the page's side of peaks now and have #32 add the source that reads real files.

## Decision

1. **Clips are instances in timeline coordinates**: start tick, track row, length, offset, and where the clip's peaks are. They are uploaded when the session or a sample's peaks change. Pan and zoom change uniforms only, except after the label or waveform texture overflows (see Consequences).
2. **Peaks are a pyramid per sample, in bytes, and one waveform per clip.** Level 0 is the low and high of every 256 frames over all channels together, so a stereo clip draws one waveform that shows a peak in either channel. Each value is quantised to one byte (lows rounded down, highs up). Each level above halves the one below, down to one peak. A pixel column reads at most three peaks, from the finest level whose peaks are at least a column wide. Every pyramid is a run of texels in one RG8 texture, 4,096 peaks a row.
3. **Pyramids are built in a Web Worker** from audio the page is given. The worker is bundled into the page as text and started from a blob URL. A `PeakCache` keeps pyramids in memory by file hash, behind a `PeakSource` that answers for one sample: its peaks, or that the sample is not on this machine.
4. **Text is drawn once per distinct label** with Canvas 2D into one texture, at the display's pixel ratio, and placed texel for texel by a shader. Labels are cut off by fading at their clip's end.

## Alternatives considered

- **Draw waveforms as line geometry per clip.** The vertex count grows with zoom and clip count, and must be rebuilt as the zoom changes. A texture read per pixel costs the same at any zoom and any clip count.
- **One waveform texture per sample.** A thousand clips of thirty samples would need a texture bind per sample, or an array texture sized for the largest. One shared texture is one bind and one draw.
- **A waveform per channel**, left above right. It shows a dead or hard-panned channel, which one merged waveform hides. But a track at its usual height has 56 px under the clip's name, so each channel would get about 27 px, and zoomed out to the smallest tracks two lanes are unreadable. A stereo file would also take twice the texture and the worker's output; the cost per pixel is about the same, since a pixel reads only its own channel. Arranging needs where the sound is, so one waveform is enough for v1. Drawing channels apart when a track is tall enough is a contained change to the pyramid and the clip shader if it is wanted later.
- **Floats instead of bytes.** Four times the memory and upload for no visible difference at the heights a track is drawn.
- **Build peaks in the app, in C++.** The app reads the files, so #32 may still do this, sending pyramids in the same format; the `PeakSource` interface allows either. In #31 there was no file to read.
- **Load the worker from its own URL.** It would need serving beside the page by JUCE's resource provider, and whether workers load from a custom scheme in every web view is untested. A blob URL works wherever the page runs, and `--bridge-check` checks that it starts.
- **Text in HTML over the canvas, or Canvas 2D for the whole timeline.** A thousand positioned elements, or a thousand `fillText` calls a frame, cost more than the GPU's work. The spike's Canvas 2D took about 2 ms of script a frame on the Mac against 0.4 ms for WebGL2, without text.
- **A glyph texture with text laid out per glyph.** More general, but it needs its own text layout. Labels repeat (a sample's name, bar numbers), so whole labels are fewer and Canvas 2D lays them out.

## Consequences

- A session change lays out every clip again, since the model has no feed of what changed (ADR-0014). That is cheap enough: the benchmark's `relayout` phase, which lays out and uploads all 1,000 clips every frame, took 0 to 1 ms of page work on the Windows desktop and no more on the Mac than standing still (see below). So the timeline does not need a change feed in the model yet. If one is ever needed, add it to the model, not a second copy of the state.
- When the label or waveform texture fills up, it is cleared and filled again with only the clips near the screen, and from then until another session is shown, every pan or zoom lays the clips out again. That is the cost the benchmark's `relayout` phase measures every frame, so it is small, but the exception is real: decision 1 holds only until a texture overflows. Clearing is spaced out to at most every 500 ms.
- The pyramid format becomes a contract if pyramids are ever cached on disk or sent by the app (#32). Changing it then means a version.
- A pyramid is about 4 bytes per 256 frames, every level and all channels together: an hour of audio at 44.1 kHz is about 2.5 MB. The texture holds about 16 million peaks, after which it is cleared and filled with what is on screen.
- Clip positions are 32-bit floats on the GPU. The left edge is passed as two floats, so a long session keeps its precision near the camera. Starts are exact up to 2^24 ticks, about 2.4 hours at 120 BPM.
- Until #32, every real clip is drawn as missing, because no source finds its file.

## How we will know

Chad runs the benchmark (**B** in the diagnostics) on the Windows desktop in WebView2 and on the Intel Mac in WKWebView. Every phase should hold 60 fps, and the report says how many clips were on screen. #32 confirms the `PeakSource` interface fits the app's files. If text looks wrong in one web view, for example blurred at a fractional pixel ratio, revisit decision 4.

Chad ran the full benchmark on both machines on 2026-12-01. Every phase held 60 fps on both. Timings are in whole milliseconds; page work is the page's own time per frame, from laying out to the last WebGL call.

| Phase | Clips on screen | Windows desktop, WebView2: fps, frame p95 / max, over 25 ms, page work p50 / p95 | Intel Mac, WKWebView: fps, frame p95 / max, over 25 ms, page work p50 / p95 |
| --- | --- | --- | --- |
| `still` | 1,000 | 60.0, 17 / 17 ms, 0 of 240, 0 / 0 ms | 60.0, 18 / 21 ms, 0 of 239, 6 / 10 ms |
| `pan` | 916 to 1,000 | 60.0, 17 / 17 ms, 0 of 360, 0 / 0 ms | 59.9, 18 / 33 ms, 2 of 359, 7 / 11 ms |
| `zoom` | 28 to 1,000 | 60.0, 17 / 17 ms, 0 of 360, 0 / 0 ms | 59.9, 19 / 24 ms, 0 of 359, 7 / 11 ms |
| `tracks` | 315 to 1,000 | 60.0, 17 / 17 ms, 0 of 239, 0 / 0 ms | 60.0, 18 / 21 ms, 0 of 239, 6 / 9 ms |
| `relayout` | 1,000 | 60.0, 17 / 17 ms, 0 of 240, 0 / 1 ms | 60.0, 18 / 18 ms, 0 of 239, 8 / 9 ms |

The Mac's page work, 6 to 11 ms of a 16.7 ms frame, is much more than the spike's 0.4 ms for 10,000 clips without waveforms or text. It is about the same in every phase, including the one that lays every clip out again, so it is not the page's own JavaScript. With the window at a quarter of the screen, a quarter of the pixels, it fell to 3 to 5 ms at the median (6 in `relayout`), and every phase still held 60 fps, with 3 of 359 frames over 25 ms in `pan` and in `zoom`. So about half of it grows with the pixels drawn, which points at the per-pixel clip shader. The other half does not, which points at a fixed cost per WebGL call in WKWebView: a frame makes several uploads and dozens of calls where the spike made a few. Neither part is measured on its own yet. #171 (Phase 2, before presence draws other people's playheads and pointers) measures both and cuts the larger.

With Signal (ADR-0028) the Mac got slower: page work was 7 to 16 ms at the median and 16 to 22 ms at the 95th percentile, and `relayout` held 54 fps with 11 of 216 frames over 25 ms. #171 looked at both halves, in Chromium with a software GPU and with a WebGL that counts calls, since neither can be timed on the Mac from the page:

- **Per pixel.** Signal's clip shader ran its waveform and fades on pixels where they cannot show. Now each runs only where it can, and the values that are the same for a whole clip are worked out in the vertex shader. The clip draw takes a quarter to two fifths less time than before and than `main`, with the same pixels.
- **Per call.** A frame made 67 to 85 calls and uploaded five lists every frame. The renderer now remembers what it set and skips what has not changed: 25 to 35 calls a frame, and no upload in a still frame. The benchmark reports calls, bytes, relayouts and label clears for each phase, so the Mac's run says which half is left.
- **Waiting for the GPU.** In the ANGLE that WebKit ships, a STATIC_DRAW buffer has one copy, and `bufferSubData` maps it, which waits until the GPU has finished every frame that read it. Read in `BufferMtl.mm` at Safari 15.0 and 15.4 (WebKit 612 and 613: tags Safari-612.1.29.41.4 and Safari-613.1.17.1.13) and at Safari 16.6 (WebKit 615, the maintainer's Intel Mac: tag releases/Apple/Safari-16.6-macOS-13.7, WebKit 7615.3.12.11.2). In 615, `BufferMtl::setDataImpl` gives STATIC_DRAW one Metal buffer (`maxBuffers = 1`), and `setSubDataImpl` writes it through `Buffer::map` (`mtl_resources.mm`), which, while the GPU uses the buffer, flushes and calls `waitUntilCompleted` on each command buffer ahead of it (`CommandQueue::ensureResourceReadyForCPU`, `mtl_command_buffer.mm`). The timeline wrote its clips into the buffer the last frame drew from, so a relayout or a drag frame waited for the whole of the last frame. WebKit 615 runs WebGL in the GPU process: the page's calls are sent into a stream and do not wait, so that wait happens in the GPU process and makes the frame interval longer, not the page's work. Its one wait each frame is when the canvas is handed to the compositor after the frame callbacks, on the fence of the frame 3 before, so up to 3 frames are in flight. The clips and their names now go to the next of four buffers in turn: with at most one upload a frame (a resize can make two), the one written was last drawn 4 frames back, which has finished, so no write waits.

Chad's next run, at full size and at a quarter, decides whether this is enough: every phase's page work should be back to the numbers in the table above.

A third machine, a Windows laptop with Intel Iris Xe graphics in WebView2, held 60 fps in every phase on 2026-12-01, plugged in and on battery, with page work of 0 to 1 ms at the median and at most 2 ms at the 95th percentile. Its text was sharp at a display scale of 125%, a pixel ratio of 1.25, so decision 4 holds at a fractional ratio. Pinch to zoom and two-finger pan worked on it and on the Mac, and the canvas stayed sharp while resizing on both maintainer machines.
