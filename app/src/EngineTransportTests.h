// CollabGod. Copyright (C) 2026 chadalon and contributors.
// SPDX-License-Identifier: GPL-3.0-or-later

#pragma once

namespace collabgod
{
    /** `CollabGod --transport-test` (ctest's app_transport, #30): the transport on Tracktion, on
        simulated sound cards. Play held until the engine has settled, and stop forgetting it;
        play and seek heard within a block or two; the position moving on, stopping where it is
        heard, staying in the loop, and not moved by dragging an end of the loop; the metronome
        on the beat, accenting bars, following the tempo and time signature (above Tracktion's
        fastest tempo too); a tempo change moving no clip; play coming back after Tracktion
        stops the transport by itself or the output changes; and the commands through the
        bridge, refusals included. Returns the exit code. */
    int runTransportTests();
}
