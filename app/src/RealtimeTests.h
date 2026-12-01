// CollabGod. Copyright (C) 2026 chadalon and contributors.
// SPDX-License-Identifier: GPL-3.0-or-later

#pragma once

namespace collabgod
{
    /** Tests of the audio thread's rules (`CollabGod --realtime-test`, run by ctest; #28,
        docs/realtime.md): the lock-free queue and handing objects over through it, the rule
        check seeing each kind of break and where it came from, every audio callback being
        marked, late callbacks reported through a queue, live volume and pan changes smoothed,
        and the engine playing clips at rest and through a storm of edits without breaking a
        rule. On simulated sound cards. Prints what failed. Returns the process exit code: 0
        when every check passed. Message thread. */
    int runRealtimeTests();
}
