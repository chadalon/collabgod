# ADR-0023: The page projects the session onto the engine, which fades what an edit changes while it sounds

- **Status:** Accepted
- **Date:** 2026-12-01 (accepted 2026-12-04)
- **Deciders:** Chad
- **Amended by:** #224: an edit to a sounding clip hands over in the device's reference samples, with both copies whole, so one inside a clip's own fade is heard straight away and loops are handled (see "Amendment").

## Context

ADR-0002 makes the TypeScript session model the source of truth and the C++ engine a projection of it. The engine-projection spike (#11) showed that works for tracks and audio clips, and handed the product a list of what it must do: play clips with proxies off, send edits at most once per display frame in one batch, write clip positions whole, set engine values through automatable parameters, check the engine against the projection on a timer, fade a clip an edit cuts while it sounds, give the mix headroom, and leave out a clip whose sample is not on this machine. #29 builds it.

The session lives in the page (the interface, in the web view), where the timeline draws it and where edits will be made (#32). The engine lives in the app. Between them is the bridge (ADR-0015), whose commands already travel in one batch per display frame (`CommandQueue`). Tracktion Engine rebuilds its whole playback graph for every change to its edit, on the message thread, and starts playing the new graph at some later audio block that the message thread cannot see.

## Decision

1. **The projection runs in the page.** `packages/interface/src/engine` holds a pure `project` from the session to an engine document (seconds, decibels, a file on this machine for each sample) and a pure `diff` from one document to another, as ordered engine commands. The app's `EngineProjection` carries each command out on Tracktion's edit or refuses it, and reads back what the edit holds. It decides nothing about the session. Nothing flows from the engine into the session.
2. **Engine commands are bridge commands**: `trackAdd`, `trackMove`, `trackRemove`, `clipAdd`, `clipSet`, `clipRemove` and `engineReset`, with `engineReadback` as a function. `clipSet` carries all of a clip's values, which the engine writes whole with `setPosition`. A refused command throws, ending its batch; the commands before it stay done.
3. **One diff per frame.** The projector is a producer on the `CommandQueue`: a session change marks it out of date, and as the frame's batch goes it projects the session once and pushes the difference from what it last sent. The app rebuilds Tracktion's graph once, at the end of each batch.
4. **The page checks the engine against what it sent**, with a readback at start (the engine may hold an earlier page's session), every 5 seconds, and after a refused batch, and sends whatever makes the engine match the session. A refused batch says which command was refused (`failedAt`); a clip refused twice in a row is left out and listed as missing until the session changes it or the next check, so one bad clip cannot hold back the rest. `engineReset` and the whole document rebuild the engine from the session.
5. **A clip an edit changes or removes while it sounds is faded, not cut.** The engine makes the change from a look-ahead past the playhead: twice the longest recent graph rebuild, plus two blocks and 20 ms, between 30 and 500 ms. If the audio thread has not called back for longer than a block, that much is added, since the audio will catch up past the playhead the message thread read. After each batch the engine checks whether the audio had already passed where a fade begins; it counts each such late fade and adds twice the latest lateness to the look-ahead from then on. So the look-ahead follows the machine, rather than a figure fixed for one. Up to there, and to the end of its own fade in, the clip as it was plays on as it would have, then fades out over 10 ms; if its own fade out has begun by then, it plays to its own end. Where it hands over, its new state fades in over the same 10 ms, playing the same audio at the same time and keeping its own fades. Once the playhead is past, the old one is removed, and the new one is given its values whole once it no longer sounds. A clip that starts after the look-ahead is removed at once. A clip with too little left for a full fade still starts there, with shorter fades, or stays silent if almost nothing is left. A track removed while one of its clips sounds stays, without a model id, until that clip has faded.
6. **The master bus is at -6 dB**, set through its automatable volume parameter. Track volume and pan wait for the mixer (#63), and so does the pan law, which stays Tracktion's default.
7. **A clip whose sample is not on this machine is left out of the engine** and listed as missing. A clip whose file is named but cannot be read is made silent, and the readback says it cannot play, so the page lists it as missing too.
8. **A clip whose file is resampled uses Tracktion's fastest sinc resampler**, and one at the device's rate its Lagrange one. Tracktion's default Lagrange resampler, as it reads with proxies off, starts each block a fraction of a frame from where the last ended, which was heard as crackle on a 48 kHz Mac. The sinc one keeps its place across blocks, but started from silence when an edit has a clip read afresh, a tick on every such edit; `cmake/TracktionPatches.cmake` primes it, until Tracktion does. It is used only where it resamples (docs/realtime.md, "Resampling"). The quality is provisional: it was the fastest, and the only one that kept up on the cloud machine, but it loses some of the band above about 17 kHz. Which quality, or converting a file once ahead of time instead, is #181.

## Alternatives considered

- **Run the projection in the app, from operations the page forwards.** The app would need the session model, which is TypeScript and must stay pure (ENG-1), or a second model in C++ that must agree with it. The page already holds the session, and the spike's projection, diff and their property tests are TypeScript.
- **Send a command per operation.** A drag is many operations a second; each would rebuild the whole graph. A diff per frame coalesces them, and a rebuild from scratch is the same code path with an empty starting point.
- **Fade at the graph swap, or duck the track.** Tracktion swaps graphs with no crossfade, and nothing on the message thread knows which block a new graph starts on. Ducking a track's volume before an edit and restoring it after delays every edit and dips everything else on the track. Changing Tracktion to crossfade between graphs is an upstream change.
- **Only fade out, and let the new state start where it lands.** WaveNodeRealTime's own 10-sample ramp from the last sample is too short to hide a cut in the middle of a waveform. A nudged clip, the commonest edit while playing, would still click.
- **A limiter on the master bus for headroom.** It is processing on the audio thread for every block and hides gain staging from the people mixing. A fixed -6 dB keeps two full-scale clips at once under full scale and changes nothing else; a limiter can come with the mixer if it is wanted.
- **Refuse a clip whose file cannot be read.** Every check would find it missing and send it again. A silent clip keeps the engine matching the session and the readback says why it is silent.

## Consequences

- An edit is heard after a batch's graph rebuild, as before; one that touches a clip the playhead is in is heard from the look-ahead on, 30 to 500 ms later depending on how long rebuilds have been taking. On the cloud machine one move at 5,000 clips rebuilt in 67 ms, so the look-ahead there was about a quarter of a second. The page sees the edit at once regardless; this is only when it is heard.
- A clip fading in reports the values it is fading to in the readback, not what Tracktion holds for those few hundred milliseconds. Every other value is read from Tracktion's own objects.
- The page projects the whole session for each batch: about 6 ms median on the cloud machine at 5,000 clips. If that hurts, a feed of what changed from the session model (ADR-0014's open question) would let `project` work on the changes only.
- An edit inside a clip's own fade in is heard when that fade in is over, and one inside its fade out when the clip ends; a clip removed in its fade in plays on until the fade in is done. Tracktion's clip fades always run from silence to full level, so a clip cannot be faded out partway up its fade in without a jump.
- Tracktion gave a clip a new file reader whenever its end changed, blended in from the old one's last sample held still, so every edit to a sounding clip bent a block where the old copy is cut: crackle through a drag. `cmake/TracktionPatches.cmake` keeps the reader when only the end changes, until Tracktion does (docs/realtime.md, "Fades on edits").
- Tracktion's graph player played a block of silence when an audio callback came while a rebuild held its process lock, about once in 3,000 rebuilds in `--edit-check`'s storm. `cmake/TracktionPatches.cmake` stops a rebuild taking it, until Tracktion does (docs/realtime.md, "Found by the edit check").
- So the engine depends on three patches to Tracktion Engine: priming the sinc resampler, keeping a clip's reader, and the graph player's lock. Each must still match when the Tracktion pin moves; configure warns when one does not, and `--projection-test` fails if one stops working. Reporting them upstream and dropping each once fixed is #182.
- A loop that wraps during a fade, a seek, or a stop ends the fade early: the old clip is removed and the new one written whole at once. These are cuts, but at a moment the person caused.
- Tracktion's own undo history is cleared after every batch: the session keeps the history (ADR-0004), and Tracktion's would only grow.
- The examples in `app/test/projection` are run by both sides: through Tracktion in `--projection-test`, and through the reference semantics in the page's tests. A command that changes meaning must change both, or one of them fails.

## How we will know

- `--projection-test` (ctest's `app_projection`) checks the fades on every kind of edit, the headroom, the files that cannot be read, and that a session sent batch by batch and the same session rebuilt from nothing read back the same and render identical audio.
- On the Windows desktop and the 4-core Mac, with other apps open: edits while playing give no late callbacks or dropouts, and sound clean (#29's manual checks). `CollabGod --edit-check` runs this check and writes a report (docs/realtime.md, "Checking edits on a real machine"). With nothing else running it fails on any late callback or driver dropout, edits or not. With every other CPU kept busy, the load makes some by itself, so it fails only when the phases with edits have more than chance would give against the phase without (a one-sided binomial test at 5 %). If late callbacks during edits appear, `--realtime-stacks` and `docs/realtime.md` (E1 to E9) say whether it is the engine's own locks.
- At acceptance, every machine had no late callbacks or dropouts in any phase at normal load: the MacBook (Intel i5, CoreAudio at 48 kHz) in both runs after the fixes, the Windows desktop on Windows Audio and on ASIO, and a Windows laptop (i7-1165G7, Windows Audio at 48 kHz). On the final engine code the MacBook and the desktop also sounded clean. With busy CPUs the MacBook had one late callback and one dropout in a storm, heard as one pop, against none in the same pass on an earlier run. Chad accepted that as chance under deliberate overload; a larger default block is #183. Windows reports no dropout count on either driver, so there listening is the check (#184).
- If the look-ahead is too short on a real machine, a fade will be missed and the cut heard. The engine counts fades (`EngineStats.fades`) and the diagnostics panel shows them; a cut heard with a fade counted means the look-ahead must grow.

## Measurements

`--engine-bench` on the cloud machine (Linux, Xeon at 2.3 GHz, 4 CPUs), Release build with GCC 13, 2026-12-02. A simulated sound card in real time at 44.1 kHz with 441-sample blocks, one audio thread, proxies off. The spike measured about half these times on the Windows desktop. A Windows laptop (i7-1165G7, 4 cores) measured about the same as the cloud machine: one move rebuilt in 4.9, 10.6 and 47 ms at the median at 100, 1,000 and 5,000 clips, with no late callbacks, and every format below played with no missed reads.

**What an edit costs as the session grows** (engine-projection finding 6). Each session is built in one batch on 50 tracks, then 20 single-clip moves are sent, each in its own batch, away from the playhead:

| Clips | Build in one batch: apply, then rebuild | One move: apply | One move: rebuild, median (max) | Readback | Late callbacks |
| --- | --- | --- | --- | --- | --- |
| 100 | 7.2 ms, then 2.1 ms | 0.08 ms | 2.3 ms (2.7) | 0.3 ms | 0 |
| 1,000 | 52 ms, then 12 ms | 0.16 ms | 12 ms (19) | 3.4 ms | 0 |
| 5,000 | 333 ms, then 63 ms | 0.44 ms | 50 ms (73) | 9.8 ms | 0 |

The rebuild is the cost, not the change to the edit, and it is in line with the spike (4, 13 and about 60 ms). At 5,000 clips the look-ahead for fades comes to about 190 ms. Building a large session in one batch (opening a project) takes a third of a second on the message thread; that is once, not per edit. The 5-second readback costs under 10 ms at 5,000 clips.

**Clips from compressed files and stretched, with proxies off** (finding 4, which the spike did not test). 64 clips on 8 tracks, 8 playing in every block, for 3.8 s. The test times each block on the audio thread (the whole engine), and counts the blocks where every clip's read missed the file cache. WaveNodeRealTime plays silence rather than wait, so a miss is silent rather than late:

| Clips | Heard at | Per block: median (max) | Silent blocks, first second | Silent blocks after |
| --- | --- | --- | --- | --- |
| WAV, 24-bit | 220 Hz | 0.10 ms (0.43) | 0 of 100 | 0 of 280 |
| FLAC | 220 Hz | 0.13 ms (0.66) | 0 of 100 | 0 of 280 |
| Ogg Vorbis | 220 Hz | 0.12 ms (0.30) | 0 of 100 | 0 of 280 |
| WAV, sped up 1.25 times (resampled) | 275 Hz | 0.12 ms (0.70) | 0 of 100 | 0 of 280 |
| WAV, pitched up 2 semitones (SoundTouch) | 247 Hz | 0.10 ms (2.69) | 0 of 100 | 0 of 280 |

Every format plays at the right pitch with no missed reads, and well inside a 10 ms block. SoundTouch's worst block, at 2.7 ms, is the one to watch with many stretched clips on a slower machine. These are 1-second files on a fast disk, and `--edit-check` writes its tones just before it plays, so every read it makes is already cached. Nothing had measured a large library on a slow disk, or a clip whose file has not been read yet. #185 measured the second: the clip is silent until the read lands and then cut in, which a patch to Tracktion now fades in (`docs/realtime.md`, "Files not read before"). The slow disk is measured on a maintainer's machine with `--engine-bench --cold-files`, described there.

## Amendment (#224, 2026-12-13)

Chad chose that an edit inside a playing fade be heard straight away (#198's pull request, ADR-0027), so decision 5 changed how a sounding clip hands over. The look-ahead, the late fades and the timer stay as they were. The clip as it was is no longer cut or shortened: it plays on as it is and fades out over 10 ms from the look-ahead. The clip as it is is written whole at once and fades in over the same 10 ms. Both keep their own fades. The 10 ms lines are not Tracktion's clip fades but a range of the device's reference samples on each clip, which a patch to Tracktion's `FadeInOutNode` multiplies the clip by (`cmake/TracktionPatches.cmake`, patch 5). Edits a frame apart each hand over once the clip they replace has finished coming in. So:

- The consequence that an edit inside a clip's own fade waits for the fade, and a clip removed in its fade in plays on until it is done, no longer holds: each is heard from the look-ahead and the crossing on.
- Clips with too little left for a full fade, and clips that start after the look-ahead, need no rule of their own.
- A loop that goes round before the hand-over no longer leaves a fade to end early: reference samples only go forward, so the next pass plays each clip as it is now. A seek doesn't end a fade either: the crossing happens at its reference samples wherever the playhead has gone, so the clip as it is comes in over 10 ms there as it would have. A stop ends fades at once. So does the device starting again, which starts the reference from 0: the next batch or the timer, whichever comes first, ends every fade made before it, and an edit never hands over after one of them.
- The engine depends on two more patches to the same node than the three listed above: the fade curves (ADR-0027) and this hand-over. `--projection-test` fails with a cut at every edit to a sounding clip without it.
- Neither copy's end changes while it sounds, so the reader patch above no longer matters to edits, but it stays for any change of a clip's end.

`--projection-test` checks that an edit inside each kind of fade plays the new level exactly within the look-ahead and the crossing, and `--transport-test` that edits just before a loop's end leave no gap on the next pass (docs/realtime.md, "Fades on edits").
