// CollabGod. Copyright (C) 2026 chadalon and contributors.
// SPDX-License-Identifier: GPL-3.0-or-later

#pragma once

#include <JuceHeader.h>

namespace collabgod
{
    /**
        `CollabGod --edit-check` (#29): the manual check of "edits during playback never cause
        a dropout", made into one command that a person runs on their own machine and that
        writes everything it found to a folder.

        It plays a session it generates (tones, so any click in the output is a fault) on the
        output the person chose in the app, and edits it as the page would: through the bridge's
        command batches into EngineProjection. Three phases, each played twice, the second time
        with every other CPU kept busy as a repeatable stand-in for other apps:

        - still: playing, no edits, for the late callbacks this machine has anyway;
        - edits: about ten edits a second, like a person dragging clips;
        - storm: an edit every display frame, at the clips the playhead is in, with tracks
          removed and added, so nearly every edit fades.

        For each it counts late callbacks, the driver's dropouts, fades, batches and graph
        rebuild times, records what the engine played, and finds clicks and gaps in it. Then
        it runs the engine bench. It writes report.md (to paste into the issue), results.json,
        output.wav (to listen to), bench.md and log.txt, and says whether it passed.

        `--simulated-audio` runs it on a simulated sound card: ctest's app_edit_check, with
        short phases, keeps it working. Timing on a simulated card is only informational.

        `args` are the app's command line; `version` the app's version line. Returns 0 if it
        passed, 1 if it found a problem, 2 if it could not run.
    */
    int runEditCheck (const juce::StringArray& args, const juce::String& version);

    /** The --help lines for --edit-check and its options. */
    juce::String editCheckUsage();
}
