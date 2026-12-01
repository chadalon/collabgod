// CollabGod. Copyright (C) 2026 chadalon and contributors.
// SPDX-License-Identifier: GPL-3.0-or-later
//
// The counting and stack keeping behind the audio thread's rule check. No JUCE here: this
// runs inside malloc and operator new, before JUCE exists and while it allocates.

#include "RealtimeCheck.h"

#include <algorithm>
#include <atomic>
#include <cassert>
#include <charconv>
#include <cstdlib>
#include <iterator>
#include <memory>

#if defined(_WIN32)
# ifndef NOMINMAX
#  define NOMINMAX
# endif
# ifndef WIN32_LEAN_AND_MEAN
#  define WIN32_LEAN_AND_MEAN
# endif
# include <windows.h>

// After windows.h, which it needs.
# include <dbghelp.h>
# pragma comment(lib, "dbghelp.lib")
#else
# include <cxxabi.h>
# include <dlfcn.h>
# include <execinfo.h>
#endif

namespace collabgod::realtime
{
    namespace
    {
        // Constant-initialised, so the hooks can count before any constructor in the program
        // has run: malloc is called long before main.
        constinit thread_local int audioDepth = 0;
        // Inside the check itself (taking a stack allocates and locks): nothing is counted.
        constinit thread_local int busy = 0;

        constinit std::array<std::atomic<std::int64_t>, numRules> totals {};
        constinit std::atomic<bool> keepStacks { false };

        constexpr int maxFrames = 48;

        struct Slot
        {
            // 0 empty, 1 being written, 2 ready to read.
            std::atomic<int> state { 0 };
            Rule rule = Rule::allocate;
            int numFrames = 0;
            std::uint64_t hash = 0;
            std::array<void*, maxFrames> frames {};
            std::atomic<std::int64_t> times { 0 };
        };

        constinit std::array<Slot, maxStacks> slots {};
        constinit std::atomic<int> nextSlot { 0 };

        int captureFrames (void** frames, int max) noexcept
        {
#if defined(_WIN32)
            return static_cast<int> (CaptureStackBackTrace (0, static_cast<DWORD> (max), frames, nullptr));
#else
            return backtrace (frames, max);
#endif
        }

        std::uint64_t hashOf (void* const* frames, int n, Rule rule) noexcept
        {
            std::uint64_t h = 1469598103934665603ULL ^ static_cast<std::uint64_t> (rule);
            for (int i = 0; i < n; ++i)
            {
                h ^= reinterpret_cast<std::uintptr_t> (frames[i]);
                h *= 1099511628211ULL;
            }
            return h;
        }

        void keepStack (Rule rule) noexcept
        {
            std::array<void*, maxFrames> frames {};
            const int n = captureFrames (frames.data(), maxFrames);
            const auto hash = hashOf (frames.data(), n, rule);

            const int filled = std::min (nextSlot.load (std::memory_order_acquire), maxStacks);
            for (int i = 0; i < filled; ++i)
            {
                auto& slot = slots[static_cast<std::size_t> (i)];
                if (slot.state.load (std::memory_order_acquire) == 2 && slot.hash == hash && slot.rule == rule)
                {
                    slot.times.fetch_add (1, std::memory_order_relaxed);
                    return;
                }
            }

            const int index = nextSlot.fetch_add (1, std::memory_order_acq_rel);
            if (index >= maxStacks)
                return; // full: counted, not kept

            auto& slot = slots[static_cast<std::size_t> (index)];
            slot.state.store (1, std::memory_order_relaxed);
            slot.rule = rule;
            slot.numFrames = n;
            slot.hash = hash;
            slot.frames = frames;
            slot.times.store (1, std::memory_order_relaxed);
            slot.state.store (2, std::memory_order_release);
        }

        std::string hex (std::uintptr_t value)
        {
            std::array<char, 2 + 2 * sizeof (value)> digits {};
            auto* const end = std::to_chars (digits.data(), digits.data() + digits.size(), value, 16).ptr;
            return "0x" + std::string (digits.data(), end);
        }

        std::string hex (const void* p)
        {
            return hex (reinterpret_cast<std::uintptr_t> (p));
        }

#if defined(_WIN32)
        std::string nameOf (void* address)
        {
            static const bool symbolsReady = []
            {
                SymSetOptions (SYMOPT_UNDNAME | SYMOPT_DEFERRED_LOADS);
                return SymInitialize (GetCurrentProcess(), nullptr, TRUE) != FALSE;
            }();

            if (symbolsReady)
            {
                alignas (SYMBOL_INFO) std::array<char, sizeof (SYMBOL_INFO) + 512> storage {};
                auto* symbol = reinterpret_cast<SYMBOL_INFO*> (storage.data());
                symbol->SizeOfStruct = sizeof (SYMBOL_INFO);
                symbol->MaxNameLen = 511;
                DWORD64 displacement = 0;
                if (SymFromAddr (GetCurrentProcess(), reinterpret_cast<DWORD64> (address), &displacement, symbol))
                    return std::string (symbol->Name);
            }

            HMODULE module = nullptr;
            if (GetModuleHandleExA (GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS
                                        | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                                    static_cast<LPCSTR> (address), &module))
            {
                std::array<char, MAX_PATH> path {};
                GetModuleFileNameA (module, path.data(), static_cast<DWORD> (path.size()));
                std::string file (path.data());
                const auto slash = file.find_last_of ("\\/");
                const auto offset =
                    reinterpret_cast<std::uintptr_t> (address) - reinterpret_cast<std::uintptr_t> (module);
                return (slash == std::string::npos ? file : file.substr (slash + 1)) + "+" + hex (offset);
            }

            return hex (address);
        }
#else
        std::string nameOf (void* address)
        {
            Dl_info info {};
            if (dladdr (address, &info) == 0)
                return hex (address);

            std::string library = info.dli_fname != nullptr ? info.dli_fname : "";
            if (const auto slash = library.find_last_of ('/'); slash != std::string::npos)
                library = library.substr (slash + 1);

            if (info.dli_sname == nullptr)
            {
                const auto offset =
                    reinterpret_cast<std::uintptr_t> (address) - reinterpret_cast<std::uintptr_t> (info.dli_fbase);
                return library + "+" + hex (offset);
            }

            int status = 0;
            const std::unique_ptr<char, decltype (&std::free)> demangled (
                abi::__cxa_demangle (info.dli_sname, nullptr, nullptr, &status), &std::free);
            return std::string (status == 0 && demangled != nullptr ? demangled.get() : info.dli_sname) + " (" + library
                   + ")";
        }
#endif

        /** The check's own frames, and the replaced functions it was called from. A frame is
            "function (library)"; only the function is compared. */
        bool isCheckFrame (const std::string& frame)
        {
            const auto paren = frame.rfind (" (");
            const auto fn = paren == std::string::npos ? frame : frame.substr (0, paren);

            for (const char* prefix : { "collabgod::realtime::", "operator new", "operator delete",
                                        "(anonymous namespace)::allocate", "(anonymous namespace)::release" })
                if (fn.starts_with (prefix))
                    return true;

            for (const char* hooked : { "malloc",
                                        "free",
                                        "calloc",
                                        "realloc",
                                        "reallocarray",
                                        "memalign",
                                        "aligned_alloc",
                                        "posix_memalign",
                                        "valloc",
                                        "pvalloc",
                                        "pthread_mutex_lock",
                                        "pthread_mutex_timedlock",
                                        "pthread_mutex_clocklock",
                                        "pthread_rwlock_rdlock",
                                        "pthread_rwlock_wrlock",
                                        "pthread_rwlock_timedrdlock",
                                        "pthread_rwlock_timedwrlock",
                                        "pthread_rwlock_clockrdlock",
                                        "pthread_rwlock_clockwrlock",
                                        "pthread_spin_lock",
                                        "pthread_cond_wait",
                                        "pthread_cond_timedwait",
                                        "pthread_cond_clockwait",
                                        "pthread_join",
                                        "sem_wait",
                                        "sem_timedwait",
                                        "sem_clockwait",
                                        "sched_yield",
                                        "nanosleep",
                                        "clock_nanosleep",
                                        "usleep",
                                        "sleep",
                                        "open",
                                        "open64",
                                        "openat",
                                        "openat64",
                                        "fopen",
                                        "fopen64" })
                if (fn == hooked)
                    return true;

            return false;
        }
    }

    const char* toString (Rule rule) noexcept
    {
        switch (rule)
        {
            case Rule::allocate: return "allocate";
            case Rule::free:     return "free";
            case Rule::lock:     return "lock";
            case Rule::wait:     return "wait";
            case Rule::openFile: return "open a file";
        }
        return "?";
    }

    std::int64_t Counts::total() const noexcept
    {
        std::int64_t sum = 0;
        for (const auto n : byRule)
            sum += n;
        return sum;
    }

    Counts Counts::operator- (const Counts& other) const noexcept
    {
        Counts difference;
        for (std::size_t i = 0; i < byRule.size(); ++i)
            difference.byRule[i] = byRule[i] - other.byRule[i];
        return difference;
    }

    std::string Counts::describe() const
    {
        std::string text;
        for (int i = 0; i < numRules; ++i)
        {
            const auto n = byRule[static_cast<std::size_t> (i)];
            if (n == 0)
                continue;
            if (! text.empty())
                text += ", ";
            text += std::to_string (n) + " " + toString (static_cast<Rule> (i));
        }
        return text.empty() ? "none" : text;
    }

    Counts counts() noexcept
    {
        Counts c;
        for (std::size_t i = 0; i < totals.size(); ++i)
            c.byRule[i] = totals[i].load (std::memory_order_relaxed);
        return c;
    }

    bool Coverage::sees (Rule rule) const noexcept
    {
        switch (rule)
        {
            case Rule::allocate:
            case Rule::free:     return operatorNew || cAllocation;
            case Rule::lock:     return locks;
            case Rule::wait:     return waits;
            case Rule::openFile: return fileOpens;
        }
        return false;
    }

    std::string Coverage::describe() const
    {
        if (! hooksBuilt)
            return "nothing (built with COLLABGOD_REALTIME_CHECKS off)";

        std::string text;
        auto add = [&text] (bool on, const char* what)
        {
            if (! on)
                return;
            if (! text.empty())
                text += ", ";
            text += what;
        };
        add (operatorNew, "operator new and delete");
        add (cAllocation, "malloc and free");
        add (locks, "locks");
        add (waits, "waits");
        add (fileOpens, "opening files");
        return text;
    }

    Coverage coverage() noexcept
    {
        Coverage c;
#if COLLABGOD_REALTIME_CHECKS
        c.hooksBuilt = true;
        c.operatorNew = true; // replaced elsewhere; with glibc, through malloc
# if COLLABGOD_REALTIME_LIBC_HOOKS
        c.cAllocation = true;
        c.locks = true;
        c.waits = true;
        c.fileOpens = true;
# endif
#endif
        return c;
    }

    void enterAudioThread() noexcept
    {
        ++audioDepth;
    }

    void leaveAudioThread() noexcept
    {
        // An unmatched leave is a bug in whoever marks the thread. A Debug build stops on it; a
        // Release build keeps the count from going below zero.
        assert (audioDepth > 0);
        if (audioDepth > 0)
            --audioDepth;
    }

    bool isAudioThread() noexcept
    {
        return audioDepth > 0;
    }

    void broke (Rule rule) noexcept
    {
        if (audioDepth <= 0 || busy > 0) [[likely]]
            return;

        totals[static_cast<std::size_t> (rule)].fetch_add (1, std::memory_order_relaxed);

        if (keepStacks.load (std::memory_order_relaxed))
        {
            ++busy;
            keepStack (rule);
            --busy;
        }
    }

    void setCaptureStacks (bool shouldKeep) noexcept
    {
        if (shouldKeep)
        {
            // The first stack walk loads the unwinder, which allocates and locks: do it here.
            ++busy;
            std::array<void*, 4> frames {};
            captureFrames (frames.data(), static_cast<int> (frames.size()));
            --busy;
        }
        keepStacks.store (shouldKeep, std::memory_order_relaxed);
    }

    bool capturesStacks() noexcept
    {
        return keepStacks.load (std::memory_order_relaxed);
    }

    bool Report::mentions (const std::string& text) const
    {
        for (const auto& frame : frames)
            if (frame.find (text) != std::string::npos)
                return true;
        return false;
    }

    std::string Report::describe (int maxFramesShown) const
    {
        std::string text = "audio thread: " + std::string (toString (rule)) + ", " + std::to_string (times)
                           + (times == 1 ? " time" : " times");
        int shown = 0;
        for (const auto& frame : frames)
        {
            if (shown++ == maxFramesShown)
            {
                text += "\n    ...";
                break;
            }
            text += "\n    " + frame;
        }
        return text;
    }

    std::vector<Report> reports()
    {
        ++busy; // allocates: never counted, even if a test calls it on a marked thread
        std::vector<Report> out;
        const int filled = std::min (nextSlot.load (std::memory_order_acquire), maxStacks);

        for (int i = 0; i < filled; ++i)
        {
            auto& slot = slots[static_cast<std::size_t> (i)];
            if (slot.state.load (std::memory_order_acquire) != 2)
                continue;

            Report report;
            report.rule = slot.rule;
            report.times = slot.times.load (std::memory_order_relaxed);

            std::vector<std::string> names;
            names.reserve (static_cast<std::size_t> (slot.numFrames));
            for (int f = 0; f < slot.numFrames; ++f)
                names.push_back (nameOf (slot.frames[static_cast<std::size_t> (f)]));

            // Leave out the check's own frames at the top of the stack: everything up to the
            // last of them among the first few (some of its frames have no name to match).
            std::size_t first = 0;
            for (std::size_t f = 0; f < names.size() && f < 8; ++f)
                if (isCheckFrame (names[f]))
                    first = f + 1;
            report.frames.assign (std::make_move_iterator (names.begin() + static_cast<std::ptrdiff_t> (first)),
                                  std::make_move_iterator (names.end()));

            out.push_back (std::move (report));
        }

        --busy;
        return out;
    }

    void forgetReports() noexcept
    {
        for (auto& slot : slots)
            slot.state.store (0, std::memory_order_relaxed);
        nextSlot.store (0, std::memory_order_release);
    }
}
