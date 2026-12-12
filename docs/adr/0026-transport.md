# ADR-0026: The transport is personal, sent as engine commands, and reported in every frame

- **Status:** Proposed
- **Date:** 2026-12-05
- **Deciders:** Chad

## Context

#30 adds play, stop, seek, a loop range, one tempo and time signature per project, and a metronome. The tempo and time signature are already session values with their own operations (`tempo.set`, `timeSignature.set`). Play state, the playhead, the loop and the metronome are each person's own (ADR-0005, ADR-0013): two members hear the project from wherever they like. The engine is a projection of the session, one way (ADR-0023), and the page sends it at most one batch of commands a display frame. The webview-ui spike found that the app's display refresh and the page's do not line up, so anything animated must follow timestamps (finding 6), and that Tracktion stops its transport by itself when a MIDI device scan finds a change (#101, #125).

Tracktion's tempo calls move clips to keep their beat, cap the tempo at 300, hand loop changes to the playing playhead only every tenth tick of a timer, and report an "audible" time that the graph never updates.

## Decision

1. **The transport is personal and lives in the page.** `Transport` (`packages/interface/src/transport.ts`) keeps play, the playhead and the loop in ticks, and the metronome, and is never an operation, never in the session and never in the project file. The tempo and time signature are edits to the session, so they reach everyone and can be undone.
2. **It reaches the engine as bridge commands** in the frame's batch: `transportPlay`, `transportStop`, `transportSeek` and `transportLoop` (in seconds) and `metronome`. The session's tempo and time signature reach it through the projection as `timelineSet`, which the readback includes. A tempo change is one batch: `timelineSet`, a `clipSet` for every clip, and the playhead and loop at their new places in seconds. The engine moves no clip itself when the tempo changes.
3. **The app's `EngineTransport` carries the commands out.** Play goes through `EngineHost::whenSettled`; a play asked for earlier waits, and a stop forgets it. A loop change is applied to the playing playhead at once. The playhead follows the loop as a DAW's does: from before the loop it plays into it and then loops, and from the loop's end or later it plays on; a seek or play goes where it was asked. Tracktion's own loop clamps a seek into the loop and starts play at the loop's start, so the app sets Tracktion's loop only after placing the playhead, and only while the playhead is before the loop's end. Above Tracktion's 300 the engine is given the same beat length as a slower tempo on a shorter note value. If Tracktion stops the transport while the person wants it playing, it plays again from where it was heard, through `whenSettled`, and counts it. Where play starts is kept by `EngineTransport` itself, never read back from Tracktion's transport position: Tracktion's timer sets that to an audible time only the running audio updates, so while the output is not running, as while it changes or a MIDI rescan settles, it goes back to an earlier place. Tracktion also keeps its playhead's count of samples when the output's sample rate changes, which read at the new rate is somewhere else, so `EngineTransport` puts the playhead back where it was last heard when the rate changes. The transport never stops by itself.
4. **Every frame reports the transport**: playing, waiting, the position being heard (the playhead less the graph's and the output's latency, never before where play or a seek started), the loop and the metronome. The page draws the playhead from that position and the frame's timestamp by the clock, easing small differences and jumping on large ones.
5. **The metronome is Tracktion's click**, on the tempo sequence the projection sets, accenting the first beat of each bar.

## Alternatives considered

- **Make the transport shared, as an operation.** Each member would move everyone's playhead. Following another member's playback is a separate feature, which can be built on presence later without changing the session.
- **Keep the transport in the app and give the page functions to call.** A seek or play would not travel with the frame's other commands, and a tempo change could not move the clips and the playhead in the same batch.
- **Let Tracktion keep clips on their beats when the tempo changes.** The engine would decide clip positions, which only the session may do, and the readback would then disagree with what the page sent.
- **Count frames to move the playhead.** The two refresh rates drift; the spike saw it judder.

## Consequences

- A seek or play reaches the engine within a display frame and is heard after the graph and the output's latency. The engine's position runs a block or two behind, which the page's clock hides.
- A tempo change rewrites every clip, which costs a graph rebuild at the session's size, as any batch does.
- A click on the ruler sends one seek; a drag there zooms and pans the view and never seeks (#187). A loop a person drags in the ruler's loop band sends a loop command for every new grid position; each is cheap, since no graph is rebuilt.
- The playhead and loop are lost when the app closes; keeping them between sessions would be a personal setting, not the project file.

## How we will know

`CollabGod --transport-test` (ctest's `app_transport`) checks play waiting for settling, latency in blocks, the loop, the click's spacing at several tempos and time signatures, no clip moving on a tempo change, and play coming back after Tracktion stops it. What it cannot check: how a seek and the click sound on a real machine, and whether the playhead or the interface visibly freeze when the output device changes during playback (#27). Those are manual checks on #30.
