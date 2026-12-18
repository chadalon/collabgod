# ADR-0027: A fade's curve is a power of its position, played by a patch to Tracktion's fade node

- **Status:** Accepted
- **Date:** 2026-12-09 (accepted 2026-12-13)
- **Deciders:** Chad
- **Amended by:** #224: an edit inside a playing fade is heard straight away (see "Edits while playing").

## Context

A clip's fades were only lengths, always straight lines in gain. Most DAWs let a person bend a fade's curve by dragging, and Chad asked for that on #186 (#198). A person drags the curve itself up or down; the handle sets only the length, as before (Chad, on #198's pull request: dragging the handle both ways at once was too easy to do by mistake, and confusing where the two handles meet). The bend has to be one number per fade that a drag can change continuously, that the page can draw in its clip shader, that the engine can compute on the audio thread, and that is exactly the same in the page, the reference projection (`packages/interface/src/engine/reference.ts`) and the app, so that what is drawn is what plays (ADR-0023).

Tracktion Engine has no continuous fade. A clip's fade has one of four fixed shapes (`AudioFadeCurve`: linear, convex, concave and S-curve), applied by `FadeInOutNode`, which `createFadeNodeForClip` puts after every clip that has a fade. So the engine has to be changed in one of two ways: patch how it applies a clip's fades (`cmake/TracktionPatches.cmake`, ADR-0009), or draw each fade as automation of something that changes the clip's gain.

Whichever it is must keep working with the fades the projection adds when a sounding clip is edited (#29, `docs/realtime.md`, "Fades on edits"): an edit fades the clip as it was out over 10 ms and the clip as it is in, and a clip that enters inside its own fade out is turned down to where that fade has got to and fades out along the same line from there.

## Decision

**The curve.** Each fade has a curve from −1 to +1, 0 a straight line. A fade's level at `t`, from 0 at its silent end to 1 at its full one, is `t^k` with `k = 2^(−3 × curve)`: from `t^8` at −1 (bowed down: quiet for longer) through `t` at 0 to `t^(1/8)` at +1 (bowed up: loud sooner). A fade out is a fade in played backwards, so dragging either curve up bows it up. `fadeExponent` and `fadeGain` in `packages/session/src/values.ts` are the page's, the reference's and the shader's; `EngineProjection::fadePower` and `fadeGain` are the app's. `app/test/projection/09-fade-curves.json` holds levels worked out by the page's formula, which the page's tests hold the reference to, and which `--projection-test` holds the app's formula and what Tracktion plays to.

**The engine.** A patch to Tracktion's `FadeInOutNode` (`cmake/TracktionPatches.cmake`, patch 4, to be reported upstream with #182) gives the node a power for each fade, raises the fade's position to it for each sample, and leaves Tracktion's own shapes as they were when the power is 1. `createFadeNodeForClip` reads each clip's powers from two properties of its state, `collabgodFadeInPower` and `collabgodFadeOutPower`, which `EngineProjection` writes. On the audio thread the patch is `std::pow` on each sample of a fade, for each channel: no allocation, no lock, no wait.

**Edits while playing.** An edit made while the playhead is inside a clip's own fade is heard straight away (#224, Chad's choice on #198's pull request, as DAWs do). From the look-ahead on, the clip as it was fades out over 10 ms and the clip as it is, whole, fades in over the same 10 ms, each keeping its own fades and curves, so the sound moves in a straight line from the old curve's level to the new one's and carries on along the new curve. The 10 ms lines are a second patch to the same node (`cmake/TracktionPatches.cmake`, patch 5), in the device's reference samples, multiplied onto the curve; `docs/realtime.md`, "Fades on edits", has the rest. On the cloud machine the new curve plays from about 40 ms after the edit reaches the engine: the look-ahead, which is longer where graph rebuilds are slower.

Until #224, the crossing was made of each copy's own fades, cut to fit. Tracktion's fades always start from silence and end at full level, so an edit inside a clip's fade in waited for the fade in to end, and one inside its fade out for the clip's end (or the loop's): a curve dragged in a fade out as long as the clip wasn't heard until the next pass. This record kept that rule when it was accepted; #224 changed it.

## Alternatives considered

- **Each fade as clip gain automation.** Tracktion has no automatable gain on a clip itself, so each clip would need a plugin of its own (a volume plugin in its plugin list), and each fade a curve of automation points on it: a node per clip in every graph, and points to write again whenever a clip moves, is trimmed or has its fade changed. Automation is read once a block, or in Tracktion's sub-blocks, so a fade is a staircase of straight lines between block edges, not the curve: a fade at +1 rises most of the way in its first few milliseconds, which a block-rate value cannot follow, and the page's reference could not compute exactly what plays. A clip that an edit cuts or enters inside its fade would need its automation rewritten too. More moving parts on the message thread and in the graph, and only an approximation of what is drawn.
- **Tracktion's four fixed shapes.** No patch, but not continuous: a drag up or down would snap between four shapes, which is not what #198 asks for, and none of them can be extended with a fifth without the same patch.
- **Another family of curves.** An exponential or a sine-based curve, or a power curve over a different range. Each has the same cost in the shader and on the audio thread. The power curve is what the issue proposed, is one `pow`, and is self-similar, which makes the edit fades inside a fade out exact. Its range is three octaves either way: Chad chose to keep it after trying the curves on Windows (#198's pull request).

## Consequences

- At rest, what is drawn is what plays, sample by sample: `--projection-test` renders a clip with each extreme of each fade through Tracktion and finds the level within 0.002 of the curve at every point it checks (under 0.000001 at the time of writing). While an edit crosses over, it doesn't: for those 10 ms the level moves in a straight line from the old values' to the new ones' ("Edits while playing").
- Another Tracktion patch to carry, report upstream and check when the pin moves. Configure warns when a patch stops matching, and `--projection-test` fails if this one stops working: without it every fade plays straight.
- A clip's fade powers live in Tracktion's clip state under our own property names, which Tracktion does not know, so changing one does not rebuild the graph by itself: `EngineProjection` asks for the rebuild.
- `app_realtime` plays clips with fades curved both ways and straight in turn through its storm of edits, so the rule check covers the patch.
- A fade bowed far up has a steep start: at +1, a fade of half a second to a second reaches about a quarter of its level in its first sample at 44.1 kHz, and a fade out falls from there to silence in its last. That is the curve a person drew, but it is close to a cut at the fade's silent end. Chad kept the range of three octaves after trying it on Windows; if it sounds too extreme in use, see below.
- The project file holds two more numbers per clip: format version 2 (`docs/project-format.md`). Older projects open with straight fades.
- The range of three octaves is part of the project file's contract. A project stores each fade's curve, from −1 to +1, not its exponent, so the range decides what a stored curve sounds like. Changing it would change how every saved fade sounds, and what every undo step in a saved history puts back. So a change to the range needs a new format version and a migration that rescales every stored curve, including those in the undo and redo history, to keep its exponent (`docs/project-format.md`).

## How we will know

People drag curves on Windows and macOS and listen (the manual checks in #198's pull request). If the curves at either end sound too extreme, too close to a cut at +1 or to silence at −1, the range in octaves (`FADE_CURVE_OCTAVES`) is the number to change, in the session, the reference and the app together, with `09-fade-curves.json` written again, and with a new project format version whose migration rescales every stored curve (see Consequences). If Tracktion takes the patch upstream, or adds continuous fades of its own, the patch goes and the projection writes whatever Tracktion then offers.
