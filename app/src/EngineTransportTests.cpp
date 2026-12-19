// CollabGod. Copyright (C) 2026 chadalon and contributors.
// SPDX-License-Identifier: GPL-3.0-or-later
//
// `CollabGod --transport-test` (#30). The transport on Tracktion, on simulated sound cards the
// test drives block by block, so the playhead moves only when a test says, and what played can
// be measured sample by sample.

#include "EngineTransportTests.h"

#include "BridgeHost.h"
#include "EngineHost.h"
#include "EngineProjection.h"
#include "EngineTransport.h"
#include "Log.h"
#include "SimulatedAudio.h"

#include <cmath>
#include <iostream>
#include <thread>
#include <utility>

namespace collabgod
{
    namespace
    {
        /** How long a test waits for the engine to settle: past the time settling waits for
            Tracktion's first MIDI device list when it never sees it (#192), as RealtimeTests does. */
        constexpr int settleWaitMs = static_cast<int> (EngineHost::firstMidiListMaxMs + EngineHost::settleMaxMs) + 2000;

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
            TempFolder() : folder (juce::File::createTempFile ("collabgod-transport-test"))
            {
                folder.createDirectory();
            }
            ~TempFolder() { folder.deleteRecursively(); }
            TempFolder (const TempFolder&) = delete;
            TempFolder& operator= (const TempFolder&) = delete;
            TempFolder (TempFolder&&) = delete;
            TempFolder& operator= (TempFolder&&) = delete;
            juce::File folder;
        };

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

        constexpr double sampleRate = 44100.0;
        constexpr int block = 441; // the simulated device's default: 10 ms
        constexpr double blockSeconds = block / sampleRate;

        juce::File writeTone (const juce::File& file, double hz, double seconds)
        {
            const auto n = static_cast<int> (seconds * sampleRate);
            juce::AudioBuffer<float> buffer (2, n);
            for (int i = 0; i < n; ++i)
            {
                const auto v = 0.25f
                               * static_cast<float> (std::sin (juce::MathConstants<double>::twoPi * hz
                                                               * static_cast<double> (i) / sampleRate));
                buffer.setSample (0, i, v);
                buffer.setSample (1, i, v);
            }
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

        //==============================================================================
        /** An engine on a simulated sound card, its projection and transport, and the bridge's side. */
        struct Fixture
        {
            explicit Fixture (const juce::File& folder)
            {
                auto t = std::make_unique<SimulatedAudioDeviceType> (SimulatedAudioDeviceType::Clock::manual);
                type = t.get();
                EngineHost::Options options;
                options.settingsFolder = folder.getChildFile ("settings");
                options.systemDevices = false;
                options.extraTypes.push_back (std::move (t));
                options.watchForStalls = false;
                host = std::make_unique<EngineHost> (std::move (options));
                projection = std::make_unique<EngineProjection> (*host);
                transport = std::make_unique<EngineTransport> (*host);
                bridge = std::make_unique<BridgeHost> (HostSettings {});
                bridge->setProjection (projection.get());
                bridge->setTransport (transport.get());
            }

            ~Fixture()
            {
                transport->stop();
                bridge.reset();
                transport.reset();
                projection.reset();
                host.reset();
            }

            Fixture (const Fixture&) = delete;
            Fixture& operator= (const Fixture&) = delete;
            Fixture (Fixture&&) = delete;
            Fixture& operator= (Fixture&&) = delete;

            SimulatedAudioDevice* device() const
            {
                if (auto* d = host->getDeviceManager().getCurrentAudioDevice())
                    return type->findOpenDevice (d->getName());
                return nullptr;
            }

            bool settle() const
            {
                return pumpUntil ([this] { return host->isSettled(); }, settleWaitMs);
            }

            /** Renders blocks on a thread of its own, as a driver would, then lets the message
                thread run its timers. */
            void render (int blocks) const
            {
                if (auto* d = device())
                {
                    std::thread audio ([d, blocks] { d->render (blocks); });
                    audio.join();
                }
                juce::MessageManager::getInstance()->runDispatchLoopUntil (1);
            }

            /** Renders in steps of a few blocks, letting timers run between, as real time would. */
            void play (int blocks) const
            {
                for (int done = 0; done < blocks; done += 4)
                {
                    render (std::min (4, blocks - done));
                    pumpFor (2);
                }
            }

            /** Records the next `blocks` blocks, rendered one at a time. */
            juce::AudioBuffer<float> record (int blocks) const
            {
                auto* d = device();
                if (d == nullptr)
                    return {};
                d->startRecording (blocks * block);
                for (int i = 0; i < blocks; ++i)
                    render (1);
                return d->getRecording();
            }

            /** Runs a measurement of timing again, up to three times, if Tracktion stopped the
                transport during it (a MIDI rescan, #101), whether or not it has played again yet: what was recorded
                then holds a gap the measurement is not about. Playing again is tested on its own. */
            template<typename Attempt>
            auto unstopped (Attempt attempt, int resumesExpected = 0) const
            {
                for (int tries = 1;; ++tries)
                {
                    const auto before = transport->state().resumes;
                    auto result = attempt();
                    // Every measurement ends playing. Still stopped means Tracktion stopped it and
                    // it has not played again yet, which happens on the message thread a little later.
                    // A measurement that stops it on purpose expects that many plays again, and
                    // fewer means Tracktion played again by itself, as its MIDI device rescan does.
                    const auto stopped = ! transport->state().playing;
                    if ((transport->state().resumes == before + resumesExpected && ! stopped) || tries == 3)
                        return result;
                    log ("Tracktion stopped the transport during a measurement; measuring again");
                    pumpUntil ([this] { return transport->state().playing; }, 3000);
                }
            }

            /** Plays and waits for Tracktion to say it is, past the first graph. */
            bool start()
            {
                if (! settle())
                    return false;
                transport->play();
                pumpUntil ([this] { return transport->state().playing; }, 3000);
                render (2);
                return transport->state().playing;
            }

            juce::var batch (const juce::Array<juce::var>& commands) const
            {
                auto* params = new juce::DynamicObject();
                params->setProperty ("commands", commands);
                return bridge::dispatch (*bridge, bridge::commandBatchFunction, { juce::var (params) });
            }

            void addClip (const juce::String& trackId, const juce::String& id, double start, double length,
                          const juce::File& file) const
            {
                projection->beginBatch();
                if (projection->readback().empty())
                    projection->trackAdd (trackId, "");
                projection->clipAdd ({ id, trackId, start, length, 0.0, 0.0, 0.0, 0.0 }, "hash-" + id,
                                     file.getFullPathName());
                projection->endBatch();
            }

            SimulatedAudioDeviceType* type = nullptr; // owned by the device manager
            std::unique_ptr<EngineHost> host;
            std::unique_ptr<EngineProjection> projection;
            std::unique_ptr<EngineTransport> transport;
            std::unique_ptr<BridgeHost> bridge;
        };

        juce::var command (const juce::String& type, juce::DynamicObject* args = new juce::DynamicObject())
        {
            auto* c = new juce::DynamicObject();
            c->setProperty ("type", type);
            c->setProperty ("args", juce::var (args));
            return juce::var (c);
        }

        float peakOf (const juce::AudioBuffer<float>& b, int from, int count)
        {
            from = juce::jlimit (0, b.getNumSamples(), from);
            count = juce::jlimit (0, b.getNumSamples() - from, count);
            return count > 0 ? b.getMagnitude (from, count) : 0.0f;
        }

        /** The first sample louder than `threshold`, or -1. */
        int firstSound (const juce::AudioBuffer<float>& b, float threshold = 0.01f)
        {
            for (int i = 0; i < b.getNumSamples(); ++i)
                if (std::abs (b.getSample (0, i)) > threshold)
                    return i;
            return -1;
        }

        /** Where each click starts: a sample over `threshold` after at least 30 ms below it. */
        std::vector<int> onsets (const juce::AudioBuffer<float>& b, float threshold = 0.02f)
        {
            std::vector<int> found;
            const int quiet = static_cast<int> (0.03 * sampleRate);
            int lastLoud = -quiet;
            for (int i = 0; i < b.getNumSamples(); ++i)
            {
                if (std::abs (b.getSample (0, i)) <= threshold)
                    continue;
                if (i - lastLoud >= quiet)
                    found.push_back (i);
                lastLoud = i;
            }
            return found;
        }

        juce::String describe (const std::vector<int>& at)
        {
            juce::StringArray s;
            for (auto i : at)
                s.add (juce::String (i / sampleRate, 3));
            return "[" + s.joinIntoString (", ") + "] s";
        }

        /** Whether the clicks are `spacing` seconds apart, to within a millisecond. */
        bool evenlySpaced (const std::vector<int>& at, double spacing)
        {
            if (at.size() < 3)
                return false;
            for (std::size_t i = 1; i < at.size(); ++i)
                if (std::abs ((at[i] - at[i - 1]) / sampleRate - spacing) > 0.001)
                    return false;
            return true;
        }

        //==============================================================================
        void testPlayWaitsForTheEngine (Results& r)
        {
            say ("Play waits for the engine to settle, and stop forgets it");
            const TempFolder temp;
            const ScopedSilentLog silent;

            {
                Fixture f (temp.folder);
                r.expect (! f.host->isSettled(), "the engine has not settled straight after it starts");
                f.transport->play();
                auto s = f.transport->state();
                r.expect (s.waiting && ! s.playing, "play before the engine has settled waits, and does not play");
                r.expect (f.settle(), "the engine settles");
                pumpUntil ([&] { return f.transport->state().playing; }, 3000);
                s = f.transport->state();
                r.expect (s.playing && ! s.waiting, "the play that waited plays once the engine has settled");
            }
            {
                Fixture f (temp.folder);
                f.transport->play();
                f.transport->stop();
                r.expect (! f.transport->state().waiting, "stop forgets a play still waiting");
                f.settle();
                pumpFor (300);
                r.expect (! f.transport->state().playing, "a play followed by stop does not play once settled");
            }
            {
                Fixture f (temp.folder);
                f.settle();
                f.transport->play();
                r.expect (! f.transport->state().waiting, "play once the engine has settled does not wait");
            }
        }

        void testHeardWithinABlock (Results& r)
        {
            say ("Play and seek are heard within a block or two");
            const TempFolder temp;
            const ScopedSilentLog silent;
            Fixture f (temp.folder);
            // A tone from 2 s to 4 s, silence elsewhere.
            f.addClip ("t1", "c1", 2.0, 2.0, writeTone (temp.folder.getChildFile ("tone.wav"), 440.0, 2.0));
            f.settle();

            // Stopped inside the tone: play, and count the blocks until it is heard.
            const auto first = f.unstopped (
                [&]
                {
                    f.transport->stop();
                    f.transport->seek (2.5);
                    f.render (2);
                    f.transport->play();
                    return firstSound (f.record (20));
                });
            r.expect (first >= 0 && first < 3 * block,
                      "play is heard within a block or two of being asked: first sound after " + juce::String (first)
                          + " samples");

            // Playing in the silence: seek into the tone.
            const auto [before, heard] = f.unstopped (
                [&]
                {
                    f.transport->seek (0.5);
                    f.render (4);
                    const auto silence = peakOf (f.record (2), 0, 2 * block);
                    f.transport->seek (3.0);
                    return std::pair { silence, firstSound (f.record (20)) };
                });
            r.expect (before < 0.001f, "nothing sounds before the tone");
            r.expect (heard >= 0 && heard < 3 * block, "a seek while playing is heard within a block or two: after "
                                                           + juce::String (heard) + " samples");

            // Stop is silence from the next block.
            f.transport->stop();
            f.render (2);
            r.expect (peakOf (f.record (4), 0, 4 * block) < 0.001f, "stop is silent");
        }

        void testPositionMovesAndStops (Results& r)
        {
            say ("The position moves on while playing, stops where it is heard, and plays on from there");
            const TempFolder temp;
            const ScopedSilentLog silent;
            Fixture f (temp.folder);
            f.settle();
            f.transport->seek (1.0);
            r.expect (std::abs (f.transport->state().position - 1.0) < 1e-6, "a seek while stopped moves the playhead");
            r.expect (f.start(), "it plays");
            const auto before = f.transport->state().position;
            f.play (100);
            const auto after = f.transport->state().position;
            r.expect (std::abs ((after - before) - 1.0) < 2 * blockSeconds,
                      "a second of audio moves the position on a second: " + juce::String (after - before, 4));

            // What is heard lags the playhead by the output's latency (a block, on this card).
            auto* context = f.host->getEdit().getTransport().getCurrentPlaybackContext();
            const auto playhead = context != nullptr ? context->getPosition().inSeconds() : 0.0;
            r.expect (playhead - after > 0.0 && playhead - after < 3 * blockSeconds,
                      "the position is what is heard: behind the playhead by "
                          + juce::String ((playhead - after) * 1000.0, 1) + " ms");

            f.transport->stop();
            const auto stopped = f.transport->state();
            r.expect (! stopped.playing && std::abs (stopped.position - after) < blockSeconds,
                      "stop leaves the playhead where it was heard: " + juce::String (stopped.position, 4));
            // A real card keeps calling back while stopped, which is when Tracktion's playhead
            // takes the new position; until then its timer would copy the old one back after 200 ms.
            f.render (2);
            pumpFor (300);
            r.expect (std::abs (f.transport->state().position - stopped.position) < 1e-6,
                      "a stopped playhead stays put: " + juce::String (stopped.position, 4) + " then "
                          + juce::String (f.transport->state().position, 4) + ", the context at "
                          + juce::String (playhead, 4));
            r.expect (f.transport->state().resumes == 0, "stopping when asked is not a stop to undo");
            r.expect (f.start(), "it plays again");
            r.expect (std::abs (f.transport->state().position - stopped.position) < 4 * blockSeconds,
                      "play goes on from where it stopped");
        }

        void testLoop (Results& r)
        {
            say ("The loop range");
            const TempFolder temp;
            const ScopedSilentLog silent;
            Fixture f (temp.folder);
            f.settle();
            f.transport->setLoop (true, 1.0, 1.5);
            f.transport->seek (1.0);
            r.expect (f.start(), "it plays");
            double lowest = 1e9, highest = -1e9;
            bool wrapped = false;
            double last = f.transport->state().position;
            for (int i = 0; i < 50; ++i)
            {
                f.play (4);
                const auto p = f.transport->state().position;
                lowest = std::min (lowest, p);
                highest = std::max (highest, p);
                wrapped = wrapped || p < last;
                last = p;
            }
            r.expect (wrapped, "the playhead goes back to the start of the loop");
            r.expect (lowest >= 1.0 - 1e-6 && highest <= 1.5 + 1e-6,
                      "the position stays in the loop: " + juce::String (lowest, 3) + " to "
                          + juce::String (highest, 3));

            f.transport->setLoop (false, 1.0, 1.5);
            f.play (100);
            r.expect (f.transport->state().position > 1.5,
                      "with the loop off it plays on past the loop's end: "
                          + juce::String (f.transport->state().position, 3)
                          + (f.transport->state().playing ? " playing" : " stopped") + ", resumes "
                          + juce::String (f.transport->state().resumes));
            const auto s = f.transport->state();
            r.expect (! s.looping && juce::exactlyEqual (s.loopStart, 1.0) && juce::exactlyEqual (s.loopEnd, 1.5),
                      "the range is kept with the loop off");
        }

        /** Chad's checks on Windows (#187): a seek leaves the loop, play from the loop's start
            does not show the loop's end first, and play or a seek outside the loop plays there. */
        void testLoopFromOutside (Results& r)
        {
            say ("The loop from outside it, as a DAW's");
            const TempFolder temp;
            const ScopedSilentLog silent;
            Fixture f (temp.folder);
            f.settle();
            f.transport->setLoop (true, 2.0, 3.0);
            const auto at = [&] { return f.transport->state().position; };
            const auto between = [] (double p, double lo, double hi) { return p >= lo && p <= hi; };

            // Each position below is measured again if Tracktion stopped the transport while
            // it was (#101): play comes back from where it was heard, which shortens the time.
            const auto measured = [&] (auto steps)
            {
                return f.unstopped (
                    [&]
                    {
                        steps();
                        return at();
                    });
            };

            // Play from after the loop: from there, not from the loop's start.
            bool plays = false;
            const auto afterLoop = measured (
                [&]
                {
                    f.transport->stop();
                    f.render (2);
                    f.transport->seek (4.0);
                    plays = f.start();
                    f.play (50);
                });
            r.expect (plays, "it plays");
            r.expect (between (afterLoop, 4.3, 4.7),
                      "play after the loop plays from there: " + juce::String (afterLoop, 3));
            r.expect (f.transport->state().looping, "and the loop stays on");

            // A seek back to just after the loop's end, while playing: plays on.
            const auto pastEnd = measured (
                [&]
                {
                    f.transport->seek (3.5);
                    f.play (100);
                });
            r.expect (between (pastEnd, 4.3, 4.7),
                      "a seek after the loop's end plays on past it: " + juce::String (pastEnd, 3));

            // A seek before the loop, while playing: plays into the loop, then loops.
            const auto beforeLoop = measured (
                [&]
                {
                    f.transport->seek (1.5);
                    f.play (30);
                });
            r.expect (between (beforeLoop, 1.7, 1.95),
                      "a seek before the loop plays from there: " + juce::String (beforeLoop, 3));
            double lowest = 1e9, highest = -1e9;
            bool wrapped = false;
            double last = at();
            for (int i = 0; i < 50; ++i)
            {
                f.play (4);
                const auto p = at();
                lowest = std::min (lowest, p);
                highest = std::max (highest, p);
                wrapped = wrapped || p < last;
                last = p;
            }
            r.expect (wrapped && highest <= 3.0 + 1e-6 && lowest >= 1.7,
                      "then into the loop and round it: " + juce::String (lowest, 3) + " to "
                          + juce::String (highest, 3) + (wrapped ? ", went back" : ", never went back"));

            // A seek out of the loop while it loops: it goes there (Chad could not click out).
            const auto outOfLoop = measured (
                [&]
                {
                    f.transport->seek (5.0);
                    f.play (30);
                });
            r.expect (between (outOfLoop, 5.2, 5.4),
                      "a seek out of the loop while looping lands: " + juce::String (outOfLoop, 3));

            // Into the loop from before it, block by block: as the playhead crosses the loop's
            // start, what is heard is still before it, never the loop's end (#187).
            const auto entering = f.unstopped (
                [&]
                {
                    f.transport->seek (1.9);
                    f.play (8);
                    double previous = at(), top = previous;
                    bool steady = true;
                    for (int i = 0; i < 40; ++i)
                    {
                        f.render (1);
                        const auto p = at();
                        steady = steady && p >= previous - 1e-6;
                        top = std::max (top, p);
                        previous = p;
                    }
                    return std::pair { steady, top };
                });
            r.expect (entering.first && entering.second < 2.6,
                      "into the loop from before it, the position only goes forward, to "
                          + juce::String (entering.second, 3));

            // Play from the loop's start: never the loop's end first, while the latency drains.
            f.transport->stop();
            f.render (2);
            f.transport->seek (2.0);
            f.transport->play();
            pumpUntil ([&] { return f.transport->state().playing; }, 3000);
            double worst = 2.0;
            for (int i = 0; i < 6; ++i)
            {
                f.render (1);
                worst = std::max (worst, at());
            }
            r.expect (worst < 2.2,
                      "play from the loop's start never shows the loop's end: up to " + juce::String (worst, 3));

            // The same for a seek to the loop's start while playing.
            f.play (40);
            juce::String seen = juce::String (at(), 3) + " then";
            f.transport->seek (2.0);
            seen << " " << juce::String (at(), 3);
            worst = 2.0;
            for (int i = 0; i < 6; ++i)
            {
                f.render (1);
                f.transport->poll();
                worst = std::max (worst, at());
                seen << " " << juce::String (at(), 3);
            }
            r.expect (worst < 2.2, "a seek to the loop's start never shows the loop's end: up to "
                                       + juce::String (worst, 3) + " (" + seen + ")");

            // Play from before the loop, stopped: plays into it.
            bool playsAgain = false;
            const auto stoppedBefore = measured (
                [&]
                {
                    f.transport->stop();
                    f.render (2);
                    f.transport->seek (1.0);
                    playsAgain = f.start();
                    f.play (50);
                });
            r.expect (playsAgain, "it plays again");
            r.expect (between (stoppedBefore, 1.3, 1.7),
                      "play before the loop plays from there: " + juce::String (stoppedBefore, 3));
            f.play (200);
            r.expect (between (at(), 2.0, 3.0), "and then loops: " + juce::String (at(), 3));

            // The loop turned on while playing after its end does not pull the playhead back.
            const auto turnedOn = measured (
                [&]
                {
                    f.transport->setLoop (false, 2.0, 3.0);
                    f.transport->seek (6.0);
                    f.play (10);
                    f.transport->setLoop (true, 2.0, 3.0);
                    f.play (50);
                });
            r.expect (between (turnedOn, 6.4, 6.8),
                      "the loop turned on after its end lets it play on: " + juce::String (turnedOn, 3));
        }

        /** Dragging an end of the loop while it plays, after it has gone round at least once,
            leaves the playhead where it is: it plays on steadily, as it did before it went round.
            Tracktion's node playhead counts on past the loop's end and wraps that count into the
            loop as it is read, so a new range with the count left as it was put the playhead
            somewhere else, and each step of the drag moved it again. Turning the loop off, or
            dragging its end in past the playhead, made it jump on by the loops it had played. */
        void testLoopDraggedAfterGoingRound (Results& r)
        {
            say ("The loop dragged while it plays, after it has gone round");
            const TempFolder temp;
            const ScopedSilentLog silent;
            Fixture f (temp.folder);
            f.settle();
            const auto at = [&] { return f.transport->state().position; };

            // One drag, a step every two blocks as a pointer would move it, measured each step.
            struct Drag
            {
                bool steady = true;
                double worstStep = 0.0;
                double lowest = 1e9, highest = -1e9;
                juce::String seen;
            };
            const auto drag = [&] (double start, double end, double toStart, double toEnd, int steps)
            {
                Drag d;
                double last = at();
                d.seen << juce::String (last, 3);
                for (int i = 1; i <= steps; ++i)
                {
                    const auto t = static_cast<double> (i) / steps;
                    f.transport->setLoop (true, start + (toStart - start) * t, end + (toEnd - end) * t);
                    f.render (2);
                    f.transport->poll();
                    const auto p = at();
                    const auto step = p - last;
                    // Two blocks on, give or take the block the loop took effect in.
                    d.steady = d.steady && step > -1e-6 && step < 4 * blockSeconds;
                    d.worstStep = std::abs (step - 2 * blockSeconds) > std::abs (d.worstStep - 2 * blockSeconds)
                                      ? step
                                      : d.worstStep;
                    d.lowest = std::min (d.lowest, p);
                    d.highest = std::max (d.highest, p);
                    if (i % 5 == 0)
                        d.seen << " " << juce::String (p, 3);
                    last = p;
                }
                return d;
            };

            // Plays round a loop of 1 to 2 s twice, to 1.2 s or so on its third time round.
            const auto goneRound = [&]
            {
                f.transport->stop();
                f.render (2);
                f.transport->setLoop (true, 1.0, 2.0);
                f.transport->seek (1.0);
                const auto plays = f.start();
                bool wrapped = false;
                double last = at();
                for (int i = 0; i < 55; ++i)
                {
                    f.play (4);
                    wrapped = wrapped || at() < last;
                    last = at();
                }
                return plays && wrapped && at() >= 1.0 && at() < 2.0;
            };

            const auto report = [] (const Drag& d)
            {
                return juce::String (d.lowest, 3) + " to " + juce::String (d.highest, 3) + ", worst step "
                       + juce::String (d.worstStep * 1000.0, 1) + " ms (" + d.seen + ")";
            };

            // The end dragged out, and in, staying ahead of the playhead.
            auto played = f.unstopped (
                [&]
                {
                    if (! goneRound())
                        return std::pair { false, Drag {} };
                    return std::pair { true, drag (1.0, 2.0, 1.0, 2.5, 30) };
                });
            r.expect (played.first, "it plays round the loop");
            r.expect (played.second.steady && played.second.lowest >= 1.0,
                      "the loop's end dragged out does not move the playhead: " + report (played.second));

            played = f.unstopped (
                [&]
                {
                    if (! goneRound())
                        return std::pair { false, Drag {} };
                    return std::pair { true, drag (1.0, 2.0, 1.0, 1.75, 20) };
                });
            r.expect (played.first && played.second.steady,
                      "the loop's end dragged in does not move the playhead: " + report (played.second));

            // The start dragged in and out, staying behind the playhead.
            played = f.unstopped (
                [&]
                {
                    if (! goneRound())
                        return std::pair { false, Drag {} };
                    return std::pair { true, drag (1.0, 2.0, 0.5, 2.0, 30) };
                });
            r.expect (played.first && played.second.steady,
                      "the loop's start dragged out does not move the playhead: " + report (played.second));

            played = f.unstopped (
                [&]
                {
                    if (! goneRound())
                        return std::pair { false, Drag {} };
                    return std::pair { true, drag (1.0, 2.0, 1.15, 2.0, 30) };
                });
            r.expect (played.first && played.second.steady,
                      "the loop's start dragged in does not move the playhead: " + report (played.second));

            // After the drag it still loops, in the new range.
            f.play (200);
            double lowest = 1e9, highest = -1e9;
            bool wrapped = false;
            double last = at();
            for (int i = 0; i < 50; ++i)
            {
                f.play (4);
                lowest = std::min (lowest, at());
                highest = std::max (highest, at());
                wrapped = wrapped || at() < last;
                last = at();
            }
            r.expect (wrapped && lowest >= 1.15 - 1e-6 && highest <= 2.0 + 1e-6,
                      "and then loops in the new range: " + juce::String (lowest, 3) + " to "
                          + juce::String (highest, 3) + (wrapped ? ", went back" : ", never went back"));

            // The end dragged in past the playhead: from there it plays on out of the loop,
            // without jumping on by the loops it had played.
            played = f.unstopped (
                [&]
                {
                    if (! goneRound())
                        return std::pair { false, Drag {} };
                    return std::pair { true, drag (1.0, 2.0, 1.0, 1.3, 20) };
                });
            r.expect (played.first && played.second.steady && played.second.highest < 1.8,
                      "the loop's end dragged in past the playhead does not move it: " + report (played.second));

            // The loop turned off: it plays on from where it was.
            const auto turnedOff = f.unstopped (
                [&]
                {
                    if (! goneRound())
                        return std::pair { false, Drag {} };
                    Drag d;
                    const auto before = at();
                    f.transport->setLoop (false, 1.0, 2.0);
                    f.render (2);
                    f.transport->poll();
                    const auto step = at() - before;
                    d.steady = step > -1e-6 && step < 4 * blockSeconds;
                    d.worstStep = step;
                    d.lowest = std::min (before, at());
                    d.highest = std::max (before, at());
                    d.seen << juce::String (before, 3) << " " << juce::String (at(), 3);
                    return std::pair { true, d };
                });
            r.expect (turnedOff.first && turnedOff.second.steady,
                      "the loop turned off does not move the playhead: " + report (turnedOff.second));
        }

        /** A tempo change while it loops keeps it looping, in the loop at its new place (#187).
            The page sends the new tempo, every clip's new place, a seek and the loop's new
            range in one batch. The seek reaches the audio thread only at its next block, so the
            loop's new range must be judged from where the seek goes, not where the playhead was:
            at a faster tempo that was past the new loop's end, the loop was turned off, and the
            playhead played on out of it (heard on the MacBook going from 120 to 170 BPM in a
            one-bar loop with three tracks). */
        void testTempoChangeWhileLooping (Results& r)
        {
            say ("A tempo change while looping keeps the playhead in the loop at its new place");
            const TempFolder temp;
            const ScopedSilentLog silent;
            Fixture f (temp.folder);
            f.settle();

            // Three tracks, each with a clip on every bar of four at 120 BPM in 4/4 (2 s a bar).
            const auto tone = writeTone (temp.folder.getChildFile ("tone.wav"), 220.0, 2.0);
            const auto clip = [&] (const juce::String& type, int track, int bar, double scale)
            {
                auto* a = new juce::DynamicObject();
                a->setProperty ("id", "c" + juce::String (track) + "-" + juce::String (bar));
                a->setProperty ("trackId", "t" + juce::String (track));
                a->setProperty ("start", 2.0 * bar * scale);
                a->setProperty ("length", 2.0 * scale);
                a->setProperty ("offset", 0.0);
                a->setProperty ("gainDb", -12.0);
                a->setProperty ("fadeIn", 0.0);
                a->setProperty ("fadeOut", 0.0);
                a->setProperty ("fadeInCurve", 0.0);
                a->setProperty ("fadeOutCurve", 0.0);
                if (type == "clipAdd")
                {
                    a->setProperty ("sampleHash", "hash-tone");
                    a->setProperty ("file", tone.getFullPathName());
                }
                return command (type, a);
            };
            juce::Array<juce::var> build;
            for (int t = 0; t < 3; ++t)
            {
                auto* a = new juce::DynamicObject();
                a->setProperty ("id", "t" + juce::String (t));
                a->setProperty ("after", t == 0 ? juce::String() : "t" + juce::String (t - 1));
                build.add (command ("trackAdd", a));
                for (int bar = 0; bar < 4; ++bar)
                    build.add (clip ("clipAdd", t, bar, 1.0));
            }
            r.expect (static_cast<bool> (f.batch (build)["ok"]), "three tracks of clips are added");
            f.projection->finishFades();

            // A one-bar loop, playing in its second half: where 170 BPM's shorter bar has ended.
            f.transport->setLoop (true, 0.0, 2.0);
            f.transport->seek (1.5);
            if (! r.expect (f.start(), "it plays"))
                return;
            f.play (8);
            const auto before = f.transport->state().position;
            if (! r.expect (before > 1.5 && before < 1.95,
                            "it plays in the loop's second half: " + juce::String (before, 3)))
                return;

            // The page's batch for 170 BPM.
            const auto scale = 120.0 / 170.0;
            juce::Array<juce::var> change;
            auto* timeline = new juce::DynamicObject();
            timeline->setProperty ("tempo", 170.0);
            timeline->setProperty ("numerator", 4);
            timeline->setProperty ("denominator", 4);
            change.add (command ("timelineSet", timeline));
            for (int t = 0; t < 3; ++t)
                for (int bar = 0; bar < 4; ++bar)
                    change.add (clip ("clipSet", t, bar, scale));
            auto* seek = new juce::DynamicObject();
            seek->setProperty ("position", before * scale);
            change.add (command ("transportSeek", seek));
            auto* loop = new juce::DynamicObject();
            loop->setProperty ("looping", true);
            loop->setProperty ("start", 0.0);
            loop->setProperty ("end", 2.0 * scale);
            change.add (command ("transportLoop", loop));
            const auto resumes = f.transport->state().resumes;
            r.expect (static_cast<bool> (f.batch (change)["ok"]), "the tempo change is carried out");

            // The clips play on through the change. Moving a sounding clip reads its file afresh,
            // and a read the file cache cannot answer yet plays silence rather than wait
            // (engine-projection finding 4), as a seek's does: at most the blocks a seek may take
            // (testHeardWithinABlock). Rendered at about real time, so the cache has the time it
            // would on a sound card: here 0 or 1 block; rendered ten times faster, up to 4.
            auto* d = f.device();
            d->startRecording (100 * block);
            for (int i = 0; i < 100; ++i)
            {
                f.render (1);
                pumpFor (10);
            }
            const auto heard = d->getRecording();
            int silentBlocks = 0;
            for (int b = 0; b < heard.getNumSamples() / block; ++b)
                if (peakOf (heard, b * block, block) < 0.01f)
                    ++silentBlocks;

            double highest = -1e9;
            bool wrapped = false;
            double last = f.transport->state().position;
            for (int i = 0; i < 75; ++i)
            {
                f.play (4);
                const auto p = f.transport->state().position;
                highest = std::max (highest, p);
                wrapped = wrapped || p < last;
                last = p;
            }
            const auto s = f.transport->state();
            if (s.resumes != resumes || ! s.playing)
                return; // Tracktion stopped it by itself (#101): what was heard holds a gap of its own.
            r.expect (silentBlocks < 3, "the clips play on through the change: " + juce::String (silentBlocks)
                                            + " silent blocks of " + juce::String (heard.getNumSamples() / block));
            r.expect (s.looping, "it is still looping");
            r.expect (wrapped, "the playhead goes back to the start of the loop");
            r.expect (highest <= 2.0 * scale + 0.05, "the playhead stays in the loop at its new place, to "
                                                         + juce::String (2.0 * scale, 3) + " s: it reached "
                                                         + juce::String (highest, 3));
        }

        void testMetronome (Results& r)
        {
            say ("The metronome");
            const TempFolder temp;
            const ScopedSilentLog silent;
            Fixture f (temp.folder);
            f.settle();

            f.transport->seek (0.0);
            r.expect (f.start(), "it plays");
            r.expect (peakOf (f.record (50), 0, 50 * block) < 0.001f, "the metronome is off until it is turned on");

            const auto clicks = [&] (double tempo, int numerator, int denominator, int blocks)
            {
                return f.unstopped (
                    [&]
                    {
                        f.transport->stop();
                        f.projection->beginBatch();
                        f.projection->timelineSet ({ tempo, numerator, denominator });
                        f.projection->endBatch();
                        f.transport->seek (0.0);
                        f.start();
                        f.transport->seek (0.0);
                        return f.record (blocks);
                    });
            };

            f.transport->setMetronome (true);
            auto audio = clicks (120.0, 4, 4, 230);
            auto at = onsets (audio);
            r.expect (evenlySpaced (at, 0.5), "at 120 in 4/4 a click every half second: " + describe (at));
            if (at.size() >= 5)
            {
                const auto bar = peakOf (audio, at[0], 2000), beat = peakOf (audio, at[1], 2000),
                           nextBar = peakOf (audio, at[4], 2000);
                r.expect (std::abs (bar - beat) > 1e-3 && std::abs (bar - nextBar) < 1e-3,
                          "the first beat of each bar is accented: " + juce::String (bar, 3) + " against "
                              + juce::String (beat, 3));
            }

            at = onsets (clicks (90.0, 6, 8, 230));
            r.expect (evenlySpaced (at, 60.0 / 90.0 / 2.0),
                      "at 90 quarter notes a minute in 6/8 a click every eighth note: " + describe (at));

            at = onsets (clicks (480.0, 4, 4, 100));
            r.expect (evenlySpaced (at, 0.125),
                      "above Tracktion's fastest tempo, at 480, every 1/8 s: " + describe (at));
            const auto t = f.projection->timeline();
            r.expect (std::abs (t.tempo - 480.0) < 1e-9 && t.numerator == 4 && t.denominator == 4,
                      "and the timeline reads back as 480 in 4/4");

            f.transport->setMetronome (false);
            r.expect (peakOf (f.record (50), 0, 50 * block) < 0.001f, "turned off, it is silent");
        }

        void testTempoMovesNoClip (Results& r)
        {
            say ("A tempo change moves no clip: the page sends where each one goes");
            const TempFolder temp;
            const ScopedSilentLog silent;
            Fixture f (temp.folder);
            f.addClip ("t1", "c1", 1.0, 0.5, writeTone (temp.folder.getChildFile ("tone.wav"), 440.0, 1.0));
            f.projection->beginBatch();
            f.projection->timelineSet ({ 60.0, 3, 4 });
            f.projection->endBatch();
            pumpFor (100);
            const auto back = f.projection->readback();
            const bool same = back.size() == 1 && back[0].clips.size() == 1
                              && std::abs (back[0].clips[0].values.start - 1.0) < 1e-9
                              && std::abs (back[0].clips[0].values.length - 0.5) < 1e-9;
            r.expect (same, "the clip is where it was: "
                                + (back.size() == 1 && back[0].clips.size() == 1
                                       ? juce::String (back[0].clips[0].values.start) + " s + "
                                             + juce::String (back[0].clips[0].values.length) + " s"
                                       : juce::String ("no clip, ") + juce::String (back.size()) + " tracks"));
            const auto t = f.projection->timeline();
            r.expect (std::abs (t.tempo - 60.0) < 1e-9 && t.numerator == 3 && t.denominator == 4,
                      "the tempo and time signature read back as set");

            f.projection->beginBatch();
            f.projection->reset ("test");
            f.projection->endBatch();
            r.expect (f.projection->timeline() == EngineProjection::Timeline {}, "a reset puts back 120 in 4/4");
        }

        void testKeepsPlaying (Results& r)
        {
            say ("The transport never stops by itself");
            const TempFolder temp;
            const ScopedSilentLog silent;
            Fixture f (temp.folder);
            f.settle();
            f.transport->seek (3.0);
            r.expect (f.start(), "it plays");
            f.play (50);
            const auto was = f.transport->state().position;

            // As Tracktion does after a MIDI device scan finds a change (#101).
            f.host->getEdit().getTransport().stop (false, false);
            r.expect (pumpUntil ([&] { return f.transport->state().playing; }, 3000),
                      "stopped by Tracktion, it plays again");
            const auto s = f.transport->state();
            r.expect (s.resumes == 1, "and counts it: " + juce::String (s.resumes));
            r.expect (std::abs (s.position - was) < 0.1,
                      "from where it was: " + juce::String (s.position, 3) + " against " + juce::String (was, 3));

            // A seek, then Tracktion stops before the audio thread has had a block: play goes on
            // from the seek, not from where the audio thread last was (the self-check found it).
            f.play (20);
            f.transport->seek (6.0);
            f.transport->poll();
            r.expect (std::abs (f.transport->state().position - 6.0) < 1e-9,
                      "a seek not yet heard is reported where it goes: "
                          + juce::String (f.transport->state().position, 3));
            f.host->getEdit().getTransport().stop (false, false);
            r.expect (pumpUntil ([&] { return f.transport->state().playing; }, 3000),
                      "stopped by Tracktion just after a seek, it plays again");
            f.play (10);
            const auto after = f.transport->state().position;
            r.expect (after > 5.9 && after < 6.5, "from the seek: " + juce::String (after, 3) + " ("
                                                      + juce::String (f.transport->state().resumes) + " resumes)");

            // Stopped, with the output not running, as while an output change or a MIDI rescan
            // settles: Tracktion's timer puts its own position back to an audible time only the
            // audio updates, 200 ms after the last change. Play still starts from the seek.
            f.render (10);
            f.transport->stop();
            f.transport->seek (7.0);
            pumpFor (600);
            r.expect (std::abs (f.transport->state().position - 7.0) < 1e-6,
                      "a seek while stopped stays put with the output not running: "
                          + juce::String (f.transport->state().position, 3));
            r.expect (f.start(), "and plays");
            const auto fromSeek = f.transport->state().position;
            r.expect (fromSeek >= 7.0 - 1e-6 && fromSeek < 7.1,
                      "from the seek, not where Tracktion last heard it: " + juce::String (fromSeek, 3));

            // A seek, then a stop asked for before the audio thread has had a block: stopped at the seek.
            f.transport->seek (9.0);
            f.transport->stop();
            r.expect (std::abs (f.transport->state().position - 9.0) < 1e-6,
                      "stopped just after a seek, the playhead is at the seek: "
                          + juce::String (f.transport->state().position, 3));
            r.expect (f.start(), "and plays again");

            // The audio plays on while the message thread is held up, as a MIDI device scan
            // holds it before Tracktion stops (#101): the poll timer never sees it. Play comes
            // back from where the audio stopped, not from where the timer last saw it (macOS CI).
            // Measured again if Tracktion's own MIDI rescan stops or plays it meanwhile (macOS CI).
            struct Held
            {
                double timerSaw, heard, resumed;
                bool playedAgain;
            };
            const auto [timerSaw, heard, resumed, playedAgain] = f.unstopped (
                [&]
                {
                    f.play (10);
                    const auto saw = f.transport->state().position;
                    if (auto* d = f.device())
                    {
                        std::thread audio ([d] { d->render (40); });
                        audio.join();
                    }
                    const auto at = f.transport->state().position;
                    f.host->getEdit().getTransport().stop (false, false);
                    const auto again = pumpUntil ([&] { return f.transport->state().playing; }, 3000);
                    return Held { saw, at, f.transport->state().position, again };
                },
                1);
            r.expect (playedAgain, "stopped by Tracktion while the message thread was busy, it plays again");
            r.expect (heard > timerSaw + 0.3 && std::abs (resumed - heard) < 0.1,
                      "from where the audio stopped: " + juce::String (resumed, 3) + " against "
                          + juce::String (heard, 3) + ", not where the timer last saw it, "
                          + juce::String (timerSaw, 3));
            f.play (10);

            // The same, with a seek, a stop and play just before, and no poll at all while it plays
            // (#223): the step above failed now and then, on a runner busy enough that no poll ran
            // between its play and Tracktion's stop. The seek was then still taken as on its way to
            // the audio, long after the audio had played it, and the position Tracktion posts when
            // play comes back was taken for it: play was reported at the old seek, 9.000.
            struct AfterSeek
            {
                double heard, resumed;
                bool playedAgain;
            };
            const auto [heardAfterSeek, resumedAfterSeek, playedAgainAfterSeek] = f.unstopped (
                [&]
                {
                    f.transport->seek (9.0);
                    f.transport->stop();
                    f.transport->play(); // settled: it plays at once, with no message loop run
                    if (auto* d = f.device())
                    {
                        std::thread audio ([d] { d->render (50); });
                        audio.join();
                    }
                    const auto at = f.transport->state().position;
                    f.host->getEdit().getTransport().stop (false, false);
                    const auto again = pumpUntil ([&] { return f.transport->state().playing; }, 3000);
                    return AfterSeek { at, f.transport->state().position, again };
                },
                1);
            r.expect (playedAgainAfterSeek, "stopped by Tracktion just after a seek, a stop and play, it plays again");
            r.expect (heardAfterSeek > 9.3 && std::abs (resumedAfterSeek - heardAfterSeek) < 0.1,
                      "from where the audio stopped, not the seek before it: " + juce::String (resumedAfterSeek, 3)
                          + " against " + juce::String (heardAfterSeek, 3));
            f.render (2);
            r.expect (f.transport->state().position > heardAfterSeek - 0.05,
                      "and it plays on from there: " + juce::String (f.transport->state().position, 3));
            f.play (10);

            // The output changes while playing: play comes back once the new one has settled.
            const auto* const other =
                f.host->getDeviceManager().getCurrentAudioDevice()->getName() == "Simulated Output 1"
                    ? "Simulated Output 2"
                    : "Simulated Output 1";
            const auto beforeChange = f.transport->state().position;
            f.host->choose ({ SimulatedAudioDeviceType::typeName, other, 0.0, 0, 0 });
            r.expect (pumpUntil ([&] { return f.host->isSettled() && f.transport->state().playing; }, 10000),
                      "after the output changes it is playing again");
            const auto afterChange = f.transport->state().position;
            r.expect (std::abs (afterChange - beforeChange) < 0.1, "from where it was: " + juce::String (afterChange, 3)
                                                                       + " against " + juce::String (beforeChange, 3));

            // To an output at another rate, looping: it goes on from where it was, inside the
            // loop, and moves at the new rate (Chad's Windows check, #187).
            f.play (4);
            const auto loopFrom = std::floor (f.transport->state().position);
            f.transport->setLoop (true, loopFrom, loopFrom + 2.0);
            f.play (8);
            const auto beforeRate = f.transport->state().position;
            f.host->choose ({ SimulatedAudioDeviceType::typeName,
                              f.host->getDeviceManager().getCurrentAudioDevice()->getName() == "Simulated Output 1"
                                  ? "Simulated Output 2"
                                  : "Simulated Output 1",
                              48000.0, 0, 0 });
            r.expect (pumpUntil ([&] { return f.host->isSettled() && f.transport->state().playing; }, 10000),
                      "after the output changes rate it is playing again");
            const auto rate = f.host->getDeviceManager().getCurrentAudioDevice()->getCurrentSampleRate();
            r.expect (std::abs (rate - 48000.0) < 1.0, "at 48 kHz: " + juce::String (rate));
            const auto afterRate = f.transport->state().position;
            r.expect (std::abs (afterRate - beforeRate) < 0.1 && afterRate >= loopFrom && afterRate < loopFrom + 2.0,
                      "at another rate, from where it was, in the loop: " + juce::String (afterRate, 3) + " against "
                          + juce::String (beforeRate, 3) + ", loop " + juce::String (loopFrom, 3));
            const auto blockAtRate = f.host->getDeviceManager().getCurrentAudioDevice()->getCurrentBufferSizeSamples();
            f.play (20);
            const auto moved = f.transport->state().position - afterRate;
            const auto expected = 20.0 * blockAtRate / rate;
            r.expect (std::abs (moved - expected) < 0.03, "and moves at the new rate: " + juce::String (moved, 3)
                                                              + " s in " + juce::String (expected, 3) + " s");
            f.transport->setLoop (false, loopFrom, loopFrom + 2.0);
            f.render (4);
            f.transport->stop();
            pumpFor (300);
            r.expect (! f.transport->state().playing, "stop when asked stays stopped");
        }

        /** Chad on Windows (#198): a clip whose fade out is as long as it, a loop that starts
            before the clip and ends before the clip does, and the fade out's curve wiggled for a
            few seconds while it plays: it stopped playing. Through the bridge, as the page sends it. */
        void testFadeCurveWiggledInLoop (Results& r, double loopStart, double loopEnd)
        {
            say ("A whole-clip fade out wiggled in a loop from " + juce::String (loopStart, 1) + " to "
                 + juce::String (loopEnd, 1) + " s keeps playing");
            const TempFolder temp;
            const ScopedSilentLog silent;
            Fixture f (temp.folder);
            f.settle();
            const auto tone = writeTone (temp.folder.getChildFile ("tone.wav"), 220.0, 2.0);
            f.addClip ("t1", "c1", 1.0, 2.0, tone);
            const auto clipSet = [] (double curve)
            {
                auto* a = new juce::DynamicObject();
                a->setProperty ("id", "c1");
                a->setProperty ("trackId", "t1");
                a->setProperty ("start", 1.0);
                a->setProperty ("length", 2.0);
                a->setProperty ("offset", 0.0);
                a->setProperty ("gainDb", 0.0);
                a->setProperty ("fadeIn", 0.0);
                a->setProperty ("fadeOut", 2.0);
                a->setProperty ("fadeInCurve", 0.0);
                a->setProperty ("fadeOutCurve", curve);
                return command ("clipSet", a);
            };
            f.batch ({ clipSet (0.0) });
            f.transport->setLoop (true, loopStart, loopEnd);
            f.transport->seek (loopStart);
            r.expect (f.start(), "it plays");
            auto* d = f.device();
            if (d == nullptr)
                return;

            // Wiggled every 20 ms for four seconds, then left alone for four.
            constexpr int wiggles = 200, after = 400;
            d->startRecording ((2 * wiggles + after) * block);
            std::vector<double> positions;
            for (int i = 0; i < wiggles; ++i)
            {
                f.batch ({ clipSet (0.15 * std::sin (i * 0.5)) });
                for (int b = 0; b < 2; ++b)
                {
                    f.render (1);
                    positions.push_back (f.transport->state().position);
                }
            }
            for (int b = 0; b < after; ++b)
            {
                f.render (1);
                positions.push_back (f.transport->state().position);
            }
            const auto heard = d->getRecording();
            const auto s = f.transport->state();

            // Each 10 ms block heard where the clip is, away from the loop's ends, has at least
            // half the quietest level the fade can have there: the tone's 0.25, by t^1.4 at the
            // most bowed curve sent, t from 1 at the clip's start to 0 at its end. Allowing a
            // block for where the position was read.
            // Nothing counts until the clip is first heard: play's own start-up is silent for a few
            // blocks before that, 2 to 13 here with no edit at all, more on a slow runner, while
            // the position the transport reports already moves (CI found it with the loop over
            // the whole clip, the one case where the clip should sound from the first block).
            // But no more than 20 blocks after it should be heard, so a long silence at the start
            // still fails (Chad's review).
            std::size_t firstHeard = 0, shouldSound = 0;
            while (firstHeard < positions.size()
                   && peakOf (heard, static_cast<int> (firstHeard) * block, block) < 0.01f)
                ++firstHeard;
            while (shouldSound < positions.size() && positions[shouldSound] < std::max (1.0, loopStart))
                ++shouldSound;
            int expected = 0, silentBlocks = 0, firstSilent = -1, run = 0, longestRun = 0;
            for (std::size_t b = std::min (firstHeard, shouldSound + 20); b < positions.size(); ++b)
            {
                const auto at = positions[b];
                if (at < std::max (1.0, loopStart) + 0.1 || at > std::min (3.0, loopEnd) - 0.1)
                    continue;
                const auto least = 0.5 * 0.25 * std::pow (std::max (0.0, (3.0 - (at + 0.02)) / 2.0), 1.4);
                if (least < 0.002)
                    continue;
                ++expected;
                const auto peak = peakOf (heard, static_cast<int> (b) * block, block);
                if (peak < least)
                {
                    ++silentBlocks;
                    if (firstSilent < 0)
                        firstSilent = static_cast<int> (b);
                    longestRun = std::max (longestRun, ++run);
                }
                else
                    run = 0;
            }
            say ("  " + juce::String (silentBlocks) + " of " + juce::String (expected)
                 + " blocks inside the clip silent, at most " + juce::String (longestRun) + " in a row"
                 + (firstSilent >= 0 ? ", the first " + juce::String (firstSilent * blockSeconds, 2) + " s in" : "")
                 + "; playing " + (s.playing ? "yes" : "no") + ", resumes " + juce::String (s.resumes));
            r.expect (s.playing, "it is still playing");
            // The bug was silence for as long as the edits went on: dozens of blocks in a row. A
            // lone silent block is reported above, not failed on: a graph swap or Tracktion
            // muting a block can cost one (docs/realtime.md).
            r.expect (expected > 100 && longestRun <= 2,
                      "it never goes silent inside the clip: " + juce::String (silentBlocks) + " of "
                          + juce::String (expected) + " blocks silent, at most " + juce::String (longestRun)
                          + " in a row, the first " + juce::String (firstSilent * blockSeconds, 2) + " s in");
            f.transport->setLoop (false, loopStart, loopEnd);
        }

        /** An edit just before the loop goes round leaves no gap at the start of the next pass
            (#224). Its hand-over came after the loop had gone back, and the clip as it is had
            been made to start where the old one handed over, which the next pass had not reached:
            20 to 50 ms of silence at the start of each pass inside the clip. Through the bridge,
            as the page sends it: the clip's gain nudged once a pass, a block before the loop's end. */
        void testEditBeforeLoopEnd (Results& r, double loopStart, double loopEnd)
        {
            say ("An edit just before the loop's end, looping from " + juce::String (loopStart, 1) + " to "
                 + juce::String (loopEnd, 1) + " s, leaves no gap on the next pass");
            const TempFolder temp;
            const ScopedSilentLog silent;
            Fixture f (temp.folder);
            f.settle();
            const auto tone = writeTone (temp.folder.getChildFile ("tone.wav"), 220.0, 2.0);
            f.addClip ("t1", "c1", 1.0, 2.0, tone);
            const auto clipSet = [] (double gainDb)
            {
                auto* a = new juce::DynamicObject();
                a->setProperty ("id", "c1");
                a->setProperty ("trackId", "t1");
                a->setProperty ("start", 1.0);
                a->setProperty ("length", 2.0);
                a->setProperty ("offset", 0.0);
                a->setProperty ("gainDb", gainDb);
                a->setProperty ("fadeIn", 0.0);
                a->setProperty ("fadeOut", 0.0);
                a->setProperty ("fadeInCurve", 0.0);
                a->setProperty ("fadeOutCurve", 0.0);
                return command ("clipSet", a);
            };
            f.transport->setLoop (true, loopStart, loopEnd);
            f.transport->seek (loopStart);
            r.expect (f.start(), "it plays");
            auto* d = f.device();
            if (d == nullptr)
                return;

            const auto passes = 6;
            const auto blocks = static_cast<int> ((passes + 1) * (loopEnd - loopStart) / blockSeconds);
            d->startRecording (blocks * block);
            std::vector<double> positions;
            int edits = 0, firstEdit = -1;
            auto editedThisPass = false;
            for (int b = 0; b < blocks; ++b)
            {
                const auto at = f.transport->state().position;
                // The last block of the pass: the next one goes round.
                if (at < loopEnd && at + 1.5 * blockSeconds > loopEnd && ! editedThisPass)
                {
                    f.batch ({ clipSet (edits % 2 == 0 ? -1.0 : 0.0) });
                    ++edits;
                    if (firstEdit < 0)
                        firstEdit = b;
                    editedThisPass = true;
                }
                else if (at < loopEnd - 0.5)
                    editedThisPass = false;
                f.render (1);
                positions.push_back (f.transport->state().position);
            }
            const auto heard = d->getRecording();
            const auto s = f.transport->state();

            // Every 10 ms block after the first edit with the playhead inside the clip has the
            // tone in it: 0.25, 1 dB down at the most, through the master's headroom, and at least
            // half of that. The block that goes round has the end of one pass and the start of the
            // next in it, so it never counts as silent when either sounds.
            const auto least = 0.5f * 0.25f * juce::Decibels::decibelsToGain (-1.0f)
                               * juce::Decibels::decibelsToGain (EngineProjection::headroomDb);
            int expected = 0, silentBlocks = 0, firstSilent = -1, run = 0, longestRun = 0;
            for (std::size_t b = static_cast<std::size_t> (std::max (0, firstEdit)); b < positions.size(); ++b)
            {
                const auto at = positions[b];
                if (at < std::max (1.0, loopStart) + blockSeconds || at > std::min (3.0, loopEnd))
                    continue;
                ++expected;
                if (peakOf (heard, static_cast<int> (b) * block, block) < least)
                {
                    ++silentBlocks;
                    if (firstSilent < 0)
                        firstSilent = static_cast<int> (b);
                    longestRun = std::max (longestRun, ++run);
                }
                else
                    run = 0;
            }
            say ("  " + juce::String (edits) + " edits; " + juce::String (silentBlocks) + " of "
                 + juce::String (expected) + " blocks inside the clip silent, at most " + juce::String (longestRun)
                 + " in a row"
                 + (firstSilent >= 0
                        ? ", the first at " + juce::String (positions[static_cast<std::size_t> (firstSilent)], 3) + " s"
                        : "")
                 + "; playing " + (s.playing ? "yes" : "no"));
            r.expect (s.playing && edits >= passes - 1, "it plays on, edited once a pass");
            // The gap was two to five silent blocks at the start of every pass. A lone silent block
            // is allowed for a graph swap or Tracktion muting one (docs/realtime.md).
            r.expect (expected > 100 && silentBlocks <= 1,
                      "no gap at the start of a pass: " + juce::String (silentBlocks) + " of " + juce::String (expected)
                          + " blocks inside the clip silent, at most " + juce::String (longestRun) + " in a row");
            f.transport->setLoop (false, loopStart, loopEnd);
        }

        void testThroughTheBridge (Results& r)
        {
            say ("The commands through the bridge, and the frame");
            const TempFolder temp;
            const ScopedSilentLog silent;
            Fixture f (temp.folder);
            f.settle();

            auto* seek = new juce::DynamicObject();
            seek->setProperty ("position", 2.0);
            auto* loop = new juce::DynamicObject();
            loop->setProperty ("looping", true);
            loop->setProperty ("start", 2.0);
            loop->setProperty ("end", 4.0);
            auto* click = new juce::DynamicObject();
            click->setProperty ("on", true);
            auto* timeline = new juce::DynamicObject();
            timeline->setProperty ("tempo", 100.0);
            timeline->setProperty ("numerator", 7);
            timeline->setProperty ("denominator", 8);
            auto answer =
                f.batch ({ command ("timelineSet", timeline), command ("transportLoop", loop),
                           command ("metronome", click), command ("transportSeek", seek), command ("transportPlay") });
            r.expect (static_cast<bool> (answer["ok"]), "a batch of transport commands is carried out");
            pumpUntil ([&] { return f.transport->state().playing; }, 3000);
            f.play (10);

            const auto frame = f.bridge->buildFrame();
            r.expect (frame.transport.playing && ! frame.transport.waiting, "the frame says it is playing");
            r.expect (frame.transport.position >= 2.0 && frame.transport.position < 2.3,
                      "the frame has the position: " + juce::String (frame.transport.position, 3));
            r.expect (frame.transport.looping && juce::exactlyEqual (frame.transport.loopStart, 2.0)
                          && juce::exactlyEqual (frame.transport.loopEnd, 4.0),
                      "the frame has the loop");
            r.expect (frame.transport.metronome, "the frame has the metronome");
            const auto back = f.bridge->engineReadback();
            r.expect (std::abs (back.timeline.tempo - 100.0) < 1e-9 && back.timeline.numerator == 7
                          && back.timeline.denominator == 8,
                      "the readback has the timeline");

            answer = f.batch ({ command ("transportStop") });
            r.expect (static_cast<bool> (answer["ok"]) && ! f.bridge->buildFrame().transport.playing,
                      "transportStop stops");

            const auto refused = [&] (const juce::var& c, const juce::String& what)
            {
                const auto a = f.batch ({ c });
                r.expect (! static_cast<bool> (a["ok"]) && static_cast<int> (a["failedAt"]) == 0,
                          what + " is refused: " + a["error"].toString());
            };
            auto* back1 = new juce::DynamicObject();
            back1->setProperty ("position", -1.0);
            refused (command ("transportSeek", back1), "a seek before 0");
            auto* empty = new juce::DynamicObject();
            empty->setProperty ("looping", true);
            empty->setProperty ("start", 3.0);
            empty->setProperty ("end", 3.0);
            refused (command ("transportLoop", empty), "a loop that ends where it starts");
            auto* slow = new juce::DynamicObject();
            slow->setProperty ("tempo", 10.0);
            slow->setProperty ("numerator", 4);
            slow->setProperty ("denominator", 4);
            refused (command ("timelineSet", slow), "a tempo of 10");
            auto* odd = new juce::DynamicObject();
            odd->setProperty ("tempo", 120.0);
            odd->setProperty ("numerator", 4);
            odd->setProperty ("denominator", 6);
            refused (command ("timelineSet", odd), "a beat of a sixth note");
            const auto t = f.projection->timeline();
            r.expect (std::abs (t.tempo - 100.0) < 1e-9 && t.denominator == 8, "a refused timeline changes nothing");
        }
    }

    int runTransportTests()
    {
        Results r;
        testPlayWaitsForTheEngine (r);
        testHeardWithinABlock (r);
        testPositionMovesAndStops (r);
        testLoop (r);
        testLoopFromOutside (r);
        testLoopDraggedAfterGoingRound (r);
        testTempoChangeWhileLooping (r);
        testMetronome (r);
        testTempoMovesNoClip (r);
        testKeepsPlaying (r);
        testThroughTheBridge (r);
        testFadeCurveWiggledInLoop (r, 0.0, 2.0);
        testFadeCurveWiggledInLoop (r, 0.5, 2.5);
        testFadeCurveWiggledInLoop (r, 1.0, 3.0);
        testEditBeforeLoopEnd (r, 1.5, 2.5);
        testEditBeforeLoopEnd (r, 1.0, 3.0);
        say (juce::String (r.passed) + " passed, " + juce::String (r.failed) + " failed");
        return r.failed == 0 ? 0 : 1;
    }
}
