# ADR-0020: Checking the audio thread's rules by replacing the functions that break them

- **Status:** Accepted
- **Date:** 2026-11-30
- **Deciders:** Chad

## Context

The audio thread must never allocate, lock, wait, or touch the disk (NFR-3, NFR-4, `docs/realtime.md`). A broken rule rarely shows up as a failure: it shows up as an occasional click on someone's machine, long after the change that caused it. #28 asks for a check that flags allocation and locking on the audio thread in tests, and the Phase 0 spikes found that the engine's own code breaks the rules too (`engine-projection` findings 4 and 5), so the check has to see into Tracktion Engine and JUCE, not only the app.

The check has to run in CI, which builds and tests the Release app on Windows, macOS and Linux with three different compilers, and on the maintainers' own machines with their real devices, where the clicks happen.

## Decision

The app marks the audio thread for the length of every audio callback, and replaces the functions that break the rules with ones that count a call made on the marked thread, then do what the original does (`app/src/RealtimeCheck.h`, `app/src/RealtimeHooks.cpp`). On Linux with glibc that is the C library's allocation, locking, waiting and file-opening functions; on Windows and macOS, `operator new` and `delete`. It is on in every build type by default (`COLLABGOD_REALTIME_CHECKS`). `app_realtime` plays a session through the engine at rest and through an edit storm, and fails on any break that is not one of the engine's own, listed in `docs/realtime.md` with what holds the other side.

## Alternatives considered

- **Clang's real-time sanitizer (`-fsanitize=realtime`).** Sees more of the C library, on Linux and macOS, and is maintained by LLVM. It needs Clang 20: not the Mac's Apple Clang, not CI's Clang 15 stand-in for it, and so a second full build of JUCE and Tracktion Engine in CI for one test, about ten more minutes. It also stops at the first break by default, and the engine breaks the rules every block. Worth adding as an extra job if this check misses something that matters.
- **A debug build only.** CI tests the Release build, and so do the maintainers. A check that only runs in a build nobody tests is a check nobody runs.
- **Review and the rules alone.** The engine's breaks are not in code anyone here reviews, and they were found only by measuring.
- **Patch Tracktion Engine to remove its breaks.** Some are worth reporting upstream, but most are its design: reader locks around lists the message thread changes. Carrying patches against a moving `develop` branch costs more than knowing where they are.

## Consequences

- **The builds people download include the check.** The Windows and macOS app replaces C++'s `operator new` and `delete` for every user, not only in tests. That is acceptable because the cost is one check of a thread-local value per allocation, far below the cost of the allocation itself, and because it is what lets the log report a broken rule on the machines where clicks are actually heard. The audio thread pays more only when it breaks a rule anyway.
- **On Linux the whole process goes through the hooks.** Every allocation and every lock in every thread, JUCE's, Tracktion Engine's and the system libraries' included, passes through the app's replacements before reaching the C library. Replacing C library functions has risks of its own: getting the wrong version of a function glibc keeps in two (the condition variables are pinned to their current version for this reason), or clashing with another tool that replaces the same functions. This is why turning the check off has to stay a single build option (`COLLABGOD_REALTIME_CHECKS`), and why Linux is CI's platform, not a shipped one.
- The app's log on a real machine says when the audio thread broke a rule, and `--realtime-stacks` says where, so a click on the Mac can be traced to the plugin or the engine code that caused it.
- The full check exists only on Linux, which the app does not ship on. Windows and macOS see C++ allocation only. Telling the engine's breaks from the app's needs the names of the frames on the stack, which Linux and macOS have and a Windows Release build does not, so on Windows the test prints its counts without judging them. The code on the audio thread is nearly all the same on every platform; the drivers are not.
- AddressSanitizer and anything else that replaces `malloc` needs the check turned off.
- A Tracktion Engine update that adds a break fails `app_realtime` until someone looks at it and adds it to the list, or fixes it. That is the point, but it is work when moving a pin (ADR-0009).

## How we will know

- `app_realtime` catches a break in the app's own code before a person hears it: the first one it finds confirms it, and a click traced on a maintainer's machine to code it should have seen overturns it.
- The late-callback counts on the Windows desktop and the 4-core Mac during edits (#29) say whether the engine's known breaks (E1 to E9) matter in practice. If they do, the next step is upstream reports or patches, not more checking.
- **Revisit if the product uses more than one audio thread.** The check marks only the device's callback thread. Tracktion Engine's worker threads are not marked, which is harmless while the product uses one audio thread (#27), but if #113 moves it to the thread pool the check stops seeing the part of the audio work the workers do, and nothing fails to say so. Before that switch, mark the worker threads or revisit this decision.
