// CollabGod. Copyright (C) 2026 chadalon and contributors.
// SPDX-License-Identifier: GPL-3.0-or-later

#pragma once

#include <array>
#include <cstdint>
#include <string>
#include <vector>

// Which hooks this platform has (RealtimeHooks.cpp). On Linux with glibc the app replaces the C
// library's allocation, locking, waiting and file-opening functions; elsewhere only C++'s
// operator new and delete. <cstdint> above brings in glibc's __GLIBC__ where there is one.
#ifndef COLLABGOD_REALTIME_LIBC_HOOKS
# if defined(__linux__) && defined(__GLIBC__)
#  define COLLABGOD_REALTIME_LIBC_HOOKS 1
# else
#  define COLLABGOD_REALTIME_LIBC_HOOKS 0
# endif
#endif

#ifndef COLLABGOD_REALTIME_CHECKS
# define COLLABGOD_REALTIME_CHECKS 1
#endif

/**
    The audio thread's rule check (#28, docs/realtime.md): it notices when code on the audio
    thread allocates or frees memory, takes a lock, waits, or opens a file, and counts it.

    The audio thread is marked: EngineHost marks every audio callback, from before Tracktion's
    callback to after it, and a test marks its own code with ScopedAudioThread. The app replaces
    the functions that break the rules with ones that check the mark first (RealtimeHooks.cpp).
    What it can see depends on the platform; see Coverage.

    Everything here is safe to call from any thread. Nothing in it locks or allocates, except
    takeReports, which is for the message thread.
*/
namespace collabgod::realtime
{
    /** What the audio thread must not do. */
    enum class Rule : int
    {
        allocate, // malloc, operator new and the rest
        free, // free, operator delete
        lock, // a mutex, read-write lock or spin lock that can wait
        wait, // a condition variable, semaphore, sleep, yield or join
        openFile, // open, openat, fopen
    };

    constexpr int numRules = 5;

    const char* toString (Rule) noexcept;

    /** How many times the audio thread has broken each rule since the app started. */
    struct Counts
    {
        std::array<std::int64_t, numRules> byRule {};

        std::int64_t operator[] (Rule r) const noexcept { return byRule[static_cast<std::size_t> (r)]; }
        std::int64_t total() const noexcept;
        Counts operator- (const Counts&) const noexcept;
        /** "3 allocate, 1 lock", or "none". */
        std::string describe() const;
    };

    Counts counts() noexcept;

    /** Which rules this build can see broken, on this platform. */
    struct Coverage
    {
        bool hooksBuilt = false; // COLLABGOD_REALTIME_CHECKS was on (the default)
        bool operatorNew = false; // C++ allocation (operator new and delete, not the aligned forms)
        bool cAllocation = false; // malloc, calloc, realloc, free and the aligned C forms
        bool locks = false; // pthread mutexes, read-write and spin locks
        bool waits = false; // condition variables, semaphores, sleeping, yielding, joining
        bool fileOpens = false; // open, openat, fopen

        bool sees (Rule) const noexcept;
        std::string describe() const;
    };

    Coverage coverage() noexcept;

    /** Marks the calling thread as the audio thread until leaveAudioThread. Nests. */
    void enterAudioThread() noexcept;
    void leaveAudioThread() noexcept;
    bool isAudioThread() noexcept;

    /** Marks the calling thread as the audio thread for the scope's lifetime. */
    class ScopedAudioThread
    {
    public:
        ScopedAudioThread() noexcept { enterAudioThread(); }
        ~ScopedAudioThread() { leaveAudioThread(); }
        ScopedAudioThread (const ScopedAudioThread&) = delete;
        ScopedAudioThread& operator= (const ScopedAudioThread&) = delete;
        ScopedAudioThread (ScopedAudioThread&&) = delete;
        ScopedAudioThread& operator= (ScopedAudioThread&&) = delete;
    };

    /** Keep the call stacks of rule breaks, to say who broke the rule. Off by default: taking a
        stack is slow, and on the audio thread it is itself a dropout. Tests and
        --realtime-stacks turn it on. The first maxStacks different stacks are kept; after that
        breaks are only counted. Turning it on also warms up the stack walker, which allocates
        the first time it runs: call it from the message thread. */
    void setCaptureStacks (bool) noexcept;
    bool capturesStacks() noexcept;
    constexpr int maxStacks = 64;

    /** One place on the audio thread that broke a rule. */
    struct Report
    {
        Rule rule = Rule::allocate;
        /** How many times this stack broke it. */
        std::int64_t times = 0;
        /** Innermost first, as "function (library)" or an address. The check's own frames are
            left out. */
        std::vector<std::string> frames;

        /** Whether any frame's text contains `text`. */
        bool mentions (const std::string& text) const;
        std::string describe (int maxFrames = 16) const;
    };

    /** The stacks kept so far, with names looked up, in the order they were first seen. Their
        counts go on rising while the audio thread runs. Message thread: this allocates. */
    std::vector<Report> reports();

    /** Forgets the stacks kept, so the next breaks are kept again. Only while no thread is in
        an audio callback (a test between its parts): the audio thread writes them unlocked. */
    void forgetReports() noexcept;

    /** What the hooks call: counts the break if the calling thread is the audio thread. */
    void broke (Rule) noexcept;
}
