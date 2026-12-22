// CollabGod. Copyright (C) 2026 chadalon and contributors.
// SPDX-License-Identifier: GPL-3.0-or-later

#pragma once

#include <JuceHeader.h>

#include <ostream>

namespace collabgod
{
    /** `CollabGod --projection-test` (ctest's app_projection, #29): the engine projection on
        Tracktion, on simulated sound cards. The examples shared with the page's tests; random
        edits sent batch by batch and the same session rebuilt from nothing, which must read
        back and sound the same; edits while playing heard where they now are; fades on edits
        to sounding clips; headroom; files that cannot be read; clips from files not read
        before (#185). Returns the exit code. */
    int runProjectionTests();

    /** `CollabGod --engine-bench`: what an edit costs as the session grows (100, 1,000 and
        5,000 clips) while playing in real time on a simulated sound card, and what clips cost
        to play from compressed files and stretched, with proxies off. Prints Markdown tables.
        Returns 0 unless it could not run. */
    int runEngineBench();

    /** The same, written to `out` instead of standard output (--edit-check's bench.md). */
    int runEngineBench (std::ostream& out);

    /** `CollabGod --engine-bench --cold-files <folder>` (#185): plays a clip from each of up to
        `maxFiles` audio files found in `folder`, which the bench itself never opens, so that
        files this machine has not read since the disk was connected are read first by the
        engine, as when a project is opened from a slow disk. Half are there when play is
        pressed, with nothing between; the rest are added under the playhead, four a second. It
        counts blocks in which a clip's read missed Tracktion's file cache and blocks the audio
        thread did not finish in time, on a simulated sound card driven at real time, and writes
        Markdown tables to `out`. Returns 0, or 2 if it could not run. */
    int runColdFilesBench (const juce::File& folder, std::ostream& out, int maxFiles = 240);
}
