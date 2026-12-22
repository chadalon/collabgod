// CollabGod. Copyright (C) 2026 chadalon and contributors.
// SPDX-License-Identifier: GPL-3.0-or-later
//
// `CollabGod --edit-check` (#29). See EditCheck.h for what it does and why.

#include "EditCheck.h"

#include "BridgeHost.h"
#include "EngineHost.h"
#include "EngineProjection.h"
#include "EngineProjectionTests.h"
#include "Log.h"
#include "RealtimeCheck.h"
#include "SimulatedAudio.h"

#include <algorithm>
#include <array>
#include <atomic>
#include <cmath>
#include <iostream>
#include <limits>
#include <map>
#include <sstream>
#include <thread>
#include <tuple>
#include <vector>

namespace te = tracktion;

namespace collabgod
{
    namespace
    {
        //==============================================================================
        // What the check plays.

        /** The tones' pitches: low, so a sine's own sample-to-sample curve stays far below a click. */
        constexpr std::array<double, 8> toneHz { 110.0, 123.5, 138.6, 146.8, 164.8, 185.0, 196.0, 220.0 };
        constexpr double toneSeconds = 4.0;
        constexpr double toneRate = 44100.0;
        /** Each tone's level. About a dozen clips sound at once at 1,000 clips; with the master's
            -6 dB they stay well under full scale. */
        constexpr float toneLevel = 0.08f;
        /** Every clip fades in and out over this, so its own edges never click: a click in the
            output is a fault. */
        constexpr double clipFade = 0.01;
        constexpr int initialTracks = 8;

        /**
            A click: the output's second difference, x[n] - 2x[n-1] + x[n-2], above this. The
            tones' own is under 0.002 at the loudest; a cut through one of them is a step of up
            to its level after the master gain (0.04). Clicks closer together than clickGapSeconds
            count once. A gap where a clip's read missed the file cache is not found this way since
            the clip comes back from one over 10 ms (#185): Result::missedReads counts those.
        */
        constexpr float clickThreshold = 0.01f;
        constexpr double clickGapSeconds = 0.05;
        /** Ticks at block starts: the largest fourth difference in a block's first blockTickHead
            samples, its median over a phase's blocks, in dB. Measured with --simulated-audio, 1,000
            clips of 44.1 kHz tones, phases still, edits and storm: at 48 kHz, Tracktion's Lagrange
            resampler -49, -47 and -49 dB, its sinc one -122, -119 and -62 dB; at 44.1 kHz -118,
            -117 and -72 dB. The storm's comes from graph rebuilds, many a second, and is reported
            only; Lagrange's is in every block and was heard as crackle. Over blockTickLimitDb in
            the still or edits phase fails. */
        constexpr int blockTickHead = 6;
        constexpr double blockTickLimitDb = -70.0;
        /** Blocks bent at their start: blocks whose first bentHead samples hold a fourth difference
            over bentLimitDb. A new reader for a clip whose end an edit changed was blended in over
            10 samples from the old one's last sample, held still, which bent the block at its start
            and where the blend ended (#29), at -60 to -40 dB. The median above did not see it: over
            bentLimitDb were about 22 % of the storm's blocks and 2 % of the edits phase's, on the
            cloud machine and the MacBook alike, heard as crackle. With cmake/TracktionPatches.cmake
            keeping the reader, none. The tones' own fourth difference is under -100 dB; a 10 ms
            fade's corner, where it lands in a block's first samples, up to about -68 dB. Over
            bentBlocksLimitPercent in any phase fails. */
        constexpr int bentHead = 12;
        constexpr double bentLimitDb = -65.0;
        constexpr double bentBlocksLimitPercent = 0.5;
        /** Not searched for clicks: the start, and around each time the transport stopped by itself. */
        constexpr double ignoreAtStartSeconds = 0.5, ignoreAroundStopSeconds = 0.3;

        constexpr double editsPerSecond = 10.0;
        constexpr double frameSeconds = 1.0 / 60.0;
        constexpr int stormEditsPerFrame = 3;
        /** Clips the storm keeps under the playhead, so that edits at random never leave it silent. */
        constexpr int minSounding = 4;
        constexpr double stormTrackEditSeconds = 3.0;

        struct Options
        {
            bool simulated = false;
            double phaseSeconds = 20.0;
            int clips = 1000;
            bool load = true;
            bool bench = true;
            bool stacks = false;
            bool stalls = false;
            double simulatedRate = 0.0;
            int simulatedBlock = 0;
            juce::File out;
        };

        juce::String valueAfter (const juce::StringArray& args, const juce::String& flag)
        {
            const auto i = args.indexOf (flag);
            return i >= 0 && i + 1 < args.size() ? args[i + 1] : juce::String();
        }

        //==============================================================================
        /** What the engine played, kept on the audio thread in memory made beforehand. Tracktion
            calls it with the whole output, after every track and the master bus. */
        class OutputTap final : public juce::AudioProcessor
        {
        public:
            explicit OutputTap (std::size_t capacity) : samples (capacity, 0.0f) {}

            using juce::AudioProcessor::processBlock; // the double version: Tracktion calls this one

            void processBlock (juce::AudioBuffer<float>& buffer, juce::MidiBuffer&) override
            {
                if (! recording.load (std::memory_order_acquire))
                    return;
                const auto channels = std::min (2, buffer.getNumChannels());
                if (channels == 0)
                    return;
                auto at = written.load (std::memory_order_relaxed);
                for (int i = 0; i < buffer.getNumSamples(); ++i)
                {
                    if (at >= samples.size())
                    {
                        full.store (true, std::memory_order_relaxed);
                        break;
                    }
                    float v = 0.0f;
                    for (int c = 0; c < channels; ++c)
                        v += buffer.getSample (c, i);
                    samples[at++] = v / static_cast<float> (channels);
                }
                written.store (at, std::memory_order_release);
            }

            /** Samples recorded so far. Any thread. */
            std::size_t size() const noexcept { return written.load (std::memory_order_acquire); }

            const juce::String getName() const override { return "CollabGod edit check"; }
            void prepareToPlay (double, int) override {}
            void releaseResources() override {}
            double getTailLengthSeconds() const override { return 0.0; }
            bool acceptsMidi() const override { return false; }
            bool producesMidi() const override { return false; }
            juce::AudioProcessorEditor* createEditor() override { return nullptr; }
            bool hasEditor() const override { return false; }
            int getNumPrograms() override { return 1; }
            int getCurrentProgram() override { return 0; }
            void setCurrentProgram (int) override {}
            const juce::String getProgramName (int) override { return {}; }
            void changeProgramName (int, const juce::String&) override {}
            void getStateInformation (juce::MemoryBlock&) override {}
            void setStateInformation (const void*, int) override {}

            std::vector<float> samples;
            std::atomic<std::size_t> written { 0 };
            std::atomic<bool> recording { false }, full { false };
        };

        //==============================================================================
        /** Busy threads: a repeatable stand-in for other apps using the machine. */
        class Load
        {
        public:
            explicit Load (int threads)
            {
                for (int i = 0; i < threads; ++i)
                    workers.emplace_back (
                        [this, i]
                        {
                            double x = 1.0 + i;
                            while (! stop.load (std::memory_order_relaxed))
                                for (int k = 0; k < 20000; ++k)
                                    x = std::sqrt (x + k) + 1.0;
                            sink.store (x, std::memory_order_relaxed);
                        });
            }

            ~Load()
            {
                stop.store (true);
                for (auto& w : workers)
                    w.join();
            }

            Load (const Load&) = delete;
            Load& operator= (const Load&) = delete;
            Load (Load&&) = delete;
            Load& operator= (Load&&) = delete;

        private:
            std::atomic<bool> stop { false };
            std::atomic<double> sink { 0.0 };
            std::vector<std::thread> workers;
        };

        //==============================================================================
        /** The session the check plays, as the page would hold it after projecting, and the edits
            it makes to it, as the commands the page's diff would send. */
        class Session
        {
        public:
            struct Clip
            {
                juce::String id, trackId;
                double start = 0.0, length = 0.0, offset = 0.0, gainDb = 0.0;
                int file = 0;
                double end() const { return start + length; }
            };

            Session (const juce::Array<juce::File>& f, int seed) : files (f), random (seed) {}

            /** Every track and clip, as one batch: the session opened. */
            juce::Array<juce::var> build (int clipCount, double seconds)
            {
                juce::Array<juce::var> out;
                for (int t = 0; t < initialTracks; ++t)
                    out.add (addTrack());
                for (int c = 0; c < clipCount; ++c)
                    out.add (addClip (random.nextDouble() * seconds, randomTrack()));
                return out;
            }

            /** `count` edits; most at the clips the playhead is in when `near`. Tracks too, if `tracks`. */
            juce::Array<juce::var> edits (double playhead, int count, bool near, bool tracks)
            {
                juce::Array<juce::var> out;
                if (tracks)
                    trackEdit (playhead, out);
                for (int i = 0; i < count; ++i)
                    clipEdit (playhead, near || random.nextBool(), out);
                return out;
            }

            int clipCount() const { return static_cast<int> (clips.size()); }

        private:
            juce::var addTrack()
            {
                const auto id = "t" + juce::String (nextTrack++);
                const auto after = order.empty() ? juce::String() : randomTrack();
                const auto at = after.isEmpty() ? order.begin() : std::find (order.begin(), order.end(), after) + 1;
                order.insert (at, id);
                return command ("trackAdd", { { "id", id }, { "after", after } });
            }

            juce::String randomTrack()
            {
                return order[static_cast<std::size_t> (random.nextInt (static_cast<int> (order.size())))];
            }

            juce::var addClip (double start, const juce::String& trackId)
            {
                Clip c;
                c.id = "c" + juce::String (nextClip++);
                c.trackId = trackId;
                c.file = random.nextInt (files.size());
                c.length = 0.5 + random.nextDouble() * 2.5;
                c.offset = random.nextDouble() * (toneSeconds - 0.1 - c.length);
                c.start = std::max (0.0, start);
                c.gainDb = -6.0 * random.nextDouble();
                clips[c.id] = c;
                auto args = values (c);
                args.emplace_back ("sampleHash", juce::String::toHexString (c.file + 1).paddedLeft ('0', 64));
                args.emplace_back ("file", files[c.file].getFullPathName());
                return command ("clipAdd", args);
            }

            void trackEdit (double playhead, juce::Array<juce::var>& out)
            {
                const auto kind = random.nextInt (3);
                if (kind == 0 && order.size() > 4)
                {
                    // A track removed, whatever is sounding on it.
                    const auto id = randomTrack();
                    order.erase (std::find (order.begin(), order.end(), id));
                    for (auto it = clips.begin(); it != clips.end();)
                        it = it->second.trackId == id ? clips.erase (it) : std::next (it);
                    out.add (command ("trackRemove", { { "id", id } }));
                }
                else if (kind == 1 && order.size() > 1)
                {
                    const auto id = randomTrack();
                    order.erase (std::find (order.begin(), order.end(), id));
                    const auto after = random.nextBool() ? juce::String() : randomTrack();
                    order.insert (after.isEmpty() ? order.begin() : std::find (order.begin(), order.end(), after) + 1,
                                  id);
                    out.add (command ("trackMove", { { "id", id }, { "after", after } }));
                }
                else
                {
                    // A new track, with clips under the playhead straight away.
                    out.add (addTrack());
                    const auto id = "t" + juce::String (nextTrack - 1);
                    for (int i = 0; i < 3; ++i)
                        out.add (addClip (playhead - 0.5 + random.nextDouble() * 2.0, id));
                }
            }

            void clipEdit (double playhead, bool near, juce::Array<juce::var>& out)
            {
                if (clips.empty())
                {
                    out.add (addClip (playhead, randomTrack()));
                    return;
                }

                // Edits at random can leave nothing under the playhead, which the MacBook heard as the
                // output going silent: then a clip is added there instead.
                if (near)
                {
                    const auto sounding = std::count_if (
                        clips.begin(), clips.end(), [&] (const auto& entry)
                        { return entry.second.start <= playhead && entry.second.end() > playhead + 0.1; });
                    if (sounding < minSounding)
                    {
                        out.add (addClip (playhead - 0.5 * random.nextDouble(), randomTrack()));
                        return;
                    }
                }

                // The clips the playhead is in, or is about to be.
                std::vector<Clip*> candidates;
                if (near)
                    for (auto& entry : clips)
                        if (entry.second.start < playhead + 1.0 && entry.second.end() > playhead - 0.1)
                            candidates.push_back (&entry.second);
                if (candidates.empty())
                {
                    auto it = clips.begin();
                    std::advance (it, random.nextInt (static_cast<int> (clips.size())));
                    candidates.push_back (&it->second);
                }
                auto& c = *candidates[static_cast<std::size_t> (random.nextInt (static_cast<int> (candidates.size())))];

                const auto r = random.nextFloat();
                if (r < 0.5f)
                {
                    // Moved a little, as a drag does, now and then to another track.
                    c.start = std::max (0.0, c.start + (random.nextDouble() - 0.5) * 0.8);
                    if (random.nextInt (5) == 0)
                        c.trackId = randomTrack();
                }
                else if (r < 0.7f)
                {
                    // Trimmed at either end, keeping inside its file.
                    if (random.nextBool())
                        c.length = juce::jlimit (0.1, toneSeconds - 0.05 - c.offset,
                                                 c.length + (random.nextDouble() - 0.5) * 0.6);
                    else
                    {
                        auto d = (random.nextDouble() - 0.5) * 0.6;
                        d = std::max ({ d, -c.offset, -c.start });
                        d = std::min (d, c.length - 0.1);
                        c.start += d;
                        c.offset += d;
                        c.length -= d;
                    }
                }
                else if (r < 0.8f)
                {
                    c.gainDb = -12.0 * random.nextDouble();
                }
                else if (r < 0.9f && clips.size() > 50)
                {
                    const auto id = c.id;
                    clips.erase (id);
                    out.add (command ("clipRemove", { { "id", id } }));
                    return;
                }
                else
                {
                    out.add (addClip (playhead - 0.5 + random.nextDouble() * 2.0, randomTrack()));
                    return;
                }
                out.add (command ("clipSet", values (c)));
            }

            using Args = std::vector<std::pair<juce::String, juce::var>>;

            static Args values (const Clip& c)
            {
                return { { "id", c.id },         { "trackId", c.trackId }, { "start", c.start },
                         { "length", c.length }, { "offset", c.offset },   { "gainDb", c.gainDb },
                         { "fadeIn", clipFade }, { "fadeOut", clipFade },  { "fadeInCurve", 0.0 },
                         { "fadeOutCurve", 0.0 } };
            }

            static juce::var command (const juce::String& type, const Args& args)
            {
                auto* a = new juce::DynamicObject();
                for (const auto& [name, value] : args)
                    a->setProperty (name, value);
                auto* c = new juce::DynamicObject();
                c->setProperty ("type", type);
                c->setProperty ("args", juce::var (a));
                return juce::var (c);
            }

            juce::Array<juce::File> files;
            juce::Random random;
            std::vector<juce::String> order;
            std::map<juce::String, Clip> clips;
            int nextTrack = 0, nextClip = 0;
        };

        //==============================================================================
        enum class Phase
        {
            still,
            edits,
            storm
        };

        const char* nameOf (Phase p)
        {
            switch (p)
            {
                case Phase::still: return "still";
                case Phase::edits: return "edits";
                case Phase::storm: return "storm";
            }
            return "";
        }

        const char* describe (Phase p)
        {
            switch (p)
            {
                case Phase::still: return "playing, no edits";
                case Phase::edits: return "10 edits a second, half at the clips playing";
                case Phase::storm: return "3 edits every frame at the clips playing, and a track every 3 s";
            }
            return "";
        }

        struct Result
        {
            Phase phase = Phase::still;
            bool loaded = false;
            double seconds = 0.0;
            std::size_t fromSample = 0, toSample = 0;
            juce::int64 batches = 0, commands = 0, refused = 0, fades = 0, lateFades = 0;
            juce::int64 late = 0, dropouts = -1, ruleBreaks = 0, callbacks = 0;
            int transportStops = 0;
            /** Times the check found, looking every pass of its loop (about a millisecond), that a
                clip's read had missed Tracktion's file cache since it last looked: the clip was
                silent for that block, a gap, and came back over 10 ms, with no click to find (#185). */
            juce::int64 missedReads = 0;
            std::vector<double> rebuildMs;
            std::vector<double> clicks; ///< seconds from the start of the recording
            /** Of the clicks, those at the first block start after a batch whose fade was late:
                the graph rebuild outran the look-ahead, so the clip was cut, not faded. */
            std::vector<double> lateCuts;
            int blocks = 0; ///< blocks searched for ticks at their start
            double blockTickDb = -std::numeric_limits<double>::infinity(); ///< their median bend, findBlockTicks
            int bentBlocks = 0; ///< of them, those bent at their start, findBlockTicks
            juce::String lastRefusal;
        };

        double bentPercent (const Result& r)
        {
            return r.blocks > 0 ? 100.0 * r.bentBlocks / r.blocks : 0.0;
        }

        double median (std::vector<double> v)
        {
            if (v.empty())
                return 0.0;
            std::sort (v.begin(), v.end());
            return v[v.size() / 2];
        }

        double largest (const std::vector<double>& v)
        {
            return v.empty() ? 0.0 : *std::max_element (v.begin(), v.end());
        }

        juce::String ms (double v)
        {
            // juce::String (v, 0) would give every decimal, not none.
            return (v < 10.0 ? juce::String (v, 1) : juce::String (juce::roundToInt (v))) + " ms";
        }

        juce::String clock (double seconds)
        {
            const auto m = static_cast<int> (seconds / 60.0);
            return juce::String (m) + ":" + juce::String (seconds - 60.0 * m, 3).paddedLeft ('0', 6);
        }

        juce::File writeTone (const juce::File& file, double hz)
        {
            const auto n = static_cast<int> (toneSeconds * toneRate);
            juce::AudioBuffer<float> buffer (2, n);
            for (int i = 0; i < n; ++i)
            {
                const auto v =
                    toneLevel * static_cast<float> (std::sin (juce::MathConstants<double>::twoPi * hz * i / toneRate));
                buffer.setSample (0, i, v);
                buffer.setSample (1, i, v);
            }
            std::unique_ptr<juce::OutputStream> out = std::make_unique<juce::FileOutputStream> (file);
            juce::WavAudioFormat wav;
            if (const auto writer = wav.createWriterFor (
                    out,
                    juce::AudioFormatWriterOptions().withSampleRate (toneRate).withNumChannels (2).withBitsPerSample (
                        24)))
                writer->writeFromAudioSampleBuffer (buffer, 0, n);
            return file;
        }

        void writeMono (const juce::File& file, const std::vector<float>& samples, std::size_t count, double rate)
        {
            const auto n = static_cast<int> (std::min (count, samples.size()));
            juce::AudioBuffer<float> buffer (1, std::max (1, n));
            buffer.clear();
            for (int i = 0; i < n; ++i)
                buffer.setSample (0, i, samples[static_cast<std::size_t> (i)]);
            file.deleteFile();
            std::unique_ptr<juce::OutputStream> out = std::make_unique<juce::FileOutputStream> (file);
            juce::WavAudioFormat wav;
            if (const auto writer = wav.createWriterFor (
                    out,
                    juce::AudioFormatWriterOptions().withSampleRate (rate).withNumChannels (1).withBitsPerSample (24)))
                writer->writeFromAudioSampleBuffer (buffer, 0, n);
        }

        /**
            How sharply blocks bend at their start, as the median over the blocks searched, in
            decibels: as when what plays each block does not quite carry on from the last.
            Tracktion's Lagrange resampler did that on every block wherever it resampled (#29),
            each tick too small to count as a click but heard together as crackle. The fourth
            difference all but cancels the tones, so what is left is the tick. Returns the blocks
            searched and the median, or -inf for none.
        */
        struct BlockTicks
        {
            int blocks = 0;
            double medianDb = -std::numeric_limits<double>::infinity();
            int bent = 0; ///< blocks with a fourth difference over bentLimitDb in their first bentHead samples
        };

        BlockTicks findBlockTicks (const std::vector<float>& x, std::size_t from, std::size_t to, double rate,
                                   int blockSize, const std::vector<std::pair<std::size_t, std::size_t>>& stops)
        {
            const auto block = static_cast<std::size_t> (std::max (blockSize, bentHead * 2));
            const auto head = static_cast<std::size_t> (blockTickHead);
            const auto around = static_cast<std::size_t> (ignoreAroundStopSeconds * rate);
            const auto d4 = [&x] (std::size_t n)
            { return std::abs (x[n] - 4.0f * x[n - 1] + 6.0f * x[n - 2] - 4.0f * x[n - 3] + x[n - 4]); };
            std::vector<double> bends;
            const auto bentLimit = static_cast<float> (std::pow (10.0, bentLimitDb / 20.0));
            int bent = 0;
            // Recording starts at the start of a block, so blocks begin at multiples of the size.
            for (auto start =
                     (std::max (from, static_cast<std::size_t> (ignoreAtStartSeconds * rate)) / block + 1) * block;
                 start + block <= std::min (to, x.size()); start += block)
            {
                const auto near =
                    std::any_of (stops.begin(), stops.end(), [&] (const std::pair<std::size_t, std::size_t>& s)
                                 { return start + block + around >= s.first && start <= s.second + around; });
                if (near)
                    continue;
                float first = 0.0f, most = 0.0f;
                for (auto n = start; n < start + static_cast<std::size_t> (bentHead); ++n)
                {
                    most = std::max (most, d4 (n));
                    if (n < start + head)
                        first = most;
                }
                bends.push_back (first);
                bent += most > bentLimit ? 1 : 0;
            }
            if (bends.empty())
                return {};
            const auto middle = bends.begin() + static_cast<std::ptrdiff_t> (bends.size() / 2);
            std::nth_element (bends.begin(), middle, bends.end());
            return { static_cast<int> (bends.size()),
                     *middle > 0.0 ? 20.0 * std::log10 (*middle) : -std::numeric_limits<double>::infinity(), bent };
        }

        /** Where the second difference jumps, in seconds, outside the stretches to ignore. */
        std::vector<double> findClicks (const std::vector<float>& x, std::size_t from, std::size_t to, double rate,
                                        const std::vector<std::pair<std::size_t, std::size_t>>& stops)
        {
            std::vector<double> out;
            const auto ignore = [&] (std::size_t n)
            {
                if (static_cast<double> (n) < ignoreAtStartSeconds * rate)
                    return true;
                const auto around = static_cast<std::size_t> (ignoreAroundStopSeconds * rate);
                return std::any_of (stops.begin(), stops.end(), [&] (const std::pair<std::size_t, std::size_t>& s)
                                    { return n + around >= s.first && n <= s.second + around; });
            };
            const auto gap = static_cast<std::size_t> (clickGapSeconds * rate);
            std::size_t last = 0;
            for (auto n = std::max<std::size_t> (from, 2); n < to && n < x.size(); ++n)
            {
                const auto d2 = x[n] - 2.0f * x[n - 1] + x[n - 2];
                if (std::abs (d2) <= clickThreshold || ignore (n) || (last != 0 && n < last + gap))
                    continue;
                last = n;
                out.push_back (static_cast<double> (n) / rate);
            }
            return out;
        }

        //==============================================================================
        class Check
        {
        public:
            Check (const Options& o, juce::String v) : options (o), version (std::move (v)) {}

            int run()
            {
                if (! options.out.createDirectory())
                {
                    std::cout << "Cannot make the folder " << options.out.getFullPathName() << std::endl;
                    return 2;
                }
                say ("CollabGod edit check (#29). Writing to " + options.out.getFullPathName());

                const ScopedSilentLog silent;
                const ScopedLogCapture captured;
                if (options.stacks)
                    realtime::setCaptureStacks (true);

                const auto code = play();
                options.out.getChildFile ("log.txt").replaceWithText (captured.lines().joinIntoString ("\n") + "\n",
                                                                      false, false, "\n");
                if (code == 2)
                    return code;

                if (options.bench)
                {
                    say ("Running the engine bench on a simulated sound card (about two minutes)...");
                    std::ostringstream bench;
                    runEngineBench (bench);
                    options.out.getChildFile ("bench.md")
                        .replaceWithText (juce::String (bench.str()), false, false, "\n");
                }

                const auto passed = writeReport();
                say ("");
                say (passed ? "PASSED" : "FOUND A PROBLEM");
                say ("Report: " + options.out.getChildFile ("report.md").getFullPathName());
                say ("Folder: " + options.out.getFullPathName());
                say ("Paste report.md into the issue, and listen to output.wav (in the same folder) around any click "
                     "it lists.");
                return passed ? 0 : 1;
            }

        private:
            static void say (const juce::String& line) { std::cout << line << std::endl; }

            /** The folder, from the home folder on where it is under it: report.md is pasted into a
                public issue, and the full path holds the person's user name. */
            juce::String shownFolder() const
            {
                const auto home = juce::File::getSpecialLocation (juce::File::userHomeDirectory);
                return options.out.isAChildOf (home) ? "~/" + options.out.getRelativePathFrom (home).replace ("\\", "/")
                                                     : options.out.getFileName();
            }

            static void pumpFor (double ms)
            {
                const auto end = juce::Time::getMillisecondCounterHiRes() + ms;
                while (juce::Time::getMillisecondCounterHiRes() < end)
                    juce::MessageManager::getInstance()->runDispatchLoopUntil (1);
            }

            int play()
            {
                EngineHost::Options audio;
                std::unique_ptr<juce::TemporaryFile> simulatedSettings;
                if (options.simulated)
                {
                    simulatedSettings = std::make_unique<juce::TemporaryFile> ("collabgod-edit-check");
                    audio.settingsFolder = simulatedSettings->getFile();
                    audio.systemDevices = false;
                    auto type = std::make_unique<SimulatedAudioDeviceType> (SimulatedAudioDeviceType::Clock::realTime);
                    simulatedType = type.get();
                    audio.extraTypes.push_back (std::move (type));
                }

                auto host = std::make_unique<EngineHost> (std::move (audio));
                auto projection = std::make_unique<EngineProjection> (*host);
                auto bridgeHost = std::make_unique<BridgeHost> (HostSettings {});
                bridgeHost->setProjection (projection.get());
                const auto cleanUp = [&]
                {
                    host->getEdit().getTransport().stop (false, false);
                    host->getEngine().getDeviceManager().setGlobalOutputAudioProcessor (nullptr);
                    bridgeHost.reset();
                    projection.reset();
                    host.reset();
                    if (simulatedSettings != nullptr)
                        simulatedSettings->getFile().deleteRecursively();
                };

                if (options.simulated && (options.simulatedRate > 0.0 || options.simulatedBlock > 0))
                {
                    // Another rate or block size on the simulated card: at 48 kHz the 44.1 kHz tones
                    // are resampled, as on most real machines.
                    const auto st = host->status();
                    AudioChoice choice;
                    choice.type = st.type;
                    choice.device = st.device;
                    choice.sampleRate = options.simulatedRate;
                    choice.bufferSize = options.simulatedBlock;
                    host->choose (choice);
                }

                say ("Waiting for the audio output to settle...");
                const auto settleBy = juce::Time::getMillisecondCounterHiRes() + 15000.0;
                while (! host->isSettled() && juce::Time::getMillisecondCounterHiRes() < settleBy)
                    pumpFor (20);
                status = host->status();
                if (! host->isSettled() || status.sampleRate <= 0.0)
                {
                    say ("No audio output opened: " + (status.message.isEmpty() ? "it did not settle" : status.message)
                         + ". Choose one in the app's audio settings first.");
                    cleanUp();
                    return 2;
                }
                say ("Playing on " + status.type + ": " + status.device + ", " + juce::String (status.sampleRate, 0)
                     + " Hz, " + juce::String (status.bufferSize) + " samples");

                // The session, its files written first.
                const auto toneFolder = options.out.getChildFile ("tones");
                toneFolder.createDirectory();
                juce::Array<juce::File> files;
                for (std::size_t i = 0; i < toneHz.size(); ++i)
                    files.add (writeTone (
                        toneFolder.getChildFile ("tone-" + juce::String (static_cast<int> (i)) + ".wav"), toneHz[i]));
                const auto passes = options.load ? 2 : 1;
                const auto totalSeconds = passes * 3 * options.phaseSeconds + 5.0;
                Session session (files, 29);
                const auto opened = dispatch (*bridgeHost, session.build (options.clips, totalSeconds + 5.0));
                if (! opened)
                {
                    say ("The engine refused the session: " + projection->stats().lastRefusal);
                    cleanUp();
                    return 2;
                }
                openMs = projection->lastBatchMs();
                clips = session.clipCount();

                // The tap, with room for the whole run.
                rate = status.sampleRate;
                auto tapOwner = std::make_unique<OutputTap> (static_cast<std::size_t> ((totalSeconds + 30.0) * rate));
                auto* tap = tapOwner.get();
                host->getEngine().getDeviceManager().setGlobalOutputAudioProcessor (std::move (tapOwner));

                auto& transport = host->getEdit().getTransport();
                transport.looping = false;
                transport.setPosition (te::TimePosition());
                tap->recording.store (true, std::memory_order_release);
                transport.play (false);
                pumpFor (300);
                // Every file is one the session opened with, read by now: a read that misses from here on
                // is a gap in a clip.
                auto& fileCache = host->getEngine().getAudioFileManager().cache;
                fileCache.hasCacheMissed (true);

                // From where the transport stopped to where it was playing again, in the recording.
                std::vector<std::pair<std::size_t, std::size_t>> stops;
                const auto keepPlaying = [&]
                {
                    if (transport.isPlaying())
                        return;
                    // Tracktion stops the transport around a MIDI device scan (#101); a person would
                    // press play again. Counted, and not searched for clicks from the stop until it
                    // plays again: on a slow machine that took longer than the margin around it.
                    const auto stoppedAt = tap->size();
                    transport.play (false);
                    const auto giveUp = juce::Time::getMillisecondCounterHiRes() + 3000.0;
                    while (! transport.isPlaying() && juce::Time::getMillisecondCounterHiRes() < giveUp)
                        juce::MessageManager::getInstance()->runDispatchLoopUntil (1);
                    // Playing again by the transport's account; the first audio can come a little later.
                    const auto resumed = tap->size() + static_cast<std::size_t> (0.2 * rate);
                    while (tap->size() < resumed && juce::Time::getMillisecondCounterHiRes() < giveUp + 1000.0)
                        juce::MessageManager::getInstance()->runDispatchLoopUntil (1);
                    stops.emplace_back (stoppedAt, tap->size());
                    stopTimes.push_back (static_cast<double> (stoppedAt) / rate);
                    say ("  " + clock (static_cast<double> (stoppedAt) / rate)
                         + " the transport stopped by itself (#101); playing again");
                };

                for (int pass = 0; pass < passes; ++pass)
                {
                    const auto loaded = pass == 1;
                    std::unique_ptr<Load> load;
                    if (loaded)
                    {
                        loadThreads = std::max (1, juce::SystemStats::getNumCpus() - 1);
                        load = std::make_unique<Load> (loadThreads);
                        pumpFor (500);
                    }

                    for (const auto phase : { Phase::still, Phase::edits, Phase::storm })
                    {
                        // Where it starts in output.wav, so a sound heard now can be found there.
                        say (juce::String ("  ") + clock (static_cast<double> (tap->size()) / rate) + " "
                             + (loaded ? "busy CPUs, " : "") + nameOf (phase) + ": " + describe (phase) + ", "
                             + juce::String (options.phaseSeconds, 0) + " s");
                        Result r;
                        r.phase = phase;
                        r.loaded = loaded;
                        const auto before = projection->stats();
                        const auto late0 = host->lateCallbacks();
                        const auto dropouts0 = host->status().deviceDropouts;
                        const auto rules0 = realtime::counts().total();
                        const auto stops0 = stops.size();
                        r.fromSample = tap->size();
                        const auto t0 = juce::Time::getMillisecondCounterHiRes();
                        auto nextEdit = t0, nextTrackEdit = t0 + stormTrackEditSeconds * 1000.0;
                        auto nextStall = t0;

                        while (juce::Time::getMillisecondCounterHiRes() - t0 < options.phaseSeconds * 1000.0)
                        {
                            keepPlaying();
                            const auto now = juce::Time::getMillisecondCounterHiRes();
                            if (options.stalls && simulatedType != nullptr && now >= nextStall)
                            {
                                if (auto* d = host->getDeviceManager().getCurrentAudioDevice())
                                    if (auto* sim = simulatedType->findOpenDevice (d->getName()))
                                        sim->stall (60);
                                nextStall = now + 250.0;
                            }
                            if (phase != Phase::still && now >= nextEdit)
                            {
                                const auto storm = phase == Phase::storm;
                                const auto tracks = storm && now >= nextTrackEdit;
                                if (tracks)
                                    nextTrackEdit = now + stormTrackEditSeconds * 1000.0;
                                const auto playhead = transport.getPosition().inSeconds();
                                const auto edits =
                                    session.edits (playhead, storm ? stormEditsPerFrame : 1, storm, tracks);
                                const auto lateBefore = projection->stats().lateFades;
                                if (! dispatch (*bridgeHost, edits))
                                    ++r.refused;
                                batchMarks.push_back (
                                    { tap->size(), describeBatch (edits), projection->stats().lateFades > lateBefore });
                                r.rebuildMs.push_back (projection->lastBatchMs().second);
                                nextEdit =
                                    std::max (nextEdit + 1000.0 * (storm ? frameSeconds : 1.0 / editsPerSecond), now);
                            }
                            if (fileCache.hasCacheMissed (true))
                                ++r.missedReads;
                            juce::MessageManager::getInstance()->runDispatchLoopUntil (1);
                        }

                        const auto after = projection->stats();
                        r.seconds = (juce::Time::getMillisecondCounterHiRes() - t0) / 1000.0;
                        r.toSample = tap->size();
                        r.batches = after.batches - before.batches;
                        r.commands = after.commands - before.commands;
                        r.fades = after.fades - before.fades;
                        r.lateFades = after.lateFades - before.lateFades;
                        r.refused = std::max<juce::int64> (r.refused, after.refused - before.refused);
                        r.lastRefusal = after.lastRefusal;
                        r.late = host->lateCallbacks() - late0;
                        const auto dropouts1 = host->status().deviceDropouts;
                        r.dropouts = dropouts0 < 0 || dropouts1 < 0 ? -1 : dropouts1 - dropouts0;
                        r.ruleBreaks = realtime::counts().total() - rules0;
                        r.callbacks = static_cast<juce::int64> (
                            std::llround (r.seconds * rate / std::max (1, status.bufferSize)));
                        r.transportStops = static_cast<int> (stops.size() - stops0);
                        results.push_back (std::move (r));
                    }
                }

                tap->recording.store (false, std::memory_order_release);
                transport.stop (false, false);
                pumpFor (200);
                tapFull = tap->full.load();

                // Clicks, phase by phase, then what was played, to listen to.
                for (auto& r : results)
                {
                    r.clicks = findClicks (tap->samples, r.fromSample, r.toSample, rate, stops);
                    for (const auto c : r.clicks)
                        if (cutByLateFade (c))
                            r.lateCuts.push_back (c);
                    const auto ticks =
                        findBlockTicks (tap->samples, r.fromSample, r.toSample, rate, status.bufferSize, stops);
                    r.blocks = ticks.blocks;
                    r.blockTickDb = ticks.medianDb;
                    r.bentBlocks = ticks.bent;
                    for (const auto c : r.clicks)
                        if (clickDetails.size() < 20)
                            clickDetails.add (describeClick (tap->samples, c));
                }
                writeMono (options.out.getChildFile ("output.wav"), tap->samples, tap->size(), rate);

                if (options.stacks)
                    for (const auto& report : realtime::reports())
                        stacks.add (juce::String (report.describe (12)));

                cleanUp();
                toneFolder.deleteRecursively();
                return 0;
            }

            /** One batch through the bridge's side, as the page's would arrive. */
            static bool dispatch (BridgeHost& bridgeHost, const juce::Array<juce::var>& commands)
            {
                auto* params = new juce::DynamicObject();
                params->setProperty ("commands", juce::var (commands));
                const auto answer = bridge::dispatch (bridgeHost, bridge::commandBatchFunction, { juce::var (params) });
                return static_cast<bool> (answer["ok"]);
            }

            /** Writes report.md and results.json; returns whether the check passed. */
            bool writeReport()
            {
                juce::StringArray problems, notes;
                const auto timingCounts = ! options.simulated;

                for (const auto loaded : { false, true })
                {
                    const Result* still = nullptr;
                    for (const auto& r : results)
                        if (r.loaded == loaded && r.phase == Phase::still)
                            still = &r;
                    if (still == nullptr)
                        continue;
                    const juce::String where = loaded ? "with busy CPUs" : "as the machine is";
                    for (const auto& r : results)
                    {
                        if (r.loaded != loaded)
                            continue;
                        const juce::String name = juce::String (nameOf (r.phase)) + " (" + where + ")";
                        if (r.phase != Phase::storm && r.blocks > 0 && r.blockTickDb > blockTickLimitDb)
                            problems.add (name + ": blocks tick at their start, " + juce::String (r.blockTickDb, 0)
                                          + " dB at the median against a limit of " + juce::String (blockTickLimitDb, 0)
                                          + ", which is heard as crackle (docs/realtime.md, \"Resampling\")");
                        if (r.blocks > 0 && bentPercent (r) > bentBlocksLimitPercent)
                            problems.add (
                                name + ": " + juce::String (bentPercent (r), 1)
                                + " % of blocks bent at their start, against a limit of "
                                + juce::String (bentBlocksLimitPercent, 1)
                                + " %: a clip read afresh by a new graph, heard as crackle (docs/realtime.md, "
                                  "\"Fades on edits\")");
                        if (r.clicks.size() > r.lateCuts.size())
                        {
                            const auto first = std::find_if (r.clicks.begin(), r.clicks.end(),
                                                             [this] (double c) { return ! cutByLateFade (c); });
                            problems.add (name + ": "
                                          + juce::String (static_cast<int> (r.clicks.size() - r.lateCuts.size()))
                                          + " clicks in what the engine played, the first at " + clock (*first)
                                          + " in output.wav");
                        }
                        // A gap, with no click to find since a clip comes back from one over 10 ms (#185).
                        if (r.missedReads > 0)
                            problems.add (name + ": a clip's read missed the file cache " + juce::String (r.missedReads)
                                          + " times: the clip was silent for that block, a gap with no click "
                                            "(docs/realtime.md, \"Files not read before\")");
                        // A cut where a fade was late: the graph rebuild took longer than the
                        // look-ahead allowed, which is the machine's timing, like a late callback.
                        if (! r.lateCuts.empty())
                            (timingCounts ? problems : notes)
                                .add (name + ": " + juce::String (static_cast<int> (r.lateCuts.size()))
                                      + " cuts where a graph rebuild outran the look-ahead (a late fade), the "
                                        "first at "
                                      + clock (r.lateCuts.front()) + " in output.wav");
                        if (r.refused > 0)
                            problems.add (name + ": the engine refused " + juce::String (r.refused)
                                          + " batches: " + r.lastRefusal);
                        // With nothing else running, any late callback or dropout fails, with or
                        // without edits. With busy CPUs the load makes some by itself, so only more
                        // with edits than chance would give fails (editCheckChance).
                        if (! loaded)
                        {
                            if (r.late > 0)
                                (timingCounts ? problems : notes)
                                    .add (name + ": " + juce::String (r.late) + " late callbacks");
                            if (r.dropouts > 0)
                                (timingCounts ? problems : notes)
                                    .add (name + ": the driver reported " + juce::String (r.dropouts) + " dropouts");
                        }
                        else if (r.phase != Phase::still)
                        {
                            const auto chance = [&] (juce::int64 withEdits, juce::int64 without)
                            { return editCheckChance (withEdits, without, r.seconds, still->seconds); };
                            if (chance (r.late, still->late) < editCheckChanceLimit)
                                (timingCounts ? problems : notes)
                                    .add (name + ": " + juce::String (r.late) + " late callbacks, against "
                                          + juce::String (still->late)
                                          + " with no edits, more than chance would give (p = "
                                          + juce::String (chance (r.late, still->late), 3) + ")");
                            if (still->dropouts >= 0 && chance (r.dropouts, still->dropouts) < editCheckChanceLimit)
                                (timingCounts ? problems : notes)
                                    .add (name + ": the driver reported " + juce::String (r.dropouts)
                                          + " dropouts, against " + juce::String (still->dropouts)
                                          + " with no edits, more than chance would give (p = "
                                          + juce::String (chance (r.dropouts, still->dropouts), 3) + ")");
                        }
                        if (r.phase == Phase::storm && r.fades == 0)
                            problems.add (name + ": no edit faded, so the check did not test fades");
                    }
                }
                if (tapFull)
                    problems.add ("The recording ran out of room, so the end was not searched for clicks");

                juce::StringArray md;
                md.add ("# Edit check");
                md.add ("");
                md.add ("`CollabGod --edit-check` (#29), " + juce::Time::getCurrentTime().toString (true, true, false)
                        + ". " + version + ".");
                md.add ("");
                md.add ("**" + juce::String (problems.isEmpty() ? "Passed." : "Found a problem.") + "**");
                for (const auto& p : problems)
                    md.add ("- " + p);
                for (const auto& n : notes)
                    md.add ("- " + n + " (informational on a simulated sound card)");
                md.add ("");
                md.add ("| | |");
                md.add ("| --- | --- |");
                md.add ("| Machine | " + juce::SystemStats::getOperatingSystemName() + ", "
                        + juce::SystemStats::getCpuModel() + ", " + juce::String (juce::SystemStats::getNumCpus())
                        + " CPUs, " + juce::String (juce::SystemStats::getMemorySizeInMegabytes() / 1024) + " GB |");
                md.add ("| Output | " + status.type + ": " + status.device + " |");
                md.add ("| Rate and block | " + juce::String (rate, 0) + " Hz, " + juce::String (status.bufferSize)
                        + " samples (" + ms (1000.0 * status.bufferSize / rate) + "), output latency "
                        + ms (status.outputLatencyMs) + " |");
                md.add ("| Audio threads | " + juce::String (status.audioThreads) + " |");
                md.add ("| Session | " + juce::String (clips) + " clips of tones on " + juce::String (initialTracks)
                        + " tracks; opened in " + ms (openMs.first) + ", then a graph rebuild of " + ms (openMs.second)
                        + " |");
                md.add ("| Busy CPUs, second pass | "
                        + (options.load ? juce::String (loadThreads) + " threads kept busy" : juce::String ("not run"))
                        + " |");
                md.add ("");
                md.add ("| Pass | Phase | Seconds | Batches | Commands | Fades | Late fades | Graph rebuild, median "
                        "(max) | Late "
                        "callbacks | Driver dropouts | Rule breaks per block | Clicks | Missed reads | Ticks at block "
                        "starts (dB) | Blocks bent at their start | "
                        "Transport stops |");
                md.add ("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | "
                        "--- |");
                for (const auto& r : results)
                    md.add (
                        "| " + juce::String (r.loaded ? "busy CPUs" : "as is") + " | " + nameOf (r.phase) + " | "
                        + juce::String (r.seconds, 1) + " | " + juce::String (r.batches) + " | "
                        + juce::String (r.commands) + " | " + juce::String (r.fades) + " | "
                        + juce::String (r.lateFades) + " | "
                        + (r.rebuildMs.empty() ? juce::String ("-")
                                               : ms (median (r.rebuildMs)) + " (" + ms (largest (r.rebuildMs)) + ")")
                        + " | " + juce::String (r.late) + " | "
                        + (r.dropouts < 0 ? juce::String ("not counted") : juce::String (r.dropouts)) + " | "
                        + (realtime::coverage().sees (realtime::Rule::lock)
                               ? juce::String (
                                     juce::roundToInt (static_cast<double> (r.ruleBreaks)
                                                       / static_cast<double> (std::max<juce::int64> (1, r.callbacks))))
                               : juce::String ("not counted"))
                        + " | " + juce::String (static_cast<int> (r.clicks.size())) + " | "
                        + juce::String (r.missedReads) + " | "
                        + (r.blocks == 0 || ! std::isfinite (r.blockTickDb) ? juce::String ("-")
                                                                            : juce::String (r.blockTickDb, 0))
                        + " | " + (r.blocks == 0 ? juce::String ("-") : juce::String (bentPercent (r), 2) + " %")
                        + " | " + juce::String (r.transportStops) + " |");
                md.add ("");
                md.add (
                    "Phases: **still** is " + juce::String (describe (Phase::still)) + "; **edits** "
                    + describe (Phase::edits) + "; **storm** " + describe (Phase::storm)
                    + ". A late fade is one whose start the audio had passed by the time the new graph was ready, so "
                      "the look-ahead was too short for it (the look-ahead then grows); it may be heard as a cut. Late "
                      "callbacks are timed by the app (a callback longer than its block); driver dropouts "
                      "are the driver's own count of blocks it did not get in time, heard even when what the "
                      "engine played is clean. Rule breaks (counted on Linux only) "
                      "are the engine's "
                      "known locks and allocations on the audio thread (docs/realtime.md, E1 to E9), per block, to "
                      "compare phases. A click is a step in what the engine played that no tone or fade makes. A "
                      "missed read is a time the check found, looking about every millisecond, that a clip's read "
                      "had missed Tracktion's file cache: the clip is silent for that block and comes back over "
                      "10 ms, a gap with no click. Ticks "
                      "at "
                      "block starts is how sharply blocks bend at their very start, at the median: each too small to "
                      "be a click, but heard as crackle when most blocks do, as with Tracktion's default resampler. "
                      "Blocks bent at their start is the share with a bend over -65 dB in their first 12 samples: "
                      "as when a new graph reads a clip afresh, heard as crackle when it is many a second. Neither "
                      "searches where the transport stopped by itself (#101).");

                std::vector<double> allClicks;
                for (const auto& r : results)
                    allClicks.insert (allClicks.end(), r.clicks.begin(), r.clicks.end());
                if (! stopTimes.empty())
                {
                    juce::StringArray at;
                    for (const auto t : stopTimes)
                        at.add (clock (t));
                    md.add ("");
                    md.add ("The transport stopped by itself (#101) at " + at.joinIntoString (", ")
                            + " in output.wav, and the check played it again. The gap and the restart can be heard "
                              "there; they are not searched for clicks.");
                }
                if (! allClicks.empty())
                {
                    md.add ("");
                    juce::StringArray at;
                    for (std::size_t i = 0; i < std::min<std::size_t> (allClicks.size(), 20); ++i)
                        at.add (clock (allClicks[i]));
                    md.add ("Clicks in output.wav at " + at.joinIntoString (", ")
                            + (allClicks.size() > 20 ? ", and more" : "") + ".");
                    md.add ("");
                    md.add ("At a block start, a click is most likely a new playback graph that started where the "
                            "old one did not leave off; inside a block, the edge of a clip that had no fade. The "
                            "batch before it is the edit most likely to blame.");
                    md.add ("");
                    for (const auto& d : clickDetails)
                        md.add ("- " + d);
                }
                if (! stacks.isEmpty())
                {
                    md.add ("");
                    md.add ("## Where the audio thread broke a rule (--realtime-stacks)");
                    md.add ("");
                    md.add ("```");
                    md.addArray (stacks);
                    md.add ("```");
                }
                md.add ("");
                md.add ("Everything this run wrote, output.wav included, is in " + shownFolder() + ".");
                options.out.getChildFile ("report.md")
                    .replaceWithText (md.joinIntoString ("\n") + "\n", false, false, "\n");
                std::cout << md.joinIntoString ("\n") << std::endl;

                // The same numbers for a program to compare runs.
                auto* root = new juce::DynamicObject();
                root->setProperty ("version", version);
                root->setProperty ("passed", problems.isEmpty());
                root->setProperty ("problems", juce::var (juce::Array<juce::var> (problems.begin(), problems.size())));
                root->setProperty ("os", juce::SystemStats::getOperatingSystemName());
                root->setProperty ("cpu", juce::SystemStats::getCpuModel());
                root->setProperty ("cpus", juce::SystemStats::getNumCpus());
                root->setProperty ("simulated", options.simulated);
                root->setProperty ("driver", status.type);
                root->setProperty ("device", status.device);
                root->setProperty ("sampleRate", rate);
                root->setProperty ("bufferSize", status.bufferSize);
                root->setProperty ("audioThreads", status.audioThreads);
                root->setProperty ("clips", clips);
                root->setProperty ("busyThreads", loadThreads);
                juce::Array<juce::var> phases;
                for (const auto& r : results)
                {
                    auto* p = new juce::DynamicObject();
                    p->setProperty ("phase", juce::String (nameOf (r.phase)));
                    p->setProperty ("busyCpus", r.loaded);
                    p->setProperty ("seconds", r.seconds);
                    p->setProperty ("batches", r.batches);
                    p->setProperty ("commands", r.commands);
                    p->setProperty ("refused", r.refused);
                    p->setProperty ("fades", r.fades);
                    p->setProperty ("lateFades", r.lateFades);
                    p->setProperty ("rebuildMedianMs", median (r.rebuildMs));
                    p->setProperty ("rebuildMaxMs", largest (r.rebuildMs));
                    p->setProperty ("lateCallbacks", r.late);
                    p->setProperty ("driverDropouts", r.dropouts);
                    p->setProperty ("ruleBreaks", r.ruleBreaks);
                    p->setProperty ("transportStops", r.transportStops);
                    p->setProperty ("missedReads", r.missedReads);
                    juce::Array<juce::var> clicks;
                    for (const auto c : r.clicks)
                        clicks.add (c);
                    p->setProperty ("clicksAtSeconds", juce::var (clicks));
                    juce::Array<juce::var> lateCuts;
                    for (const auto c : r.lateCuts)
                        lateCuts.add (c);
                    p->setProperty ("lateFadeCutsAtSeconds", juce::var (lateCuts));
                    p->setProperty ("blocks", r.blocks);
                    p->setProperty ("blockStartTickDb", std::isfinite (r.blockTickDb) ? r.blockTickDb : -999.0);
                    p->setProperty ("blocksBentAtStart", r.bentBlocks);
                    phases.add (juce::var (p));
                }
                root->setProperty ("phases", juce::var (phases));
                options.out.getChildFile ("results.json")
                    .replaceWithText (juce::JSON::toString (juce::var (root)), false, false, "\n");

                return problems.isEmpty();
            }

            Options options;
            juce::String version;
            AudioStatus status;
            double rate = 0.0;
            int clips = 0, loadThreads = 0;
            std::pair<double, double> openMs;
            bool tapFull = false;
            std::vector<Result> results;
            juce::StringArray stacks;
            SimulatedAudioDeviceType* simulatedType = nullptr; // owned by the device manager
            /** Where in the recording a batch was sent, what it held, and whether a fade in it
                was late. */
            struct BatchMark
            {
                std::size_t at = 0;
                juce::String what;
                bool lateFade = false;
            };
            std::vector<BatchMark> batchMarks;
            juce::StringArray clickDetails;
            /** When the transport stopped by itself, in seconds of output.wav. */
            std::vector<double> stopTimes;

            static juce::String describeBatch (const juce::Array<juce::var>& commands)
            {
                std::map<juce::String, int> counts;
                for (const auto& c : commands)
                    ++counts[c["type"].toString()];
                juce::StringArray parts;
                for (const auto& [type, n] : counts)
                    parts.add (n == 1 ? type : type + " x" + juce::String (n));
                return parts.joinIntoString (", ");
            }

            /** A click's time, size, where in its block, and the batch sent before it. */
            juce::String describeClick (const std::vector<float>& x, double seconds) const
            {
                const auto n = static_cast<std::size_t> (std::llround (seconds * rate));
                const auto d2 = n >= 2 && n < x.size() ? x[n] - 2.0f * x[n - 1] + x[n - 2] : 0.0f;
                const auto block = static_cast<std::size_t> (std::max (1, status.bufferSize));
                const auto offset = n % block;
                juce::String text =
                    clock (seconds) + ": a step of " + juce::String (std::abs (d2), 3) + ", "
                    + (offset == 0 ? juce::String ("at a block start")
                                   : "sample " + juce::String (static_cast<int> (offset)) + " of its block");
                if (const auto* before = batchBefore (n))
                    text << ", " << ms (1000.0 * static_cast<double> (n - before->at) / rate) << " after a batch of "
                         << before->what;
                if (cutByLateFade (seconds))
                    text << "; a graph rebuild just before it outran the look-ahead (a late fade)";
                return text;
            }

            /** The last batch sent at or before sample n, or nullptr. */
            const BatchMark* batchBefore (std::size_t n) const
            {
                const auto before = std::find_if (batchMarks.rbegin(), batchMarks.rend(),
                                                  [n] (const BatchMark& m) { return m.at <= n; });
                return before != batchMarks.rend() ? &*before : nullptr;
            }

            /** A click at a block start within two blocks of a batch whose fade was late: the cut
                the late fade left, as the new graph started. Batches sent while the check is behind
                can share a place in the recording, so every one in that window counts. */
            bool cutByLateFade (double seconds) const
            {
                const auto n = static_cast<std::size_t> (std::llround (seconds * rate));
                const auto block = static_cast<std::size_t> (std::max (1, status.bufferSize));
                if (n % block != 0)
                    return false;
                return std::any_of (batchMarks.begin(), batchMarks.end(), [n, block] (const BatchMark& m)
                                    { return m.lateFade && m.at <= n && n - m.at <= 2 * block; });
            }
        };
    }

    juce::String editCheckUsage()
    {
        return "  --edit-check                 Check that edits while playing cause no dropouts or clicks, on the "
               "output\n"
               "                               chosen in the app (#29). About 5 minutes; writes a report to a "
               "folder\n"
               "    --out FOLDER               Where (default: CollabGod edit checks/<date and time> in the home "
               "folder)\n"
               "    --seconds N                Seconds per phase (default 20)\n"
               "    --clips N                  Clips in the session (default 1000)\n"
               "    --no-load                  Skip the second pass, with the other CPUs kept busy\n"
               "    --no-bench                 Skip the engine bench\n"
               "    --realtime-stacks          Also say where the audio thread broke a real-time rule\n"
               "    --simulated-audio          On a simulated sound card; timing is then only informational\n"
               "    --simulated-stalls         With --simulated-audio: hold up its audio thread for 60 ms every 250 "
               "ms\n"
               "    --simulated-rate N         With --simulated-audio: its sample rate (48000 resamples the tones)\n"
               "    --simulated-block N        With --simulated-audio: its block size\n";
    }

    double editCheckChance (juce::int64 withEdits, juce::int64 still, double editSeconds, double stillSeconds)
    {
        if (withEdits <= 0)
            return 1.0;
        const auto n = withEdits + std::max<juce::int64> (still, 0);
        const auto q = editSeconds > 0.0 && stillSeconds > 0.0 ? editSeconds / (editSeconds + stillSeconds) : 0.5;
        // The chance of withEdits or more of n, each in the phase with edits with chance q: the
        // binomial terms from k = 0, in logs so that a large n does not underflow.
        const auto ratio = std::log (q) - std::log1p (-q);
        auto logTerm = static_cast<double> (n) * std::log1p (-q);
        double p = 0.0;
        for (juce::int64 k = 0; k <= n; ++k)
        {
            if (k >= withEdits)
                p += std::exp (logTerm);
            logTerm += std::log (static_cast<double> (n - k)) - std::log (static_cast<double> (k + 1)) + ratio;
        }
        return std::min (1.0, p);
    }

    int runEditCheck (const juce::StringArray& args, const juce::String& version)
    {
        Options o;
        o.simulated = args.contains ("--simulated-audio");
        o.load = ! args.contains ("--no-load");
        o.bench = ! args.contains ("--no-bench");
        o.stacks = args.contains ("--realtime-stacks");
        o.stalls = args.contains ("--simulated-stalls");
        o.simulatedRate = valueAfter (args, "--simulated-rate").getDoubleValue();
        o.simulatedBlock = valueAfter (args, "--simulated-block").getIntValue();
        if (const auto s = valueAfter (args, "--seconds"); s.isNotEmpty())
            o.phaseSeconds = s.getDoubleValue();
        if (const auto c = valueAfter (args, "--clips"); c.isNotEmpty())
            o.clips = c.getIntValue();
        if (o.phaseSeconds < 1.0 || o.clips < 10)
        {
            std::cout << "--seconds takes 1 or more and --clips 10 or more\n" << editCheckUsage();
            return 2;
        }

        const auto out = valueAfter (args, "--out");
        o.out = out.isNotEmpty() ? juce::File::getCurrentWorkingDirectory().getChildFile (out)
                                 : // The home folder, not Documents, which macOS asks permission for.
                    juce::File::getSpecialLocation (juce::File::userHomeDirectory)
                        .getChildFile ("CollabGod edit checks")
                        .getChildFile (juce::Time::getCurrentTime().formatted ("%Y-%m-%d %H-%M-%S"));

        Check check (o, version);
        return check.run();
    }
}
