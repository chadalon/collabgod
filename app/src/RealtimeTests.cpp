// CollabGod. Copyright (C) 2026 chadalon and contributors.
// SPDX-License-Identifier: GPL-3.0-or-later
//
// `CollabGod --realtime-test` (#28, docs/realtime.md): the lock-free queue, the audio thread's
// rule check, and the engine run under that check at rest and during a storm of edits while it
// plays. On simulated sound cards, never the machine's own. Where the test calls the audio
// callback itself, it does so from a thread of its own, as a driver would.

#include "RealtimeTests.h"

#include "EditCheck.h"
#include "EngineHost.h"
#include "EngineProjection.h"
#include "Log.h"
#include "RealtimeCheck.h"
#include "RealtimeQueue.h"
#include "SimulatedAudio.h"

#include <iostream>
#include <mutex>
#include <thread>

namespace te = tracktion;

namespace collabgod
{
    // Outside the anonymous namespace and never inlined, so the stack a test keeps has this name
    // in it (on Linux the app exports its names for that; see app/CMakeLists.txt).
#if JUCE_MSVC
    __declspec (noinline) char* realtimeTestAllocatesOnPurpose (std::size_t size);
    __declspec (noinline) char* realtimeTestAllocatesOnPurpose (std::size_t size)
#else
    [[gnu::noinline]] char* realtimeTestAllocatesOnPurpose (std::size_t size);
    [[gnu::noinline]] char* realtimeTestAllocatesOnPurpose (std::size_t size)
#endif
    {
        // operator new, which the check sees on every platform. Not a tail call, which would
        // leave no frame of this function on the stack.
        auto* p = new char[size];
        static_cast<volatile char*> (p)[0] = 1;
        return p;
    }

    namespace
    {
        namespace rt = realtime;

        struct Results
        {
            int passed = 0;
            int failed = 0;

            bool expect (bool condition, const juce::String& what)
            {
                if (condition)
                    ++passed;
                else
                {
                    ++failed;
                    std::cout << "FAIL " << what << std::endl;
                }
                return condition;
            }
        };

        void say (const juce::String& line)
        {
            std::cout << line << std::endl;
        }

        struct TempFolder
        {
            TempFolder() : folder (juce::File::createTempFile ("collabgod-realtime-test")) { folder.createDirectory(); }
            ~TempFolder() { folder.deleteRecursively(); }
            TempFolder (const TempFolder&) = delete;
            TempFolder& operator= (const TempFolder&) = delete;
            TempFolder (TempFolder&&) = delete;
            TempFolder& operator= (TempFolder&&) = delete;
            juce::File folder;
        };

        /** How long a test waits for the engine to settle: past the time settling waits for
            Tracktion's first MIDI device list when it never sees it, so that a Tracktion that
            stops showing it still settles here, and app_audio says why (#192). */
        constexpr int settleWaitMs = static_cast<int> (EngineHost::firstMidiListMaxMs + EngineHost::settleMaxMs) + 2000;

        bool pumpUntil (const std::function<bool()>& done, int timeoutMs = 5000)
        {
            const auto end = juce::Time::getMillisecondCounter() + static_cast<juce::uint32> (timeoutMs);
            while (! done())
            {
                if (juce::Time::getMillisecondCounter() > end)
                    return false;
                juce::MessageManager::getInstance()->runDispatchLoopUntil (5);
            }
            return true;
        }

        void pumpFor (int ms)
        {
            pumpUntil ([] { return false; }, ms);
        }

        /** Whether this platform names the frames of a kept stack (testCheckSeesBreaks finds out).
            Telling the engine's known breaks from the app's needs names, so the engine run is a
            gate only where it has them: Linux, where the app exports its names, and macOS. */
        bool framesAreNamed = false;

        /** Somewhere the compiler cannot prove nobody reads, so an allocation is not optimised away. */
        void* volatile sink = nullptr;

        /** What the audio thread broke while `fn` ran. */
        template<typename Fn>
        rt::Counts brokenDuring (const Fn& fn)
        {
            const auto before = rt::counts();
            fn();
            return rt::counts() - before;
        }

        /** Runs `fn` on a new thread marked as the audio thread, and waits for it. */
        template<typename Fn>
        void onAudioThread (const Fn& fn)
        {
            std::thread audio (
                [&fn]
                {
                    const rt::ScopedAudioThread marked;
                    fn();
                });
            audio.join();
        }

        //==============================================================================
        void testQueue (Results& r)
        {
            say ("The queue");

            r.expect (RealtimeQueue<int> (5).capacity() == 8 && RealtimeQueue<int> (8).capacity() == 8
                          && RealtimeQueue<int> (0).capacity() == 1,
                      "capacity rounds up to a power of two");

            RealtimeQueue<int> q (4);
            int out = -1;
            r.expect (! q.pop (out) && out == -1, "an empty queue pops nothing and leaves the value alone");
            bool allIn = true;
            for (int i = 0; i < 4; ++i)
                allIn = q.push (i) && allIn;
            r.expect (allIn && ! q.push (99), "a full queue refuses a message without waiting");
            r.expect (q.sizeApprox() == 4, "and holds what it took");

            bool inOrder = true;
            for (int i = 0; i < 4; ++i)
                inOrder = q.pop (out) && out == i && inOrder;
            r.expect (inOrder && ! q.pop (out), "messages come out in the order they went in");

            // Round and round, past the end of its slots many times.
            bool wraps = true;
            for (int i = 0; i < 10000; ++i)
            {
                wraps = q.push (i) && q.push (i + 1) && wraps;
                int a = 0, b = 0;
                wraps = q.pop (a) && q.pop (b) && a == i && b == i + 1 && wraps;
            }
            r.expect (wraps, "it wraps round its slots");

            std::vector<int> seen;
            seen.reserve (4);
            q.push (7);
            q.push (8);
            r.expect (q.popAll ([&seen] (int v) { seen.push_back (v); }) == 2 && seen == std::vector<int> { 7, 8 },
                      "popAll takes everything queued, oldest first");

            // One thread pushes, another pops, as fast as they can: every message arrives, once,
            // in order.
            constexpr std::uint32_t total = 2000000;
            RealtimeQueue<std::uint32_t> pipe (64);
            std::atomic<bool> ordered { true };
            std::atomic<std::uint32_t> received { 0 };

            std::thread consumer (
                [&]
                {
                    std::uint32_t expected = 0, v = 0;
                    while (expected < total)
                    {
                        if (! pipe.pop (v))
                            continue;
                        if (v != expected)
                            ordered = false;
                        ++expected;
                    }
                    received = expected;
                });

            for (std::uint32_t i = 0; i < total;)
                if (pipe.push (i))
                    ++i;
            consumer.join();
            r.expect (received == total && ordered, "two threads: 2,000,000 messages through 64 slots, all in order");

            // Neither end breaks a rule, so the audio thread can be either.
            if (rt::coverage().hooksBuilt)
            {
                RealtimeQueue<int> q2 (16);
                const auto broken = brokenDuring (
                    [&]
                    {
                        onAudioThread (
                            [&]
                            {
                                int v = 0;
                                for (int i = 0; i < 1000; ++i)
                                {
                                    q2.push (i);
                                    q2.pop (v);
                                }
                                q2.push (1);
                                q2.popAll ([] (int) {});
                            });
                    });
                r.expect (broken.total() == 0, "pushing and popping on the audio thread breaks no rule: "
                                                   + juce::String (broken.describe()));
            }
        }

        /** Objects made on the message thread, used on the audio thread, deleted back on the
            message thread: the hand-over docs/realtime.md describes. */
        void testHandOver (Results& r)
        {
            say ("Handing an object to the audio thread and back");

            struct Settings
            {
                std::vector<float> curve; // allocated: the audio thread must never make or free one
            };

            RealtimeQueue<Settings*> toAudio (8), toDelete (8);
            std::atomic<bool> stop { false };
            std::atomic<int> swaps { 0 };
            std::atomic<float> lastRead { 0.0f };

            const auto before = rt::counts();
            std::thread audio (
                [&]
                {
                    const rt::ScopedAudioThread marked;
                    Settings* current = nullptr;
                    while (! stop.load())
                    {
                        Settings* next = nullptr;
                        while (toAudio.pop (next))
                        {
                            // The old one goes back to be deleted. The queue back is as large as
                            // the queue in, and the test empties it while waiting, so there is room.
                            if (current != nullptr)
                                toDelete.push (current);
                            current = next;
                            swaps.fetch_add (1);
                        }
                        if (current != nullptr)
                            lastRead = current->curve.back();
                        std::this_thread::yield();
                    }
                    if (current != nullptr)
                        toDelete.push (current);
                });

            int sent = 0, deleted = 0;
            const auto deleteReturned = [&deleted] (Settings* s)
            {
                delete s;
                ++deleted;
            };

            while (sent < 200)
            {
                auto* s = new Settings { std::vector<float> (256, static_cast<float> (sent)) };
                if (toAudio.push (s))
                    ++sent;
                else
                    delete s;
                toDelete.popAll (deleteReturned);
                std::this_thread::sleep_for (std::chrono::microseconds (200));
            }
            // Keep emptying the queue back while waiting: if the audio thread fell behind, swapping
            // what is still in the queue in fills the queue back, and its last push below needs room.
            // Read the count before emptying, so every push but that last one is already taken out.
            pumpUntil (
                [&]
                {
                    const auto allSwapped = swaps.load() == sent;
                    toDelete.popAll (deleteReturned);
                    return allSwapped;
                },
                2000);
            stop = true;
            audio.join();
            toDelete.popAll (deleteReturned);

            const auto broken = rt::counts() - before;
            r.expect (swaps == 200 && deleted == 200,
                      "every object reached the audio thread and came back to be deleted: "
                          + juce::String (swaps.load()) + " swapped, " + juce::String (deleted) + " deleted");
            r.expect (juce::exactlyEqual (lastRead.load(), 199.0f), "the audio thread ends on the newest");
            if (rt::coverage().hooksBuilt)
                r.expect (broken[rt::Rule::allocate] == 0 && broken[rt::Rule::free] == 0,
                          "the audio thread neither allocated nor freed: " + juce::String (broken.describe())
                              + (rt::coverage().waits ? " (its yield, which the test uses to idle, is a wait)" : ""));
        }

        //==============================================================================
        void testCheckSeesBreaks (Results& r)
        {
            const auto cover = rt::coverage();
            say ("The rule check (sees " + juce::String (cover.describe()) + ")");

            if (! cover.hooksBuilt)
            {
                say ("  SKIP: built with COLLABGOD_REALTIME_CHECKS off");
                return;
            }

            auto outside = brokenDuring (
                [&]
                {
                    sink = new int (1);
                    delete static_cast<int*> (sink);
                    std::mutex m;
                    const std::scoped_lock lock (m);
                });
            r.expect (outside.total() == 0,
                      "nothing is counted off the audio thread: " + juce::String (outside.describe()));

            auto inside = brokenDuring (
                [&]
                {
                    onAudioThread (
                        [&]
                        {
                            sink = new int (1);
                            delete static_cast<int*> (sink);
                        });
                });
            r.expect (inside[rt::Rule::allocate] >= 1 && inside[rt::Rule::free] >= 1,
                      "operator new and delete on the audio thread are counted: " + juce::String (inside.describe()));

            const auto nested = brokenDuring (
                [&]
                {
                    onAudioThread (
                        [&]
                        {
                            {
                                const rt::ScopedAudioThread again;
                            }
                            sink = new int (2); // still marked: the inner scope left only itself
                            delete static_cast<int*> (sink);
                        });
                });
            r.expect (nested[rt::Rule::allocate] >= 1, "marks nest");

            if (cover.cAllocation)
            {
                const auto c = brokenDuring (
                    [&]
                    {
                        onAudioThread (
                            [&]
                            {
                                void* p = std::malloc (16);
                                if (void* grown = std::realloc (p, 64))
                                    p = grown;
                                sink = p;
                                std::free (p);
                                const auto grows = juce::String::repeatedString ("x", 100);
                                juce::ignoreUnused (grows);
                            });
                    });
                r.expect (c[rt::Rule::allocate] >= 3 && c[rt::Rule::free] >= 2,
                          "malloc, realloc, free and a juce::String are counted: " + juce::String (c.describe()));
            }

            if (cover.locks)
            {
                std::mutex m;
                juce::CriticalSection cs;
                const auto c = brokenDuring (
                    [&]
                    {
                        onAudioThread (
                            [&]
                            {
                                m.lock();
                                m.unlock();
                                const juce::ScopedLock sl (cs);
                            });
                    });
                r.expect (c[rt::Rule::lock] == 2,
                          "std::mutex and juce::CriticalSection are counted: " + juce::String (c.describe()));

                const auto tried = brokenDuring (
                    [&]
                    {
                        onAudioThread (
                            [&]
                            {
                                if (m.try_lock())
                                    m.unlock();
                                const juce::ScopedTryLock stl (cs);
                            });
                    });
                r.expect (tried[rt::Rule::lock] == 0,
                          "trying a lock never waits, and is not counted: " + juce::String (tried.describe()));
            }

            if (cover.waits)
            {
                const auto c = brokenDuring (
                    [&]
                    {
                        onAudioThread (
                            [&]
                            {
                                std::this_thread::yield();
                                juce::Thread::sleep (1);
                                juce::WaitableEvent event;
                                event.wait (1);
                            });
                    });
                r.expect (c[rt::Rule::wait] >= 3,
                          "yielding, sleeping and a juce::WaitableEvent are counted: " + juce::String (c.describe()));
            }

#if COLLABGOD_REALTIME_LIBC_HOOKS // fopen is Linux's to check, and MSVC warns about it
            if (cover.fileOpens)
            {
                const TempFolder temp;
                const auto file = temp.folder.getChildFile ("written.txt");
                file.replaceWithText ("x");
                const auto c = brokenDuring (
                    [&]
                    {
                        onAudioThread (
                            [&]
                            {
                                if (auto* f = std::fopen (file.getFullPathName().toRawUTF8(), "r"))
                                    (void) std::fclose (f);
                            });
                    });
                r.expect (c[rt::Rule::openFile] == 1, "opening a file is counted: " + juce::String (c.describe()));
            }

#endif

            // Where: the stacks of the first breaks are kept and named.
            rt::forgetReports();
            rt::setCaptureStacks (true);
            onAudioThread ([] { delete[] realtimeTestAllocatesOnPurpose (24); });
            rt::setCaptureStacks (false);
            const auto kept = rt::reports();
            const auto allocation = std::find_if (kept.begin(), kept.end(), [] (const rt::Report& rep)
                                                  { return rep.rule == rt::Rule::allocate; });
            if (r.expect (allocation != kept.end() && ! allocation->frames.empty(),
                          "the stack of a break is kept: " + juce::String (kept.size()) + " kept"))
            {
                framesAreNamed = allocation->mentions ("realtimeTestAllocatesOnPurpose");
#if JUCE_LINUX || JUCE_MAC
                // Required where CI gates the engine run on names, so the gate cannot quietly
                // switch itself off (stripped symbols, a toolchain change).
                r.expect (framesAreNamed, "and says who broke the rule:\n" + juce::String (allocation->describe (6)));
#else
                say ("  The kept stack (named where this platform can):\n" + juce::String (allocation->describe (6)));
#endif
            }
            rt::forgetReports();
        }

        //==============================================================================
        /** An extra audio callback, run between EngineHost's start and end marks like Tracktion's,
            that breaks the rules when told. */
        struct RuleBreakingCallback final : juce::AudioIODeviceCallback
        {
            void audioDeviceIOCallbackWithContext (const float* const*, int, float* const* outputs, int numOutputs,
                                                   int numSamples, const juce::AudioIODeviceCallbackContext&) override
            {
                for (int i = 0; i < numOutputs; ++i)
                    if (outputs[i] != nullptr)
                        juce::FloatVectorOperations::clear (outputs[i], numSamples);

                marked = rt::isAudioThread();
                if (breakRules.load())
                {
                    sink = new int (3);
                    delete static_cast<int*> (sink);
                }
            }
            void audioDeviceAboutToStart (juce::AudioIODevice*) override {}
            void audioDeviceStopped() override {}

            std::atomic<bool> breakRules { false }, marked { false };
        };

        struct Fixture
        {
            Fixture (const juce::File& folder, SimulatedAudioDeviceType::Clock clock, int audioThreads = 1)
            {
                auto t = std::make_unique<SimulatedAudioDeviceType> (clock);
                type = t.get();
                EngineHost::Options options;
                options.settingsFolder = folder;
                options.systemDevices = false;
                options.extraTypes.push_back (std::move (t));
                options.audioThreadsOverride = audioThreads;
                options.watchForStalls = clock == SimulatedAudioDeviceType::Clock::realTime;
                host = std::make_unique<EngineHost> (std::move (options));
            }

            SimulatedAudioDevice* device() const
            {
                if (auto* d = host->getDeviceManager().getCurrentAudioDevice())
                    return type->findOpenDevice (d->getName());
                return nullptr;
            }

            int render (int blocks) const
            {
                auto* d = device();
                if (d == nullptr)
                    return 0;
                int rendered = 0;
                std::thread audio ([&] { rendered = d->render (blocks); });
                audio.join();
                return rendered;
            }

            SimulatedAudioDeviceType* type = nullptr; // owned by the device manager
            std::unique_ptr<EngineHost> host;
        };

        void testAudioCallbacksAreMarked (Results& r)
        {
            say ("Every audio callback is marked");
            if (! rt::coverage().hooksBuilt)
            {
                say ("  SKIP: built with COLLABGOD_REALTIME_CHECKS off");
                return;
            }

            const ScopedSilentLog silent;
            const TempFolder temp;
            Fixture f (temp.folder, SimulatedAudioDeviceType::Clock::manual);
            RuleBreakingCallback breaker;
            f.host->getDeviceManager().addAudioCallback (&breaker);

            const auto clean = brokenDuring ([&] { f.render (50); });
            r.expect (breaker.marked.load(), "a callback added after the engine's runs on the marked audio thread");
            r.expect (clean.total() == 0, "with nothing playing, the audio callbacks break no rule in 50 blocks: "
                                              + juce::String (clean.describe()));

            breaker.breakRules = true;
            const auto broken = brokenDuring ([&] { f.render (10); });
            breaker.breakRules = false;
            r.expect (broken[rt::Rule::allocate] == 10 && broken[rt::Rule::free] == 10,
                      "a callback that allocates in each of 10 blocks is counted 10 times: "
                          + juce::String (broken.describe()));

            // And the app says so in its log the first time a rule is broken...
            {
                const ScopedLogCapture captured;
                f.host->poll();
                const auto said = captured.lines().joinIntoString ("\n");
                r.expect (said.contains ("The audio thread broke a real-time rule for the first time")
                              && said.contains ("10 allocate, 10 free"),
                          "the log says which rules were broken:\n" + said);
            }

            // ...but not again for the same rules straight away: on Linux the engine breaks some
            // every block, and a line every few seconds would bury the rest of the log.
            {
                breaker.breakRules = true;
                f.render (5);
                breaker.breakRules = false;
                const ScopedLogCapture captured;
                f.host->poll();
                const auto said = captured.lines().joinIntoString ("\n");
                r.expect (! said.contains ("real-time rule"),
                          "the same rules broken again are kept for the next summary, minutes later:\n" + said);
            }

            f.host->getDeviceManager().removeAudioCallback (&breaker);
            const auto after = brokenDuring ([] { sink = new int (4); });
            delete static_cast<int*> (sink);
            r.expect (after.total() == 0, "the mark ends with the callback: the test's own thread is not marked");
        }

        /** --edit-check's rule for late callbacks with busy CPUs: more with edits than chance. */
        void testEditCheckChance (Results& r)
        {
            say ("The edit check fails a phase with edits only on more late callbacks than chance gives");

            const auto near = [] (double a, double b) { return std::abs (a - b) < 1.0e-6; };
            r.expect (near (editCheckChance (11, 10, 20.0, 20.0), 0.5), "11 against 10 is a coin toss: 0.5");
            r.expect (near (editCheckChance (9, 1, 20.0, 20.0), 11.0 / 1024.0), "9 against 1 is 11 in 1,024");
            r.expect (near (editCheckChance (4, 0, 20.0, 20.0), 1.0 / 16.0), "4 against 0 is 1 in 16, so it passes");
            r.expect (near (editCheckChance (1, 0, 20.0, 20.0), 0.5), "1 against 0 is 0.5");
            r.expect (near (editCheckChance (0, 7, 20.0, 20.0), 1.0), "none with edits never fails");
            r.expect (editCheckChance (9, 1, 20.0, 20.0) < editCheckChanceLimit, "9 against 1 fails");
            r.expect (editCheckChance (11, 10, 20.0, 20.0) >= editCheckChanceLimit, "11 against 10 passes");
            // A longer phase with edits is expected to have more.
            r.expect (near (editCheckChance (2, 0, 30.0, 10.0), 0.5625),
                      "2 against 0 in three times as long is 9 in 16");
            r.expect (editCheckChance (200, 100, 20.0, 20.0) < 1.0e-6, "many more is clearly more");
        }

        void testLateCallbackReports (Results& r)
        {
            say ("Late callbacks reach the message thread through a queue");

            struct Slow final : juce::AudioIODeviceCallback
            {
                void audioDeviceIOCallbackWithContext (const float* const*, int, float* const* outputs, int numOutputs,
                                                       int numSamples,
                                                       const juce::AudioIODeviceCallbackContext&) override
                {
                    for (int i = 0; i < numOutputs; ++i)
                        if (outputs[i] != nullptr)
                            juce::FloatVectorOperations::clear (outputs[i], numSamples);
                    // Busy, not asleep, so the check has nothing to count: a slow plugin.
                    const auto until = juce::Time::getMillisecondCounterHiRes() + 25.0;
                    while (juce::Time::getMillisecondCounterHiRes() < until)
                    {
                    }
                }
                void audioDeviceAboutToStart (juce::AudioIODevice*) override {}
                void audioDeviceStopped() override {}
            } slow;

            const TempFolder temp;
            const ScopedSilentLog silent;
            Fixture f (temp.folder, SimulatedAudioDeviceType::Clock::manual);
            f.host->poll();
            f.host->getDeviceManager().addAudioCallback (&slow);
            const auto broken = brokenDuring ([&] { f.render (3); });
            f.host->getDeviceManager().removeAudioCallback (&slow);

            const ScopedLogCapture captured;
            f.host->poll();
            const auto said = captured.lines().joinIntoString ("\n");
            r.expect (said.contains ("3 late audio callbacks") && said.contains ("ms of a 10.0 ms block"),
                      "the log says how many were late and how late:\n" + said);
            r.expect (broken.total() == 0, "reporting a late callback breaks no rule on the audio thread: "
                                               + juce::String (broken.describe()));
        }

        //==============================================================================
        constexpr double sampleRate = 44100.0;

        /** A stereo 24-bit WAV, `seconds` long, made of `sample (channel, index)`. */
        juce::File writeWav (const juce::File& file, double seconds, const std::function<float (int, int)>& sample)
        {
            const auto n = static_cast<int> (seconds * sampleRate);
            juce::AudioBuffer<float> buffer (2, n);
            for (int ch = 0; ch < 2; ++ch)
                for (int i = 0; i < n; ++i)
                    buffer.setSample (ch, i, sample (ch, i));

            file.deleteFile();
            std::unique_ptr<juce::OutputStream> out = std::make_unique<juce::FileOutputStream> (file);
            juce::WavAudioFormat wav;
            const auto writer = wav.createWriterFor (out, juce::AudioFormatWriterOptions()
                                                              .withSampleRate (sampleRate)
                                                              .withNumChannels (2)
                                                              .withBitsPerSample (24));
            if (writer != nullptr)
                writer->writeFromAudioSampleBuffer (buffer, 0, n);
            return file;
        }

        juce::File writeTone (const juce::File& folder, int index)
        {
            const double hz = 110.0 * (1.0 + 0.25 * index);
            return writeWav (folder.getChildFile ("tone-" + juce::String (index) + ".wav"), 1.5,
                             [hz] (int, int i)
                             {
                                 return 0.05f
                                        * static_cast<float> (std::sin (juce::MathConstants<double>::twoPi * hz
                                                                        * static_cast<double> (i) / sampleRate));
                             });
        }

        /** A session for the engine to play: tracks of clips, playing round a loop. */
        struct Session
        {
            static constexpr double loopSeconds = 4.0;

            Session (te::Edit& e, const juce::File& folder, int numTracks, int numClips, bool proxies)
                : edit (e),
                  usesProxies (proxies),
                  random (28)
            {
                for (int i = 0; i < 8; ++i)
                    files.add (writeTone (folder, i));

                edit.ensureNumberOfAudioTracks (numTracks);
                for (int i = 0; i < numClips; ++i)
                    addClip();
            }

            te::AudioTrack* randomTrack()
            {
                const auto tracks = te::getAudioTracks (edit);
                return tracks.isEmpty() ? nullptr : tracks[random.nextInt (tracks.size())];
            }

            te::ClipPosition randomPosition()
            {
                const auto start = random.nextDouble() * (loopSeconds - 0.5);
                const auto length = 0.1 + random.nextDouble() * 1.3;
                return { { te::TimePosition::fromSeconds (start), te::TimeDuration::fromSeconds (length) },
                         te::TimeDuration() };
            }

            void addClip()
            {
                if (auto* track = randomTrack())
                    if (auto clip = track->insertWaveClip ("clip", files[random.nextInt (files.size())],
                                                           randomPosition(), false))
                    {
                        clip->setUsesProxy (usesProxies);
                        // Fades as the projection writes them, curved both ways and straight in
                        // turn, so the rule check covers the fade curve patch (#198).
                        static constexpr double curves[] = { 1.0, -1.0, 0.0 };
                        const auto curve = curves[clipsAdded++ % 3];
                        clip->state.setProperty (EngineProjection::fadeInPowerProperty,
                                                 EngineProjection::fadePower (curve), nullptr);
                        clip->state.setProperty (EngineProjection::fadeOutPowerProperty,
                                                 EngineProjection::fadePower (-curve), nullptr);
                        clip->setFadeIn (te::TimeDuration::fromSeconds (0.03));
                        clip->setFadeOut (te::TimeDuration::fromSeconds (0.03));
                    }
            }

            juce::Array<te::Clip*> allClips() const
            {
                juce::Array<te::Clip*> clips;
                for (auto* track : te::getAudioTracks (edit))
                    clips.addArray (track->getClips());
                return clips;
            }

            void play() const
            {
                auto& transport = edit.getTransport();
                transport.setLoopRange ({ te::TimePosition(), te::TimePosition::fromSeconds (loopSeconds) });
                transport.looping = true;
                transport.setPosition (te::TimePosition());
                // With the metronome on, so its click is under the check too (#30).
                edit.clickTrackEnabled = true;
                transport.play (false);
            }

            /** One random edit of the kind the projection will make (#29). */
            juce::String edit1()
            {
                auto clips = allClips();
                const auto tracks = te::getAudioTracks (edit);

                switch (random.nextInt (9))
                {
                    case 0:
                    case 1:
                        if (! clips.isEmpty())
                            clips[random.nextInt (clips.size())]->setPosition (randomPosition());
                        return "move or resize";
                    case 2:
                        if (! clips.isEmpty())
                            if (auto* track = randomTrack())
                                clips[random.nextInt (clips.size())]->moveTo (*track);
                        return "move to another track";
                    case 3:
                        if (clips.size() > 4)
                            clips[random.nextInt (clips.size())]->removeFromParent();
                        return "remove";
                    case 4: addClip(); return "add";
                    case 5:
                        if (tracks.size() < 12)
                            edit.insertNewAudioTrack (te::TrackInsertPoint::getEndOfTracks (edit), nullptr);
                        return "add a track";
                    case 6:
                        if (tracks.size() > 3)
                            edit.deleteTrack (tracks[random.nextInt (tracks.size())]);
                        return "remove a track";
                    case 7:
                        if (auto* track = randomTrack())
                            if (auto* volume = track->getVolumePlugin())
                                volume->setVolumeDb (static_cast<float> (-30.0 + random.nextDouble() * 30.0));
                        return "volume";
                    default:
                        if (auto* track = randomTrack())
                            if (auto* volume = track->getVolumePlugin())
                                volume->setPan (static_cast<float> (random.nextDouble() * 2.0 - 1.0));
                        return "pan";
                }
            }

            te::Edit& edit;
            const bool usesProxies;
            int clipsAdded = 0;
            juce::Random random;
            juce::Array<juce::File> files;
        };

        struct EngineRun
        {
            rt::Counts atRest, duringEdits;
            std::vector<rt::Report> stacks;
            int edits = 0, restarts = 0;
            juce::int64 late = 0, blocks = 0;
            bool played = false;
        };

        /** Plays a session on a simulated sound card in real time, at rest and then through a
            storm of edits, and counts what the audio thread broke in each. */
        EngineRun runEngine (const juce::File& folder, int audioThreads, bool proxies, double stormSeconds)
        {
            const ScopedSilentLog silent;
            Fixture f (folder, SimulatedAudioDeviceType::Clock::realTime, audioThreads);

            Session session (f.host->getEdit(), folder, 6, 40, proxies);
            EngineRun run;

            pumpUntil ([&] { return f.host->isSettled(); }, settleWaitMs);
            f.host->whenSettled ([&] { session.play(); });
            run.played = pumpUntil ([&] { return f.host->getEdit().getTransport().isPlaying(); }, 3000);
            pumpFor (500); // past the first graph and the first pass of the file reads

            rt::forgetReports();
            rt::setCaptureStacks (true);

            const auto late0 = f.host->lateCallbacks();
            const auto blocks0 = f.device() != nullptr ? f.device()->blocksRendered() : 0;

            run.atRest = brokenDuring ([] { pumpFor (1500); });

            run.duringEdits = brokenDuring (
                [&]
                {
                    const auto end = juce::Time::getMillisecondCounterHiRes() + stormSeconds * 1000.0;
                    while (juce::Time::getMillisecondCounterHiRes() < end)
                    {
                        const int n = 1 + session.random.nextInt (4);
                        for (int k = 0; k < n; ++k)
                            session.edit1();
                        run.edits += n;
                        pumpFor (40); // Tracktion rebuilds its playback graph on the message thread

                        // The transport stops by itself, around Tracktion's MIDI scan (#101,
                        // #125); play on, as the product will have to.
                        if (! f.host->getEdit().getTransport().isPlaying())
                        {
                            ++run.restarts;
                            f.host->getEdit().getTransport().play (false);
                        }
                    }
                    pumpFor (500);
                });

            rt::setCaptureStacks (false);
            run.stacks = rt::reports();
            rt::forgetReports();

            run.late = f.host->lateCallbacks() - late0;
            run.blocks = (f.device() != nullptr ? f.device()->blocksRendered() : 0) - blocks0;
            f.host->getEdit().getTransport().stop (false, false);
            return run;
        }

        juce::String describeStacks (const std::vector<rt::Report>& stacks, int maxStacks = rt::maxStacks)
        {
            juce::String text;
            int shown = 0;
            for (const auto& s : stacks)
            {
                if (shown++ == maxStacks)
                {
                    text << "\n  ... and " << static_cast<int> (stacks.size()) - maxStacks << " more";
                    break;
                }
                text << "\n  " << juce::String (s.describe (12)).replace ("\n", "\n  ");
            }
            return text;
        }

        //==============================================================================
        /**
            Where Tracktion Engine and JUCE break the rules on the audio thread in the product's
            configuration, found by this test and explained in docs/realtime.md ("The engine's own
            code"), each by the id used there. Each is the engine's own code: the app cannot change
            it without patching Tracktion Engine. A break anywhere else fails the test, so a new one
            (a Tracktion Engine update, or the app's own code) is looked at and either fixed or
            added here and to the doc together.
        */
        struct KnownBreak
        {
            const char* id;
            std::vector<rt::Rule> rules;
            /** In the first frame of the stack that is not the C or C++ library's. */
            const char* site;
            /** If set, in one of the few frames below the site: who called it, for a site in JUCE
                that is only known from one caller. */
            const char* caller = nullptr;
            /** If set, in a frame above the site: what the site called that broke the rule. */
            const char* via = nullptr;
            /** Whether the site may be the frame under one frame of this program that has no name.
                Only for a site known to be seen that way: a frame with no name could as well be
                the app's own code, which must never be filed as the engine's (see siteOf). */
            bool underUnnamedFrame = false;
        };

        const std::vector<KnownBreak>& knownEngineBreaks()
        {
            using R = rt::Rule;
            static const std::vector<KnownBreak> known {
                { "E1", { R::lock }, "tracktion::engine::DeviceManager::audioDeviceIOCallbackInternal" },
                { "E2", { R::lock }, "tracktion::engine::DeviceManager::broadcastStreamTimeToMidiDevices" },
                { "E2", { R::lock }, "tracktion::engine::MidiInputDevice::masterTimeUpdate" },
                { "E4", { R::lock }, "tracktion::engine::Edit::updateModifierTimers" },
                { "E4", { R::lock }, "tracktion::engine::EditPlaybackContext::fillNextNodeBlock" },
                { "E4", { R::lock }, "tracktion::engine::LiveMidiInjectingNode::process" },
                // fillNextNodeBlock's last lock. clang inlines it there; GCC keeps it a function and
                // inlines fillNextNodeBlock into its caller instead (#174).
                { "E4", { R::lock }, "tracktion::engine::MidiNoteDispatcher::dispatchPendingMessagesForDevices" },
                { "E5", { R::lock }, "tracktion::engine::AudioScratchBuffer::BufferList::get" },
                // GCC inlines BufferList::get into the constructor that calls it (#174).
                { "E5", { R::lock }, "tracktion::engine::AudioScratchBuffer::AudioScratchBuffer" },
                // The first exitRead on a new lock shrinks its list of reader threads from the 16 the
                // constructor made room for to 4, and the cache makes a new lock each time it takes
                // a file up again: one realloc, so an allocation and never a free (#206).
                { "E6", { R::lock, R::wait, R::allocate }, "juce::ReadWriteLock::", "AudioFileCache" },
                // exitRead's signal, which GCC keeps a function of its own (#174).
                { "E6", { R::lock }, "juce::WaitableEvent::signal", "juce::ReadWriteLock::exitRead" },
                { "E7", { R::lock }, "tracktion::engine::WaveNodeRealTime::processSection", nullptr, "__atomic_" },
                // GCC grows the vector in a local copy of std::vector's code, which has no name (#174).
                { "E8",
                  { R::allocate },
                  "tracktion::engine::LevelMeasurer::Client::updateAllChannels",
                  nullptr,
                  nullptr,
                  true },
                { "E9", { R::wait }, "juce::SpinLock::enter", "CrashStackTracer" },
                { "E9", { R::allocate, R::free }, "juce::", "CrashStackTracer" },
            };
            return known;
        }

        /** A frame of a program or library with no function name: "module+0xoffset"
            (RealtimeCheck's nameOf), not "function (module)". */
        bool isUnnamedIn (const std::string& frame)
        {
            return frame.find ("+0x") != std::string::npos && ! frame.ends_with (")");
        }

        /** The first frame that is not the C or C++ library's own, or an unnamed address.

            An unnamed frame of the program itself ("CollabGod+0x...") is not skipped. Tracktion
            Engine is linked into the app, and on Linux only exported functions have names, so
            such a frame may be the engine's (GCC's local copy of a template, #174) or the app's
            own code in an anonymous namespace. Skipping it would file a break in an app helper
            called from a known engine site as that engine break. knownAs looks under one only
            for a known break that says so. */
        std::size_t siteOf (const rt::Report& report)
        {
            for (std::size_t i = 0; i < report.frames.size(); ++i)
            {
                const auto& f = report.frames[i];
                const bool library = f.starts_with ("std::") || f.starts_with ("void std::") || f.starts_with ("__")
                                     || f.starts_with ("0x") || f.starts_with ("lib")
                                     || f.find (" (lib") != std::string::npos;
                if (! library)
                    return i;
            }
            return report.frames.size();
        }

        bool inFrames (const rt::Report& report, std::size_t from, std::size_t to, const char* text)
        {
            for (auto i = from; i < std::min (to, report.frames.size()); ++i)
                if (report.frames[i].find (text) != std::string::npos)
                    return true;
            return false;
        }

        /** The id of the known break this report is, or empty. */
        juce::String knownAs (const rt::Report& report)
        {
            auto site = siteOf (report);
            if (site >= report.frames.size())
                return {};

            const bool underUnnamedFrame = isUnnamedIn (report.frames[site]);
            if (underUnnamedFrame && ++site >= report.frames.size())
                return {};

            for (const auto& k : knownEngineBreaks())
            {
                if (underUnnamedFrame && ! k.underUnnamedFrame)
                    continue;
                if (std::find (k.rules.begin(), k.rules.end(), report.rule) == k.rules.end())
                    continue;
                if (report.frames[site].find (k.site) == std::string::npos)
                    continue;
                if (k.caller != nullptr && ! inFrames (report, site + 1, site + 5, k.caller))
                    continue;
                if (k.via != nullptr && ! inFrames (report, 0, site, k.via))
                    continue;
                return k.id;
            }
            return {};
        }

        std::vector<rt::Report> unknownBreaks (const std::vector<rt::Report>& stacks)
        {
            std::vector<rt::Report> unknown;
            for (const auto& s : stacks)
                if (knownAs (s).isEmpty())
                    unknown.push_back (s);
            return unknown;
        }

        juce::String knownSeen (const std::vector<rt::Report>& stacks)
        {
            juce::StringArray ids;
            for (const auto& s : stacks)
                if (const auto id = knownAs (s); id.isNotEmpty())
                    ids.addIfNotAlreadyThere (id);
            ids.sort (false);
            return ids.isEmpty() ? juce::String ("none") : ids.joinIntoString (", ");
        }

        void sayRun (const juce::String& what, const EngineRun& run)
        {
            say ("  " + what + ": at rest " + juce::String (run.atRest.describe()) + "; during "
                 + juce::String (run.edits) + " edits " + juce::String (run.duringEdits.describe()) + "; "
                 + juce::String (run.late) + " late of " + juce::String (run.blocks) + " blocks"
                 + (run.restarts == 0 ? juce::String()
                    : run.restarts == 1
                        ? juce::String ("; the transport stopped by itself once and was restarted (#101)")
                        : "; the transport stopped by itself and was restarted " + juce::String (run.restarts)
                              + " times (#101)"));
        }

        void testEngine (Results& r)
        {
            const auto cover = rt::coverage();
            say ("The engine under the check, playing 40 clips on 6 tracks on a simulated sound card");
            if (! cover.hooksBuilt)
            {
                say ("  SKIP: built with COLLABGOD_REALTIME_CHECKS off");
                return;
            }

            const TempFolder temp;

            // What the product plays with (docs/realtime.md): one audio thread (#27, #113) and clips
            // without proxies, so Tracktion plays them with WaveNodeRealTime (#29, engine-projection
            // finding 4). This one is a gate.
            const auto product = runEngine (temp.folder, 1, false, 4.0);
            sayRun ("one audio thread, proxies off", product);
            r.expect (product.played, "the session plays");
            r.expect (product.edits > 40, "edits were made while it played: " + juce::String (product.edits));
            // Every break is one of the engine's own known ones (docs/realtime.md): none in the
            // app's code, and none new in the engine's. The engine's are counted, not failed: they
            // are Tracktion Engine's design, and fixing them means changing it.
            const auto unknown = unknownBreaks (product.stacks);
            if (! framesAreNamed)
                say ("  NOT A GATE HERE: this platform does not name the frames of a stack, so the engine's known "
                     "breaks cannot be told from the app's. CI checks them on Linux and macOS.");
            else
                say ("  known engine breaks seen (docs/realtime.md): " + knownSeen (product.stacks) + ", from "
                     + juce::String (static_cast<int> (product.stacks.size())) + " different stacks");
            r.expect (! framesAreNamed || unknown.empty(),
                      "every rule the audio thread broke, at rest and during the edits, is a known "
                      "one of the engine's: "
                          + juce::String (static_cast<int> (unknown.size())) + " are not" + describeStacks (unknown));
            r.expect (static_cast<int> (product.stacks.size()) < rt::maxStacks,
                      "the check kept every place that broke a rule, so none went unexamined: "
                          + juce::String (static_cast<int> (product.stacks.size())) + " of at most "
                          + juce::String (rt::maxStacks));

            // What docs/realtime.md says the product must not use, measured so the record stays true
            // as Tracktion Engine moves. Printed, not a pass or fail: the counts depend on timing.
            // Where frames have no names every stack looks unknown, so only the counts are printed.
            const auto sayExtra = [] (const EngineRun& run)
            {
                if (! framesAreNamed)
                    return;
                if (const auto extra = unknownBreaks (run.stacks); ! extra.empty())
                    say ("  beyond the known ones:" + describeStacks (extra, 4));
            };

            const auto withProxies = runEngine (temp.folder, 1, true, 3.0);
            sayRun ("one audio thread, Tracktion's default clips (proxies on)", withProxies);
            sayExtra (withProxies);

            const auto pool = runEngine (temp.folder, 2, false, 3.0);
            sayRun ("two audio threads (Tracktion's thread pool), proxies off", pool);
            sayExtra (pool);
        }

        //==============================================================================
        /** The largest change from one sample to the next on either channel, from `from` on. */
        float largestStep (const juce::AudioBuffer<float>& b, int from, int to)
        {
            float largest = 0.0f;
            for (int ch = 0; ch < b.getNumChannels(); ++ch)
                for (int i = juce::jmax (1, from); i < to; ++i)
                    largest = juce::jmax (largest, std::abs (b.getSample (ch, i) - b.getSample (ch, i - 1)));
            return largest;
        }

        /** How long, in ms, channel `ch` took to go from 10% to 90% of its change from `from` on. */
        double rampMs (const juce::AudioBuffer<float>& b, int ch, int from, int to)
        {
            const auto first = b.getSample (ch, from);
            const auto last = b.getSample (ch, to - 1);
            const auto at = [&] (float fraction)
            {
                const auto level = first + fraction * (last - first);
                for (int i = from; i < to; ++i)
                    if ((last < first) ? b.getSample (ch, i) <= level : b.getSample (ch, i) >= level)
                        return i;
                return to;
            };
            return 1000.0 * (at (0.9f) - at (0.1f)) / sampleRate;
        }

        /** A value a person moves live reaches the output as a ramp, not a step: Tracktion's
            volume and pan, which the mixer and the other member's moves go through. */
        void testLiveValuesAreSmoothed (Results& r)
        {
            say ("Live volume and pan changes are smoothed on the audio thread");

            const ScopedSilentLog silent;
            const TempFolder temp;
            Fixture f (temp.folder, SimulatedAudioDeviceType::Clock::manual);
            auto& edit = f.host->getEdit();

            // A steady level, so any step in the output is the change's own.
            const auto steady =
                writeWav (temp.folder.getChildFile ("steady.wav"), 6.0, [] (int, int) { return 0.25f; });
            edit.ensureNumberOfAudioTracks (1);
            auto* track = te::getAudioTracks (edit)[0];
            if (auto clip = track->insertWaveClip (
                    "steady", steady,
                    { { te::TimePosition(), te::TimeDuration::fromSeconds (6.0) }, te::TimeDuration() }, false))
                clip->setUsesProxy (false);
            auto* volume = track->getVolumePlugin();
            if (! r.expect (volume != nullptr, "the track has Tracktion's volume and pan"))
                return;

            pumpUntil ([&] { return f.host->isSettled(); }, settleWaitMs);
            edit.getTransport().setPosition (te::TimePosition());
            edit.getTransport().play (false);
            pumpUntil ([&] { return edit.getTransport().isPlaying(); }, 3000);
            pumpFor (100);

            auto* device = f.device();
            if (! r.expect (device != nullptr, "a simulated device is open"))
                return;

            // The device's block is 441 samples (10 ms); play past the clip's own start first.
            f.render (30);
            const int changeAt = 20 * 441, length = 60 * 441;
            device->startRecording (length);
            f.render (20);
            volume->setVolumeDb (-40.0f); // what moving a fader, or the other member's move, does
            f.render (40);

            const auto& rec = device->getRecording();
            const auto before = largestStep (rec, 1, changeAt);
            const auto during = largestStep (rec, changeAt, length);
            const auto ramp = rampMs (rec, 0, changeAt, length);
            const auto jump = std::abs (rec.getSample (0, changeAt - 1) - rec.getSample (0, length - 1));
            say ("  volume 0 to -40 dB: the level fell by " + juce::String (jump, 3) + "; largest step between samples "
                 + juce::String (during, 5) + " (" + juce::String (before, 5) + " before); 10 to 90% in "
                 + juce::String (ramp, 1) + " ms");
            r.expect (jump > 0.1f, "the change was heard");
            r.expect (during < jump / 50.0f, "no step: the largest change between two samples is under 2% of the "
                                             "whole change");
            r.expect (ramp >= 8.0,
                      "it ramps over at least 8 ms, more than one 441-sample block: " + juce::String (ramp, 1) + " ms");

            // Pan, hard left: the right channel falls, as a ramp.
            volume->setVolumeDb (0.0f);
            f.render (30);
            device->startRecording (length);
            f.render (20);
            volume->setPan (-1.0f);
            f.render (40);

            const auto& panned = device->getRecording();
            const auto panJump = std::abs (panned.getSample (1, changeAt - 1) - panned.getSample (1, length - 1));
            const auto panStep = largestStep (panned, changeAt, length);
            say ("  pan centre to hard left: the right channel fell by " + juce::String (panJump, 3) + "; largest step "
                 + juce::String (panStep, 5) + "; 10 to 90% in "
                 + juce::String (rampMs (panned, 1, changeAt, length), 1) + " ms");
            r.expect (panJump > 0.05f && panStep < panJump / 50.0f, "a pan change is smoothed too");

            edit.getTransport().stop (false, false);
        }
    }

    int runRealtimeTests()
    {
        Results r;
        testQueue (r);
        testHandOver (r);
        testCheckSeesBreaks (r);
        testAudioCallbacksAreMarked (r);
        testEditCheckChance (r);
        testLateCallbackReports (r);
        testLiveValuesAreSmoothed (r);
        testEngine (r);

        std::cout << (r.failed == 0 ? "PASS" : "FAILED") << ": " << r.passed << " passed, " << r.failed << " failed"
                  << std::endl;
        return r.failed == 0 ? 0 : 1;
    }
}
