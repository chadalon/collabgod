// CollabGod. Copyright (C) 2026 chadalon and contributors.
// SPDX-License-Identifier: GPL-3.0-or-later
//
// `CollabGod --projection-test` and `--engine-bench` (#29). The engine projection carried
// out on Tracktion, on simulated sound cards, never the machine's own. Most tests use a
// sound card the test drives block by block, so the playhead moves only when a test says,
// and what played can be recorded and measured sample by sample.

#include "EngineProjectionTests.h"

#include "BridgeHost.h"
#include "EngineHost.h"
#include "EngineProjection.h"
#include "EngineTransport.h"
#include "Log.h"
#include "RealtimeCheck.h"
#include "SimulatedAudio.h"

// Tracktion's own nodes, to run a clip's fade node on its own (testStopInsideAFadeNode), in the
// order Tracktion's CompManager.cpp includes them: each needs the ones before it.
// clang-format off
#include <tracktion_engine/playback/graph/tracktion_TracktionEngineNode.h>
#include <tracktion_engine/playback/graph/tracktion_TracktionNodePlayer.h>
#include <tracktion_engine/playback/graph/tracktion_WaveNode.h>
#include <tracktion_engine/playback/graph/tracktion_FadeInOutNode.h>
// clang-format on

#include <algorithm>
#include <iostream>
#include <limits>
#include <map>
#include <optional>
#include <sstream>
#include <thread>
#include <unordered_map>

namespace te = tracktion;

namespace collabgod
{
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

        /** Where say() writes: standard output, or the bench's file in --edit-check. */
        std::ostream* sayTo = &std::cout;

        void say (const juce::String& line)
        {
            *sayTo << line << std::endl;
        }

        struct TempFolder
        {
            TempFolder() : folder (juce::File::createTempFile ("collabgod-projection-test"))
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

        constexpr double sampleRate = 44100.0;
        constexpr int block = 441; // the simulated device's default: 10 ms

        /** A stereo 24-bit file of `seconds` made of `sample (index)`, in the given format. */
        juce::File writeAudio (const juce::File& file, double seconds, const std::function<float (int)>& sample,
                               juce::AudioFormat& format, int bits = 24,
                               const std::unordered_map<juce::String, juce::String>& metadata = {})
        {
            const auto n = static_cast<int> (seconds * sampleRate);
            juce::AudioBuffer<float> buffer (2, n);
            for (int i = 0; i < n; ++i)
            {
                const auto v = sample (i);
                buffer.setSample (0, i, v);
                buffer.setSample (1, i, v);
            }

            file.deleteFile();
            std::unique_ptr<juce::OutputStream> out = std::make_unique<juce::FileOutputStream> (file);
            const auto writer = format.createWriterFor (out, juce::AudioFormatWriterOptions()
                                                                 .withSampleRate (sampleRate)
                                                                 .withNumChannels (2)
                                                                 .withBitsPerSample (bits)
                                                                 .withQualityOptionIndex (5)
                                                                 .withMetadataValues (metadata));
            if (writer != nullptr)
                writer->writeFromAudioSampleBuffer (buffer, 0, n);
            return file;
        }

        juce::File writeWav (const juce::File& file, double seconds, const std::function<float (int)>& sample)
        {
            juce::WavAudioFormat wav;
            return writeAudio (file, seconds, sample, wav);
        }

        /** A stereo 16-bit AIFF-C file, uncompressed (`NONE`), of `seconds` made of `sample (index)`,
            each sample a multiple of 1 / 32768. JUCE writes only plain AIFF, so this writes the
            chunks itself, as tools that write AIFF-C do: FVER, then COMM naming the compression. */
        juce::File writeAifc (const juce::File& file, double seconds, const std::function<float (int)>& sample)
        {
            const auto frames = static_cast<int> (seconds * sampleRate);
            juce::MemoryOutputStream sound;
            for (int i = 0; i < frames; ++i)
            {
                const auto v =
                    static_cast<juce::int16> (juce::jlimit (-32768, 32767, juce::roundToInt (sample (i) * 32768.0f)));
                sound.writeShortBigEndian (v);
                sound.writeShortBigEndian (v);
            }
            // The rate as an 80-bit extended float: exponent, then the integer part shifted to the top.
            const auto hz = static_cast<juce::uint64> (sampleRate);
            int top = 63;
            while (((hz >> top) & 1U) == 0)
                --top;
            const char name[] = "\x0enot compressed"; // a Pascal string, padded to an even length below

            juce::MemoryOutputStream body;
            body.write ("AIFC", 4);
            body.write ("FVER", 4);
            body.writeIntBigEndian (4);
            body.writeIntBigEndian (static_cast<int> (0xa2805140u)); // AIFF-C version 1
            body.write ("COMM", 4);
            body.writeIntBigEndian (38);
            body.writeShortBigEndian (2);
            body.writeIntBigEndian (frames);
            body.writeShortBigEndian (16);
            body.writeShortBigEndian (static_cast<short> (16383 + top));
            body.writeInt64BigEndian (static_cast<juce::int64> (hz << (63 - top)));
            body.write ("NONE", 4);
            body.write (name, 15);
            body.writeByte (0);
            body.write ("SSND", 4);
            body.writeIntBigEndian (static_cast<int> (sound.getDataSize()) + 8);
            body.writeIntBigEndian (0); // offset
            body.writeIntBigEndian (0); // block size
            body.write (sound.getData(), sound.getDataSize());

            juce::MemoryOutputStream form;
            form.write ("FORM", 4);
            form.writeIntBigEndian (static_cast<int> (body.getDataSize()));
            form.write (body.getData(), body.getDataSize());
            file.replaceWithData (form.getData(), form.getDataSize());
            return file;
        }

        juce::File writeTone (const juce::File& file, double hz, double seconds = 2.0, float level = 0.25f)
        {
            return writeWav (file, seconds,
                             [hz, level] (int i)
                             {
                                 return level
                                        * static_cast<float> (std::sin (juce::MathConstants<double>::twoPi * hz
                                                                        * static_cast<double> (i) / sampleRate));
                             });
        }

        //==============================================================================
        /** An engine on a simulated sound card, its projection, and the bridge's side, as the app has them. */
        struct Fixture
        {
            explicit Fixture (const juce::File& folder,
                              SimulatedAudioDeviceType::Clock clock = SimulatedAudioDeviceType::Clock::manual)
            {
                auto t = std::make_unique<SimulatedAudioDeviceType> (clock);
                type = t.get();
                EngineHost::Options options;
                options.settingsFolder = folder.getChildFile ("settings");
                options.systemDevices = false;
                options.extraTypes.push_back (std::move (t));
                options.watchForStalls = clock == SimulatedAudioDeviceType::Clock::realTime;
                host = std::make_unique<EngineHost> (std::move (options));
                projection = std::make_unique<EngineProjection> (*host);
                transport = std::make_unique<EngineTransport> (*host);
                bridge = std::make_unique<BridgeHost> (HostSettings {});
                bridge->setProjection (projection.get());
                bridge->setTransport (transport.get());
            }

            ~Fixture()
            {
                host->getEdit().getTransport().stop (false, false);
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

            /** Renders blocks on a thread of its own, as a driver would, then lets the message
                thread run its timers: the projection ends fades on one. */
            void render (int blocks) const
            {
                if (auto* d = device())
                {
                    std::thread audio ([d, blocks] { d->render (blocks); });
                    audio.join();
                }
                juce::MessageManager::getInstance()->runDispatchLoopUntil (1);
                if (! host->getEdit().getTransport().isPlaying())
                    stoppedSinceStart = true;
            }

            /** Whether the transport stopped at any point since start(): Tracktion stops it by
                itself around a MIDI device scan (#101), and the gap shows in what was recorded
                even if it plays again. A test that finds one says nothing, and skips it. */
            mutable bool stoppedSinceStart = false;

            /** Renders in steps of a few blocks, letting timers run between, as real time would. */
            void play (int blocks) const
            {
                for (int done = 0; done < blocks; done += 4)
                {
                    render (std::min (4, blocks - done));
                    pumpFor (2);
                }
            }

            /** Records the next `blocks` blocks, playing them as `play` does. */
            juce::AudioBuffer<float> record (int blocks) const
            {
                auto* d = device();
                if (d == nullptr)
                    return {};
                d->startRecording (blocks * block);
                play (blocks);
                return d->getRecording();
            }

            bool start (double fromSeconds)
            {
                pumpUntil ([this] { return host->isSettled(); }, settleWaitMs);
                auto& tracktionTransport = host->getEdit().getTransport();
                tracktionTransport.setPosition (te::TimePosition::fromSeconds (fromSeconds));
                tracktionTransport.play (false);
                pumpUntil ([&] { return tracktionTransport.isPlaying(); }, 3000);
                stoppedSinceStart = false;
                // Past the first graph and the first file reads.
                render (2);
                return tracktionTransport.isPlaying();
            }

            void stop() const { host->getEdit().getTransport().stop (false, false); }

            /** Runs commands as one batch through the bridge's side, as the page's batch arrives. */
            juce::var batch (const juce::var& commands) const
            {
                auto* params = new juce::DynamicObject();
                params->setProperty ("commands", commands);
                return bridge::dispatch (*bridge, bridge::commandBatchFunction, { juce::var (params) });
            }

            /** Runs C++ calls on the projection as one batch. */
            void batch (const std::function<void (EngineProjection&)>& fn) const
            {
                projection->beginBatch();
                try
                {
                    fn (*projection);
                }
                catch (const EngineProjection::Refusal& e)
                {
                    projection->endBatch();
                    throw;
                }
                projection->endBatch();
            }

            SimulatedAudioDeviceType* type = nullptr; // owned by the device manager
            std::unique_ptr<EngineHost> host;
            std::unique_ptr<EngineProjection> projection;
            std::unique_ptr<EngineTransport> transport;
            std::unique_ptr<BridgeHost> bridge;
        };

        /** The edit rendered offline, which waits for every file read: played live, a read the
            file cache cannot answer at once leaves the clip silent for that block instead (finding
            4), so two live runs differ wherever the cache was slow. */
        juce::AudioBuffer<float> renderOffline (const Fixture& f, const juce::File& file)
        {
            te::Renderer::renderToFile (f.host->getEdit(), file, false);
            juce::AudioFormatManager formats;
            formats.registerBasicFormats();
            juce::AudioBuffer<float> heard;
            if (const std::unique_ptr<juce::AudioFormatReader> reader { formats.createReaderFor (file) })
            {
                heard.setSize (static_cast<int> (reader->numChannels), static_cast<int> (reader->lengthInSamples));
                reader->read (&heard, 0, heard.getNumSamples(), 0, true, true);
            }
            return heard;
        }

        //==============================================================================
        // Comparing a readback with what an example expects.

        bool sameTime (double a, double b)
        {
            return std::abs (a - b) <= 1e-6;
        }

        /** A curve read back from the power Tracktion holds (EngineProjection::fadeCurveOf). */
        bool sameCurve (double a, const juce::var& b)
        {
            return b.isDouble() || b.isInt() ? std::abs (a - static_cast<double> (b)) <= 1e-9 : false;
        }

        /** The first way the readback differs from `expected` (an example's readback), or empty. */
        juce::String difference (const bridge::EngineReadback& actual, const juce::var& expected)
        {
            const auto* tracks = expected["tracks"].getArray();
            if (tracks == nullptr)
                return "the example has no tracks";

            const auto& timeline = expected["timeline"];
            if (! timeline.isObject())
                return "the example has no timeline";
            if (std::abs (actual.timeline.tempo - static_cast<double> (timeline["tempo"])) > 1e-6
                || actual.timeline.numerator != static_cast<int> (timeline["numerator"])
                || actual.timeline.denominator != static_cast<int> (timeline["denominator"]))
                return "the timeline reads back as " + juce::String (actual.timeline.tempo) + " in "
                       + juce::String (actual.timeline.numerator) + "/" + juce::String (actual.timeline.denominator)
                       + "; expected " + juce::JSON::toString (timeline, true);

            juce::StringArray actualIds, expectedIds;
            for (const auto& t : actual.tracks)
                actualIds.add (t.id);
            for (const auto& t : *tracks)
                expectedIds.add (t["id"].toString());
            if (actualIds != expectedIds)
                return "tracks [" + actualIds.joinIntoString (", ") + "], expected ["
                       + expectedIds.joinIntoString (", ") + "]";

            for (std::size_t i = 0; i < actual.tracks.size(); ++i)
            {
                const auto& track = actual.tracks[i];
                const auto* clips = (*tracks)[static_cast<int> (i)]["clips"].getArray();
                if (clips == nullptr || static_cast<int> (track.clips.size()) != clips->size())
                    return "track " + track.id + " has " + juce::String (track.clips.size()) + " clips, expected "
                           + juce::String (clips == nullptr ? 0 : clips->size());

                for (std::size_t j = 0; j < track.clips.size(); ++j)
                {
                    const auto& c = track.clips[j];
                    const auto& e = (*clips)[static_cast<int> (j)];
                    const auto expectedFile = juce::File (e["file"].toString()).getFullPathName();
                    const bool same = c.id == e["id"].toString() && c.trackId == e["trackId"].toString()
                                      && sameTime (c.start, e["start"]) && sameTime (c.length, e["length"])
                                      && sameTime (c.offset, e["offset"])
                                      && std::abs (c.gainDb - static_cast<double> (e["gainDb"])) <= 1e-4
                                      && sameTime (c.fadeIn, e["fadeIn"]) && sameTime (c.fadeOut, e["fadeOut"])
                                      && sameCurve (c.fadeInCurve, e["fadeInCurve"])
                                      && sameCurve (c.fadeOutCurve, e["fadeOutCurve"])
                                      && c.sampleHash == e["sampleHash"].toString() && c.file == expectedFile;
                    if (! same)
                        return "clip " + c.id + " reads back as " + juce::String (c.start) + " s + "
                               + juce::String (c.length) + " s, offset " + juce::String (c.offset) + ", "
                               + juce::String (c.gainDb) + " dB, fades " + juce::String (c.fadeIn) + "/"
                               + juce::String (c.fadeOut) + ", curves " + juce::String (c.fadeInCurve) + "/"
                               + juce::String (c.fadeOutCurve) + ", " + c.file + "; expected "
                               + juce::JSON::toString (e, true);
                    if (! c.playable)
                        return "clip " + c.id + " is not playable: " + c.file;
                }
            }
            return {};
        }

        bool equal (const bridge::EngineReadback& a, const bridge::EngineReadback& b)
        {
            return a.tracks == b.tracks && a.timeline == b.timeline;
        }

        //==============================================================================
        void testExamples (Results& r)
        {
            say ("The examples shared with the page's tests, on Tracktion");

            const TempFolder temp;
            const ScopedSilentLog silent;
            Fixture f (temp.folder);
            const auto samples = temp.folder.getChildFile ("samples");
            samples.createDirectory();
            writeTone (samples.getChildFile ("a.wav"), 220.0);
            writeTone (samples.getChildFile ("b.wav"), 330.0);
            writeTone (samples.getChildFile ("c.wav"), 440.0);

            const juce::File folder (COLLABGOD_PROJECTION_EXAMPLES_DIR);
            auto files = folder.findChildFiles (juce::File::findFiles, false, "*.json");
            files.sort();
            r.expect (files.size() >= 7, "the examples are in " + folder.getFullPathName());

            // `${samples}/` stands for the samples folder, in this platform's form, written as JSON.
            const auto prefix = (samples.getFullPathName() + juce::File::getSeparatorString()).replace ("\\", "\\\\");

            const auto clear = [&]
            {
                f.batch (juce::JSON::parse (R"([{"type":"engineReset","args":{"reason":"next example"}}])"));
                f.projection->finishFades();
            };

            for (const auto& file : files)
            {
                const auto example = juce::JSON::parse (file.loadFileAsString().replace ("${samples}/", prefix));
                const auto name = file.getFileName();
                clear();

                if (example.hasProperty ("commands"))
                {
                    const auto answer = f.batch (example["commands"]);
                    const bool refused = example.hasProperty ("failedAt");
                    r.expect (static_cast<bool> (answer["ok"]) != refused,
                              name + ": the batch is " + (refused ? "refused" : "carried out") + ": "
                                  + juce::JSON::toString (answer, true));
                    const auto diff = difference (f.bridge->engineReadback(), example["readback"]);
                    r.expect (diff.isEmpty(), name + ": " + diff);
                }

                if (example.hasProperty ("refusals"))
                {
                    f.batch (example["setup"]);
                    for (const auto& refusal : *example["refusals"].getArray())
                    {
                        const auto answer = f.batch (refusal["commands"]);
                        const auto what = refusal["what"].toString();
                        r.expect (! static_cast<bool> (answer["ok"]),
                                  name + ": " + what + " is refused: " + juce::JSON::toString (answer, true));
                        const auto diff = difference (f.bridge->engineReadback(), example["readback"]);
                        r.expect (diff.isEmpty(), name + ": " + what + " changes nothing: " + diff);
                    }
                }

                if (example.hasProperty ("batches"))
                {
                    int refused = 0;
                    for (const auto& batch : *example["batches"].getArray())
                        if (! static_cast<bool> (f.batch (batch)["ok"]))
                            ++refused;
                    r.expect (refused == 0, name + ": every batch is carried out; refused " + juce::String (refused));
                    const auto incremental = f.bridge->engineReadback();
                    auto diff = difference (incremental, example["readback"]);
                    r.expect (diff.isEmpty(), name + ", batch by batch: " + diff);

                    // The other way to the same engine: empty it and send the session again.
                    r.expect (static_cast<bool> (f.batch (example["rebuild"])["ok"]),
                              name + ": the rebuild is carried out");
                    const auto rebuilt = f.bridge->engineReadback();
                    diff = difference (rebuilt, example["readback"]);
                    r.expect (diff.isEmpty(), name + ", rebuilt from nothing: " + diff);
                    r.expect (equal (incremental, rebuilt), name + ": both ways read back exactly the same");
                    say ("  " + name + ": " + juce::String (example["batches"].size()) + " batches, then rebuilt: "
                         + juce::String (incremental.tracks.size()) + " tracks read back the same both ways");
                }
            }

            // Every clip plays with proxies off: Tracktion's WaveNodeRealTime (finding 4).
            clear();
            f.batch (juce::JSON::parse (folder.getChildFile ("01-add-tracks-and-clips.json")
                                            .loadFileAsString()
                                            .replace ("${samples}/", prefix))["commands"]);
            bool proxiesOff = true;
            int counted = 0;
            for (auto* track : te::getAudioTracks (f.host->getEdit()))
                for (auto* clip : track->getClips())
                    if (auto* audio = dynamic_cast<te::AudioClipBase*> (clip))
                    {
                        ++counted;
                        proxiesOff = proxiesOff && ! audio->canUseProxy();
                    }
            r.expect (counted == 3 && proxiesOff, "every clip has proxies off, so it plays with WaveNodeRealTime");
        }

        //==============================================================================
        float rms (const juce::AudioBuffer<float>& b, int from, int to)
        {
            from = juce::jlimit (0, b.getNumSamples(), from);
            to = juce::jlimit (from, b.getNumSamples(), to);
            return to > from ? b.getRMSLevel (0, from, to - from) : 0.0f;
        }

        float largestStep (const juce::AudioBuffer<float>& b, int from, int to)
        {
            float step = 0.0f;
            for (int ch = 0; ch < b.getNumChannels(); ++ch)
                for (int i = std::max (1, from); i < std::min (to, b.getNumSamples()); ++i)
                    step = std::max (step, std::abs (b.getSample (ch, i) - b.getSample (ch, i - 1)));
            return step;
        }

        /** Where in a recording the largest step is, for a failure to say: how far after its start,
            and where in its block. */
        juce::String whereLargestStep (const juce::AudioBuffer<float>& b)
        {
            int at = 0;
            float step = 0.0f;
            for (int i = 1; i < b.getNumSamples(); ++i)
                if (const auto s = std::abs (b.getSample (0, i) - b.getSample (0, i - 1)); s > step)
                {
                    step = s;
                    at = i;
                }
            return "at " + juce::String (1000.0 * at / sampleRate, 1) + " ms, sample " + juce::String (at % block)
                   + " of its block";
        }

        /** For a failure to say: the level of the blocks either side of the largest step (a copy
            that appears or vanishes, or the whole output going silent), and every clip Tracktion
            holds on each track, the model's or fading. */
        juce::String aroundLargestStep (const juce::AudioBuffer<float>& b, const Fixture& f)
        {
            int at = 0;
            float most = 0.0f;
            for (int i = 1; i < b.getNumSamples(); ++i)
                if (const auto s = std::abs (b.getSample (0, i) - b.getSample (0, i - 1)); s > most)
                {
                    most = s;
                    at = i;
                }
            const auto level = [&] (int from)
            {
                from = juce::jlimit (0, std::max (0, b.getNumSamples() - block), from);
                return b.getRMSLevel (0, from, std::min (block, b.getNumSamples() - from));
            };
            juce::String text = "block level before " + juce::String (level (at - block), 4) + ", after "
                                + juce::String (level (at), 4) + "; clips now:";
            for (auto* track : te::getAudioTracks (f.host->getEdit()))
                for (auto* clip : track->getClips())
                {
                    const auto p = clip->getPosition();
                    auto* wave = dynamic_cast<te::WaveAudioClip*> (clip);
                    text << " [" << clip->state[EngineProjection::modelIdProperty].toString() << " "
                         << juce::String (p.getStart().inSeconds(), 3) << "+"
                         << juce::String (p.getLength().inSeconds(), 3) << " "
                         << (wave != nullptr ? juce::String (wave->getGainDB(), 0) : juce::String()) << " dB]";
                }
            return text;
        }

        double playhead (const Fixture& f)
        {
            auto* context = f.host->getEdit().getCurrentPlaybackContext();
            return context != nullptr ? context->getPosition().inSeconds() : 0.0;
        }

        juce::var commands (const juce::String& json)
        {
            return juce::JSON::parse (json);
        }

        juce::String fileJson (const juce::File& file)
        {
            return juce::JSON::toString (file.getFullPathName());
        }

        //==============================================================================
        void testBothWaysSoundTheSame (Results& r)
        {
            say ("Sent batch by batch, or rebuilt from nothing: the same sound");

            const TempFolder temp;
            const ScopedSilentLog silent;
            Fixture f (temp.folder);
            const auto samples = temp.folder.getChildFile ("samples");
            samples.createDirectory();
            writeTone (samples.getChildFile ("a.wav"), 220.0);
            writeTone (samples.getChildFile ("b.wav"), 330.0);
            writeTone (samples.getChildFile ("c.wav"), 440.0);
            const auto prefix = (samples.getFullPathName() + juce::File::getSeparatorString()).replace ("\\", "\\\\");
            const auto example = juce::JSON::parse (juce::File (COLLABGOD_PROJECTION_EXAMPLES_DIR)
                                                        .getChildFile ("07-random-edits.json")
                                                        .loadFileAsString()
                                                        .replace ("${samples}/", prefix));
            if (! r.expect (example["batches"].isArray(), "07-random-edits.json is there"))
                return;

            for (const auto& batch : *example["batches"].getArray())
                f.batch (batch);

            const auto render = [&] (const juce::String& name)
            { return renderOffline (f, temp.folder.getChildFile (name + ".wav")); };
            const auto incremental = render ("incremental");

            f.batch (example["rebuild"]);
            f.projection->finishFades();
            const auto rebuilt = render ("rebuilt");

            float most = 0.0f, loudest = 0.0f;
            for (int i = 0; i < std::min (incremental.getNumSamples(), rebuilt.getNumSamples()); ++i)
            {
                most = std::max (most, std::abs (incremental.getSample (0, i) - rebuilt.getSample (0, i)));
                loudest = std::max (loudest, std::abs (incremental.getSample (0, i)));
            }
            r.expect (incremental.getNumSamples() > 0 && incremental.getNumSamples() == rebuilt.getNumSamples(),
                      "both render the same length");
            say ("  rendered offline, " + juce::String (incremental.getNumSamples() / sampleRate, 1)
                 + " s each, loudest sample " + juce::String (loudest, 3) + ", largest difference "
                 + juce::String (most, 7));
            r.expect (loudest > 0.01f, "the session makes sound");
            r.expect (most < 1e-4f,
                      "the two engines play the same samples: largest difference " + juce::String (most, 7));
        }

        //==============================================================================
        void testEditsWhilePlaying (Results& r)
        {
            say ("Edits while playing are heard where they now are, and only there");

            const TempFolder temp;
            const ScopedSilentLog silent;
            Fixture f (temp.folder);
            const auto tone = fileJson (writeTone (temp.folder.getChildFile ("tone.wav"), 440.0));
            const auto hash = juce::String::repeatedString ("a", 64);

            f.batch (commands (R"([{"type":"trackAdd","args":{"id":"t1","after":""}},
                {"type":"clipAdd","args":{"id":"moved","trackId":"t1","start":2,"length":0.5,"offset":0,"gainDb":0,"fadeIn":0,"fadeOut":0,"fadeInCurve":0,"fadeOutCurve":0,"sampleHash":")"
                               + hash + R"(","file":)" + tone + R"(}},
                {"type":"clipAdd","args":{"id":"removed","trackId":"t1","start":3,"length":0.5,"offset":0,"gainDb":0,"fadeIn":0,"fadeOut":0,"fadeInCurve":0,"fadeOutCurve":0,"sampleHash":")"
                               + hash + R"(","file":)" + tone + R"(}}])"));

            if (! r.expect (f.start (1.0), "plays"))
                return;
            f.play (5);

            // Half a second or more before the playhead gets there: a move to another track and
            // a later time, a removal, and a new clip on a new track.
            const auto answer = f.batch (commands (R"([{"type":"trackAdd","args":{"id":"t2","after":"t1"}},
                {"type":"clipSet","args":{"id":"moved","trackId":"t2","start":4,"length":0.5,"offset":0,"gainDb":0,"fadeIn":0,"fadeOut":0,"fadeInCurve":0,"fadeOutCurve":0}},
                {"type":"clipRemove","args":{"id":"removed"}},
                {"type":"clipAdd","args":{"id":"added","trackId":"t2","start":2.5,"length":0.5,"offset":0,"gainDb":0,"fadeIn":0,"fadeOut":0,"fadeInCurve":0,"fadeOutCurve":0,"sampleHash":")"
                                                   + hash + R"(","file":)" + tone + R"(}}])"));
            r.expect (static_cast<bool> (answer["ok"]), "the batch is carried out");

            const auto t0 = playhead (f);
            const auto heard = f.record (400);
            const auto at = [&] (double seconds) { return static_cast<int> ((seconds - t0) * sampleRate); };
            const auto level = [&] (double from, double to) { return rms (heard, at (from + 0.02), at (to - 0.02)); };

            const auto where = level (2.0, 2.5), added = level (2.5, 3.0), removed = level (3.0, 3.5),
                       moved = level (4.0, 4.5);
            say ("  RMS where the moved clip was " + juce::String (where, 5) + ", the added clip "
                 + juce::String (added, 4) + ", where the removed clip was " + juce::String (removed, 5)
                 + ", where the moved clip is now " + juce::String (moved, 4));
            r.expect (moved > 0.05f && added > 0.05f, "the moved and added clips are heard where they are now");
            r.expect (where < 1e-4f && removed < 1e-4f, "nothing is heard where the moved and removed clips were");
            r.expect (f.projection->stats().fades == 0, "edits ahead of the playhead need no fades");
            f.stop();
        }

        //==============================================================================
        /** One edit to a clip the playhead is inside, and what the output did across it. */
        struct Cut
        {
            float jump = 0.0f; ///< how far the output moved from before the edit to after it
            float step = 0.0f; ///< the largest change between two samples after the edit
            float natural = 0.0f; ///< the largest before it: the signal's own
            float after = 0.0f; ///< the level at the end
            juce::int64 fades = 0;
            bool readsBack = false; ///< once the fades were done, the readback had the values sent
            bool done = false; ///< no fades left at the end
            bool stopped = false; ///< the transport stopped by itself on the way (#101)
        };

        Cut cutWhilePlaying (Fixture& f, const juce::File& ramp, const juce::String& edit,
                             const std::function<bool (const bridge::EngineReadback&)>& expected)
        {
            const auto hash = juce::String::repeatedString ("b", 64);
            f.stop();
            f.batch (commands (R"([{"type":"engineReset","args":{"reason":"next case"}}])"));
            f.projection->finishFades();
            f.batch (commands (R"([{"type":"trackAdd","args":{"id":"t1","after":""}},
                {"type":"clipAdd","args":{"id":"c","trackId":"t1","start":0,"length":4,"offset":0,"gainDb":0,"fadeIn":0,"fadeOut":0,"fadeInCurve":0,"fadeOutCurve":0,"sampleHash":")"
                               + hash + R"(","file":)" + fileJson (ramp) + R"(}}])"));

            Cut cut;
            if (! f.start (1.0))
                return cut;
            f.play (8);
            const auto fadesBefore = f.projection->stats().fades;

            auto* d = f.device();
            d->startRecording (80 * block);
            f.render (10);
            const int editAt = 10 * block;
            f.batch (commands (edit));
            f.play (70);
            const auto heard = d->getRecording();
            cut.stopped = f.stoppedSinceStart || ! f.host->getEdit().getTransport().isPlaying();

            const auto level = [&] (int at)
            { return heard.getSample (0, juce::jlimit (0, heard.getNumSamples() - 1, at)); };
            cut.natural = largestStep (heard, 1, editAt);
            cut.step = largestStep (heard, editAt, heard.getNumSamples());
            cut.jump = std::abs (level (editAt - 1) - level (heard.getNumSamples() - 1));
            cut.after = std::abs (level (heard.getNumSamples() - 1));
            cut.fades = f.projection->stats().fades - fadesBefore;
            f.play (30);
            cut.done = f.projection->fading() == 0;
            cut.readsBack = expected (f.bridge->engineReadback());
            // A stop in these last blocks counts too: while stopped, every entry counts as fading.
            cut.stopped = cut.stopped || f.stoppedSinceStart || ! f.host->getEdit().getTransport().isPlaying();
            f.stop();
            return cut;
        }

        /** Tracktion stops the transport by itself around its first MIDI device scan, a few seconds
            after the engine starts (#101, docs/realtime.md). A case it lands in says nothing about
            fades, so it is run again. */
        Cut cutWhilePlayingUnstopped (Fixture& f, const juce::File& ramp, const juce::String& edit,
                                      const std::function<bool (const bridge::EngineReadback&)>& expected)
        {
            auto cut = cutWhilePlaying (f, ramp, edit, expected);
            for (int tries = 1; cut.stopped && tries < 3; ++tries)
            {
                say ("  (the transport stopped by itself, #101; again)");
                cut = cutWhilePlaying (f, ramp, edit, expected);
            }
            return cut;
        }

        void testFadesOnEdits (Results& r)
        {
            say ("An edit to a clip while it sounds fades it out and in, never cuts it (engine-projection finding 8)");

            const TempFolder temp;
            const ScopedSilentLog silent;
            Fixture f (temp.folder);

            // A slow ramp, so its own steps are tiny and any cut shows as a step of its own.
            constexpr double seconds = 4.0;
            const auto ramp = writeWav (temp.folder.getChildFile ("ramp.wav"), seconds, [] (int i)
                                        { return 0.2f + 0.6f * static_cast<float> (i) / (4.0f * 44100.0f); });

            const auto clip = [] (const bridge::EngineReadback& rb) -> const bridge::EngineClipState*
            {
                for (const auto& t : rb.tracks)
                    for (const auto& c : t.clips)
                        if (c.id == "c")
                            return &c;
                return nullptr;
            };
            const auto noClip = [&] (const bridge::EngineReadback& rb) { return clip (rb) == nullptr; };

            struct Case
            {
                juce::String name, edit;
                std::function<bool (const bridge::EngineReadback&)> expected;
                bool silentAfter = false;
            };

            const std::vector<Case> cases {
                { "trimmed from the left by 1.5 s, so other audio is under the playhead",
                  R"([{"type":"clipSet","args":{"id":"c","trackId":"t1","start":0,"length":2.5,"offset":1.5,"gainDb":0,"fadeIn":0,"fadeOut":0,"fadeInCurve":0,"fadeOutCurve":0}}])",
                  [&] (const bridge::EngineReadback& rb)
                  {
                      const auto* c = clip (rb);
                      return c != nullptr && sameTime (c->start, 0.0) && sameTime (c->length, 2.5)
                             && sameTime (c->offset, 1.5) && sameTime (c->fadeIn, 0.0);
                  } },
                { "moved a second earlier",
                  R"([{"type":"clipSet","args":{"id":"c","trackId":"t1","start":0,"length":3,"offset":1,"gainDb":0,"fadeIn":0,"fadeOut":0,"fadeInCurve":0,"fadeOutCurve":0}}])",
                  [&] (const bridge::EngineReadback& rb)
                  {
                      const auto* c = clip (rb);
                      return c != nullptr && sameTime (c->length, 3.0) && sameTime (c->offset, 1.0);
                  } },
                { "turned down 12 dB",
                  R"([{"type":"clipSet","args":{"id":"c","trackId":"t1","start":0,"length":4,"offset":0,"gainDb":-12,"fadeIn":0,"fadeOut":0,"fadeInCurve":0,"fadeOutCurve":0}}])",
                  [&] (const bridge::EngineReadback& rb)
                  {
                      const auto* c = clip (rb);
                      return c != nullptr && sameTime (c->start, 0.0) && std::abs (c->gainDb + 12.0) < 1e-4;
                  } },
                { "trimmed from the right to before the playhead",
                  R"([{"type":"clipSet","args":{"id":"c","trackId":"t1","start":0,"length":0.5,"offset":0,"gainDb":0,"fadeIn":0,"fadeOut":0,"fadeInCurve":0,"fadeOutCurve":0}}])",
                  [&] (const bridge::EngineReadback& rb)
                  {
                      const auto* c = clip (rb);
                      return c != nullptr && sameTime (c->length, 0.5);
                  },
                  true },
                { "removed", R"([{"type":"clipRemove","args":{"id":"c"}}])", noClip, true },
                { "removed with its track", R"([{"type":"trackRemove","args":{"id":"t1"}}])", noClip, true },
                { "moved to a new track",
                  R"([{"type":"trackAdd","args":{"id":"t2","after":""}},{"type":"clipSet","args":{"id":"c","trackId":"t2","start":0.25,"length":4,"offset":0,"gainDb":0,"fadeIn":0,"fadeOut":0,"fadeInCurve":0,"fadeOutCurve":0}}])",
                  [&] (const bridge::EngineReadback& rb)
                  {
                      const auto* c = clip (rb);
                      return c != nullptr && c->trackId == "t2" && sameTime (c->start, 0.25);
                  } },
            };

            for (const auto& c : cases)
            {
                const auto cut = cutWhilePlayingUnstopped (f, ramp, c.edit, c.expected);
                say ("  " + c.name + ": the output moved by " + juce::String (cut.jump, 4)
                     + "; largest step after the edit " + juce::String (cut.step, 5) + " (the ramp's own "
                     + juce::String (cut.natural, 5) + "); " + juce::String (cut.fades) + " fades");
                r.expect (cut.jump > 0.02f, c.name + ": the edit changed what plays by enough to hear a cut");
                r.expect (cut.step < cut.jump / 10.0f,
                          c.name + ": no cut, the largest step is under a tenth of the change: "
                              + juce::String (cut.step, 5));
                r.expect (cut.fades > 0, c.name + ": it was faded");
                if (c.silentAfter)
                    r.expect (cut.after < 1e-4f, c.name + ": silent once faded out");
                r.expect (cut.done, c.name + ": the fades end once the playhead is past them");
                r.expect (cut.readsBack, c.name + ": the readback has the values sent, during the fade and after");
            }

            // A clip added under the playhead fades in.
            {
                const auto hash = juce::String::repeatedString ("b", 64);
                const auto cut = cutWhilePlayingUnstopped (
                    f, ramp,
                    R"([{"type":"clipAdd","args":{"id":"d","trackId":"t1","start":0,"length":4,"offset":0,"gainDb":0,"fadeIn":0,"fadeOut":0,"fadeInCurve":0,"fadeOutCurve":0,"sampleHash":")"
                        + hash + R"(","file":)" + fileJson (ramp) + R"(}}])",
                    [] (const bridge::EngineReadback& rb)
                    { return ! rb.tracks.empty() && rb.tracks[0].clips.size() == 2; });
                say ("  added under the playhead: the output moved by " + juce::String (cut.jump, 4) + "; largest step "
                     + juce::String (cut.step, 5));
                r.expect (cut.jump > 0.02f && cut.step < cut.jump / 10.0f, "a clip added under the playhead fades in");
                r.expect (cut.readsBack && cut.done, "and reads back whole once it has");
            }

            // Rebuilt from nothing while it plays: the same sound, no step at all.
            {
                const auto hash = juce::String::repeatedString ("b", 64);
                const auto cut = cutWhilePlayingUnstopped (
                    f, ramp,
                    R"([{"type":"engineReset","args":{"reason":"test"}},{"type":"trackAdd","args":{"id":"t1","after":""}},
                        {"type":"clipAdd","args":{"id":"c","trackId":"t1","start":0,"length":4,"offset":0,"gainDb":0,"fadeIn":0,"fadeOut":0,"fadeInCurve":0,"fadeOutCurve":0,"sampleHash":")"
                        + hash + R"(","file":)" + fileJson (ramp) + R"(}}])",
                    [&] (const bridge::EngineReadback& rb)
                    { return clip (rb) != nullptr && sameTime (clip (rb)->start, 0.0); });
                say ("  rebuilt from nothing while playing: largest step " + juce::String (cut.step, 5)
                     + " (the ramp's own " + juce::String (cut.natural, 5) + ")");
                r.expect (cut.step < 0.01f, "rebuilding the engine while it plays makes no step");
            }

            // An edit to a clip the playhead is not near is made at once, with no fade.
            {
                const auto hash = juce::String::repeatedString ("b", 64);
                f.stop();
                f.batch (commands (R"([{"type":"engineReset","args":{"reason":"next case"}}])"));
                f.projection->finishFades();
                f.batch (commands (R"([{"type":"trackAdd","args":{"id":"t1","after":""}},
                    {"type":"clipAdd","args":{"id":"far","trackId":"t1","start":3,"length":0.5,"offset":0,"gainDb":0,"fadeIn":0,"fadeOut":0,"fadeInCurve":0,"fadeOutCurve":0,"sampleHash":")"
                                   + hash + R"(","file":)" + fileJson (ramp) + R"(}}])"));
                f.start (0.5);
                const auto before = f.projection->stats().fades;
                f.batch (commands (
                    R"([{"type":"clipSet","args":{"id":"far","trackId":"t1","start":3.5,"length":0.5,"offset":0,"gainDb":0,"fadeIn":0,"fadeOut":0,"fadeInCurve":0,"fadeOutCurve":0}}])"));
                r.expect (f.projection->stats().fades == before && f.projection->fading() == 0,
                          "an edit far from the playhead is not faded");
                f.stop();
            }
        }

        /**
            A clip that has not started yet but starts inside the look-ahead, edited: the edit
            cannot know whether the old graph will start it before the new one plays, so the old
            clip stays in the new graph until the look-ahead, and must keep its own fade in.
            --edit-check found clicks here: the old clip was cut so short that its fade in was
            shrunk to nothing, and it came in at full level.
        */
        void testEditsJustAhead (Results& r)
        {
            say ("An edit to a clip about to start, inside the look-ahead, keeps its fade in");

            const TempFolder temp;
            const ScopedSilentLog silent;
            Fixture f (temp.folder);
            const auto ramp = writeWav (temp.folder.getChildFile ("ramp.wav"), 4.0, [] (int i)
                                        { return 0.2f + 0.6f * static_cast<float> (i) / (4.0f * 44100.0f); });
            const auto hash = juce::String::repeatedString ("b", 64);

            const std::vector<std::pair<juce::String, juce::String>> edits {
                { "moved later", R"("start":%START+0.3,"length":1,"offset":0,"gainDb":0)" },
                { "turned down", R"("start":%START,"length":1,"offset":0,"gainDb":-12)" },
                { "trimmed at its start", R"("start":%START+0.005,"length":0.995,"offset":0.005,"gainDb":0)" },
                { "removed", "" },
            };

            // Every 5 ms through the look-ahead (30 to 80 ms here) and past it.
            for (int aheadMs = 2; aheadMs <= 122; aheadMs += 5)
            {
                const auto ahead = aheadMs / 1000.0;
                for (const auto& [name, values] : edits)
                {
                    f.stop();
                    f.batch (commands (R"([{"type":"engineReset","args":{"reason":"next case"}}])"));
                    f.projection->finishFades();
                    f.batch (commands (R"([{"type":"trackAdd","args":{"id":"t1","after":""}}])"));
                    if (! f.start (1.0))
                        continue;
                    f.play (4);

                    // The clip goes in at once (nothing sounds where it starts yet), then is edited.
                    const auto now = playhead (f);
                    const auto start = juce::String (now + ahead, 6);
                    f.batch (commands (
                        R"([{"type":"clipAdd","args":{"id":"soon","trackId":"t1","start":)" + start
                        + R"(,"length":1,"offset":0,"gainDb":0,"fadeIn":0.01,"fadeOut":0.01,"fadeInCurve":0,"fadeOutCurve":0,"sampleHash":")"
                        + hash + R"(","file":)" + fileJson (ramp) + R"(}}])"));
                    f.play (1);

                    auto* d = f.device();
                    d->startRecording (60 * block);
                    const auto at = playhead (f);
                    const auto edit =
                        values.isEmpty() ? juce::String (R"([{"type":"clipRemove","args":{"id":"soon"}}])")
                                         : R"([{"type":"clipSet","args":{"id":"soon","trackId":"t1",)"
                                               + values.replace ("%START+0.3", juce::String (now + ahead + 0.3, 6))
                                                     .replace ("%START+0.005", juce::String (now + ahead + 0.005, 6))
                                                     .replace ("%START", start)
                                               + R"(,"fadeIn":0.01,"fadeOut":0.01,"fadeInCurve":0,"fadeOutCurve":0}}])";
                    f.batch (commands (edit));
                    f.play (60);
                    const auto step = largestStep (d->getRecording(), 1, d->getRecording().getNumSamples());
                    const auto around = step < 0.01f ? juce::String() : aroundLargestStep (d->getRecording(), f);
                    f.play (30);
                    const auto stopped = f.stoppedSinceStart || ! f.host->getEdit().getTransport().isPlaying();
                    f.stop();
                    if (stopped)
                    {
                        say ("  (the transport stopped by itself during a case, #101: skipped)");
                        continue;
                    }

                    // A 10 ms fade in on the ramp steps by under 0.002; a cut at its start by 0.2.
                    r.expect (step < 0.01f, name + ", starting " + juce::String (ahead * 1000.0, 0)
                                                + " ms ahead (the playhead had moved "
                                                + juce::String ((at - now) * 1000.0, 0) + " ms): largest step "
                                                + juce::String (step, 4) + " " + whereLargestStep (d->getRecording())
                                                + ", " + juce::String (f.projection->stats().lateFades)
                                                + " late fades, " + juce::String (f.projection->stats().fades)
                                                + " fades in all; " + around);
                }
            }
        }

        /**
            A clip the playhead is in that ends just past the look-ahead, edited or added: too
            little of it is left after the look-ahead to fade in there, so it must not start
            wherever the new graph happens to begin playing it.
        */
        void testEditsEndingSoon (Results& r)
        {
            say ("An edit to a clip that ends just past the look-ahead never starts it mid-waveform");

            const TempFolder temp;
            const ScopedSilentLog silent;
            Fixture f (temp.folder);
            const auto ramp = writeWav (temp.folder.getChildFile ("ramp.wav"), 4.0, [] (int i)
                                        { return 0.2f + 0.6f * static_cast<float> (i) / (4.0f * 44100.0f); });
            const auto hash = juce::String::repeatedString ("b", 64);

            // Every 4 ms from 30 to 150 ms past the playhead: through the look-ahead and the 20 ms after it.
            for (int endMs = 30; endMs <= 150; endMs += 4)
            {
                for (const auto* kind : { "turned down", "added" })
                {
                    const juce::String name (kind);
                    f.stop();
                    f.batch (commands (R"([{"type":"engineReset","args":{"reason":"next case"}}])"));
                    f.projection->finishFades();
                    f.batch (commands (R"([{"type":"trackAdd","args":{"id":"t1","after":""}}])"));
                    if (! f.start (1.0))
                        continue;
                    f.play (4);

                    const auto now = playhead (f);
                    const auto end = now + endMs / 1000.0;
                    const auto clip = [&] (const juce::String& type, double gainDb)
                    {
                        return R"([{"type":")" + type + R"(","args":{"id":"c","trackId":"t1","start":0.5,"length":)"
                               + juce::String (end - 0.5, 6) + R"(,"offset":0.5,"gainDb":)" + juce::String (gainDb)
                               + R"(,"fadeIn":0.01,"fadeOut":0.01,"fadeInCurve":0,"fadeOutCurve":0)"
                               + (type == "clipAdd" ? R"(,"sampleHash":")" + hash + R"(","file":)" + fileJson (ramp)
                                                    : juce::String())
                               + "}}]";
                    };
                    if (name == "turned down")
                    {
                        // There before playback, so it is already sounding when edited.
                        f.stop();
                        f.batch (commands (clip ("clipAdd", 0.0)));
                        // From 200 ms before, until the clip sounds: Tracktion plays silence until its
                        // first read of the file lands, then the waveform with no fade, and on a busy
                        // runner that can be a few blocks after start() returns. That is starting
                        // playback, not the edit this case judges, and it failed here about one run in
                        // four. Then on to where the case edits.
                        if (! f.start (now - 0.2))
                            continue;
                        bool sounding = false;
                        for (int wait = 0; wait < 50 && ! sounding; ++wait)
                        {
                            f.device()->startRecording (block);
                            f.play (1);
                            const auto& heard = f.device()->getRecording();
                            sounding =
                                heard.getNumSamples() == block && heard.findMinMax (0, 0, block).getStart() > 0.01f;
                        }
                        r.expect (sounding, name + ", ending " + juce::String (endMs)
                                                + " ms past the playhead: the clip sounds within 50 blocks of play");
                        if (! sounding)
                            continue;
                        for (int more = 0; more < 50 && playhead (f) < now - 0.005; ++more)
                            f.play (1);
                    }

                    auto* d = f.device();
                    const auto endsInMs = juce::roundToInt ((end - playhead (f)) * 1000.0);
                    d->startRecording (40 * block);
                    f.batch (commands (name == "added" ? clip ("clipAdd", 0.0) : clip ("clipSet", -12.0)));
                    f.play (40);
                    const auto step = largestStep (d->getRecording(), 1, d->getRecording().getNumSamples());
                    const auto around = step < 0.01f ? juce::String() : aroundLargestStep (d->getRecording(), f);
                    f.play (20);
                    const auto stopped = f.stoppedSinceStart || ! f.host->getEdit().getTransport().isPlaying();
                    f.stop();
                    if (stopped)
                    {
                        say ("  (the transport stopped by itself during a case, #101: skipped)");
                        continue;
                    }

                    r.expect (step < 0.01f, name + ", ending " + juce::String (endMs) + " ms past the playhead ("
                                                + juce::String (endsInMs) + " ms when edited): largest step "
                                                + juce::String (step, 4) + " " + whereLargestStep (d->getRecording())
                                                + ", " + juce::String (f.projection->stats().lateFades)
                                                + " late fades, " + juce::String (f.projection->stats().fades)
                                                + " fades in all; " + around);
                }
            }
        }

        /** The largest second difference in a recording from `from` on: a tone's own is tiny, a
            tick is not. */
        float largestCurve (const juce::AudioBuffer<float>& b, int from)
        {
            float most = 0.0f;
            for (int i = std::max (2, from); i < b.getNumSamples(); ++i)
                most = std::max (
                    most, std::abs (b.getSample (0, i) - 2.0f * b.getSample (0, i - 1) + b.getSample (0, i - 2)));
            return most;
        }

        /**
            A 44.1 kHz file on a 48 kHz device plays without a tick on every block. Tracktion's
            Lagrange resampler, its default, starts each block a fraction of a frame from where the
            last ended; the MacBook heard it as crackle all through #29's edit check, with no edit
            near. The projection gives a clip whose file is resampled the sinc one, and changes it
            when the device's rate changes.
        */
        void testResampledClips (Results& r)
        {
            say ("A clip whose file is at another rate than the device plays without a tick on every block");

            const TempFolder temp;
            const ScopedSilentLog silent;
            Fixture f (temp.folder);
            const auto tone = fileJson (writeTone (temp.folder.getChildFile ("tone.wav"), 220.0, 4.0, 0.25f));
            const auto hash = juce::String::repeatedString ("d", 64);
            const auto toRate = [&] (double rate)
            {
                const auto st = f.host->status();
                f.host->choose ({ st.type, st.device, rate, 512, 0 });
                return pumpUntil (
                    [&] { return f.host->isSettled() && std::abs (f.host->status().sampleRate - rate) < 0.5; }, 8000);
            };
            const auto addClip = [&]
            {
                f.batch (commands (R"([{"type":"engineReset","args":{"reason":"next case"}},
                    {"type":"trackAdd","args":{"id":"t1","after":""}},
                    {"type":"clipAdd","args":{"id":"c","trackId":"t1","start":0,"length":4,"offset":0,"gainDb":0,"fadeIn":0.01,"fadeOut":0.01,"fadeInCurve":0,"fadeOutCurve":0,"sampleHash":")"
                                   + hash + R"(","file":)" + tone + R"(}}])"));
                f.projection->finishFades();
            };
            const auto listen = [&] (const juce::String& name)
            {
                if (! f.start (0.5))
                    return;
                // Past the first reads of a new file: with proxies off, a read that misses the file
                // cache plays silence rather than wait (engine-projection finding 4), and this
                // sound card plays faster than real time.
                f.play (50);
                const auto heard = f.record (100);
                const auto stopped = f.stoppedSinceStart || ! f.host->getEdit().getTransport().isPlaying();
                f.stop();
                if (stopped)
                    return; // #101
                // The tone's own curve is about 1e-4 here; Lagrange's ticks were about 5e-3.
                const auto curve = largestCurve (heard, 2);
                r.expect (curve < 2e-3f, name + ": the largest curve is " + juce::String (curve, 5));
            };

            r.expect (toRate (48000.0), "the device runs at 48 kHz");
            addClip();
            listen ("added at 48 kHz");

            r.expect (toRate (44100.0), "the device runs at 44.1 kHz");
            addClip();
            r.expect (toRate (48000.0), "and again at 48 kHz, with the clip there");
            listen ("added at 44.1 kHz, then the device changed to 48 kHz");

            // Edited while it plays: each edit cuts the copy fading out at the look-ahead, which
            // changes its end while it sounds (docs/realtime.md "Fades on edits"). Tracktion gave
            // it a new reader then, blended in from the old one's last sample held still, a bend
            // at a block start on every edit, heard as crackle in --edit-check's storm. A sinc
            // reader that started from silence was rougher still. cmake/TracktionPatches.cmake
            // keeps the reader when only the end changes, and primes the sinc one when it is
            // new. Measured by the fourth difference, which all but cancels the tone: with both
            // patches 0.00028 at the device's rate and 0.00026 resampled; with only the priming
            // 0.0084 and 0.0067; with neither, resampled, 0.0171.
            const auto editSixTimes = [&]() -> float
            {
                if (! f.start (0.5))
                    return -1.0f;
                f.play (50);
                auto* d = f.device();
                d->startRecording (120 * block);
                for (int edit = 0; edit < 6; ++edit)
                {
                    f.render (1);
                    f.batch (commands (
                        R"([{"type":"clipSet","args":{"id":"c","trackId":"t1","start":0,"length":4,"offset":0,"gainDb":)"
                        + juce::String (edit % 2 == 0 ? -6 : 0)
                        + R"(,"fadeIn":0.01,"fadeOut":0.01,"fadeInCurve":0,"fadeOutCurve":0}}])"));
                    f.play (19);
                }
                const auto heard = d->getRecording();
                const auto stopped = f.stoppedSinceStart || ! f.host->getEdit().getTransport().isPlaying();
                f.stop();
                if (stopped)
                    return -1.0f; // #101
                float most = 0.0f;
                for (int i = 4; i < heard.getNumSamples(); ++i)
                    most = std::max (most, std::abs (heard.getSample (0, i) - 4.0f * heard.getSample (0, i - 1)
                                                     + 6.0f * heard.getSample (0, i - 2)
                                                     - 4.0f * heard.getSample (0, i - 3) + heard.getSample (0, i - 4)));
                return most;
            };
            r.expect (toRate (48000.0), "at 48 kHz again");
            addClip();
            const auto resampled = editSixTimes();
            r.expect (toRate (44100.0), "back at 44.1 kHz");
            addClip();
            const auto native = editSixTimes();
            if (native >= 0.0f)
                r.expect (native < 2e-3f, "edits to a clip at the device's rate do not bend a block (Tracktion keeps "
                                          "its reader): "
                                              + juce::String (native, 5));
            if (resampled >= 0.0f)
                r.expect (resampled < 2e-3f, "nor to a resampled clip: " + juce::String (resampled, 5));
            if (resampled >= 0.0f && native > 0.0f)
                r.expect (resampled < 1.3f * native,
                          "edits to a resampled clip are no rougher than at the device's rate: "
                              + juce::String (resampled, 5) + " against " + juce::String (native, 5));
        }

        /**
            A resampled clip read afresh starts at its level at once. The sinc reader
            (libsamplerate) empties its filter on a jump, so its first frames came in from silence;
            cmake/TracktionPatches.cmake, patch 1, reads the frames before the jump through it
            first. An edit that only changes a clip's end no longer makes the reader start afresh
            (patch 3 keeps it), which is all testResampledClips' edits do; one that adds a clip, moves
            its start or offset or changes its file still does, and so does a seek, which is what
            this measures: a clip of a steady level is sought to another place in it while it plays. The
            level is the same everywhere, so whatever strays is the reader starting. At the
            device's rate as well, where nothing is resampled.
        */
        void testResampledSeeks (Results& r)
        {
            say ("A resampled clip of a steady level stays steady through a seek");

            const TempFolder temp;
            const ScopedSilentLog silent;
            Fixture f (temp.folder);
            const auto steady =
                fileJson (writeWav (temp.folder.getChildFile ("steady.wav"), 4.0, [] (int) { return 0.25f; }));
            const auto hash = juce::String::repeatedString ("e", 64);
            constexpr int buffer = 512; // the device's block here, not `block`
            constexpr double from = 0.5;
            constexpr double to = 2.0;
            const auto toRate = [&] (double rate)
            {
                const auto st = f.host->status();
                f.host->choose ({ st.type, st.device, rate, buffer, 0 });
                return pumpUntil (
                    [&] { return f.host->isSettled() && std::abs (f.host->status().sampleRate - rate) < 0.5; }, 8000);
            };

            struct Heard
            {
                float stray = -1.0f; // the furthest the level strays, as a part of the level
                double position = 0.0; // where the playhead is at the end, in seconds
            };

            /** A seek while the clip plays, or nothing if the transport stopped (#101). */
            const auto seekWhilePlaying = [&]() -> std::optional<Heard>
            {
                f.batch (commands (R"([{"type":"engineReset","args":{"reason":"next case"}},
                    {"type":"trackAdd","args":{"id":"t1","after":""}},
                    {"type":"clipAdd","args":{"id":"c","trackId":"t1","start":0,"length":3,"offset":0,"gainDb":0,"fadeIn":0,"fadeOut":0,"fadeInCurve":0,"fadeOutCurve":0,"sampleHash":")"
                                   + hash + R"(","file":)" + steady + R"(}}])"));
                f.projection->finishFades();
                // Once through where the seek lands first: a read that misses the file cache plays
                // silence rather than wait (engine-projection finding 4), which would be the level
                // straying by all of itself.
                if (f.start (to))
                    f.play (50);
                f.stop();
                if (! f.start (from))
                    return {};
                f.play (50); // and past the first reads here, as in testResampledClips
                auto* d = f.device();
                auto& transport = f.host->getEdit().getTransport();
                d->startRecording (40 * buffer);
                f.render (8);
                transport.setPosition (te::TimePosition::fromSeconds (to));
                f.play (32);
                const auto heard = d->getRecording();
                const auto position = playhead (f);
                const auto stopped = f.stoppedSinceStart || ! transport.isPlaying();
                f.stop();
                if (stopped)
                    return {};
                // Against the level it settles at: the projection leaves headroom below the file's.
                const auto settled = heard.getSample (0, heard.getNumSamples() - 1);
                float most = 0.0f;
                for (int i = 0; i < heard.getNumSamples(); ++i)
                    most = std::max (most, std::abs (heard.getSample (0, i) - settled));
                return Heard { settled > 0.0f ? most / settled : 1.0f, position };
            };

            for (const double rate : { 48000.0, 44100.0 })
            {
                const auto name =
                    rate == sampleRate ? juce::String ("at the device's rate") : juce::String ("resampled");
                r.expect (toRate (rate), "the device runs at " + juce::String (rate) + " Hz");
                // Unprimed, the sinc reader strays by 0.3 % of the level; primed, by 0.0003 %.
                if (const auto heard = seekWhilePlaying())
                {
                    // Without the jump it would be near 1.5 s by now, and nothing would have been
                    // measured: a steady level stays steady where nothing seeks.
                    r.expect (heard->position > to && heard->position < to + 0.6,
                              name + ", the seek was made while it played: the playhead is at "
                                  + juce::String (heard->position, 3) + " s");
                    r.expect (heard->stray < 5.0e-4f,
                              name + ", the level strays by " + juce::String (heard->stray * 100.0f, 5) + " % of it");
                }
            }
        }

        /** A resampled clip starts with its first frame wherever in a block it begins (#187).
            Tracktion reads a clip that starts partway through a block from before its file's
            start; the first version of the resampler patch moved that read to the file's start,
            so a clip lost up to a block of its start, its transient. Heard on the MacBook as a
            kick drum on every beat that sounded clicky on some beats and dull on others. */
        void testResampledClipStarts (Results& r)
        {
            say ("A resampled clip keeps its first frames wherever in a block it starts");

            const TempFolder temp;
            const ScopedSilentLog silent;
            Fixture f (temp.folder);
            constexpr double deviceRate = 48000.0;
            const auto st = f.host->status();
            f.host->choose ({ st.type, st.device, deviceRate, 512, 0 });
            if (! pumpUntil (
                    [&] { return f.host->isSettled() && std::abs (f.host->status().sampleRate - deviceRate) < 0.5; },
                    8000))
            {
                r.expect (false, "the device runs at 48 kHz");
                return;
            }

            // A kick: a two-frame click, then a low decaying sine. Written at 44.1 kHz.
            const auto kick = fileJson (writeWav (temp.folder.getChildFile ("kick.wav"), 0.3,
                                                  [] (int i)
                                                  {
                                                      if (i == 0)
                                                          return 0.0f;
                                                      if (i < 3)
                                                          return 0.9f;
                                                      const auto t = i / sampleRate;
                                                      return static_cast<float> (
                                                          0.5 * std::sin (juce::MathConstants<double>::twoPi * 60.0 * t)
                                                          * std::exp (-t / 0.08));
                                                  }));
            const auto hash = juce::String::repeatedString ("e", 64);

            // A beat at 128 BPM is 22,500 frames at 48 kHz: each clip starts 28 frames earlier
            // in a 512-frame block than the one before, so the 16 cover the block.
            constexpr int beats = 16;
            constexpr double beat = 60.0 / 128.0;
            juce::String json = R"([{"type":"trackAdd","args":{"id":"t1","after":""}})";
            for (int k = 0; k < beats; ++k)
                json +=
                    R"(,{"type":"clipAdd","args":{"id":"k)" + juce::String (k) + R"(","trackId":"t1","start":)"
                    + juce::String (1.0 + k * beat, 9)
                    + R"(,"length":0.3,"offset":0,"gainDb":0,"fadeIn":0,"fadeOut":0,"fadeInCurve":0,"fadeOutCurve":0,"sampleHash":")"
                    + hash + R"(","file":)" + kick + "}}";
            f.batch (commands (json + "]"));
            f.projection->finishFades();

            if (! f.start (0.0))
                return;
            const auto heard = f.record (static_cast<int> ((1.0 + beats * beat) * deviceRate / block) + 20);
            const auto stopped = f.stoppedSinceStart || ! f.host->getEdit().getTransport().isPlaying();
            f.stop();
            if (stopped)
                return; // #101

            // Each beat's loudest frame in the 3 ms from 1 ms before it, counted from the first.
            int first = -1;
            for (int i = 0; i < heard.getNumSamples() && first < 0; ++i)
                if (std::abs (heard.getSample (0, i)) > 0.05f)
                    first = i;
            if (! r.expect (first >= 0, "the kicks are heard"))
                return;
            float quietest = 1.0f, loudest = 0.0f;
            int quietestBeat = 0;
            for (int k = 0; k < beats; ++k)
            {
                const auto at = first + static_cast<int> (std::round (k * beat * deviceRate));
                const auto from = std::max (1, at - static_cast<int> (0.001 * deviceRate));
                const auto to = std::min (heard.getNumSamples(), at + static_cast<int> (0.002 * deviceRate));
                float peak = 0.0f;
                for (int j = from; j < to; ++j)
                    peak = std::max (peak, std::abs (heard.getSample (0, j)));
                if (peak < quietest)
                {
                    quietest = peak;
                    quietestBeat = k;
                }
                loudest = std::max (loudest, peak);
            }
            // With the fix, 0.47 to 0.55 by where the click falls between frames; without it,
            // as little as 0.09.
            r.expect (quietest > 0.7f * loudest,
                      "every kick's click is there: the quietest, beat " + juce::String (quietestBeat + 1)
                          + ", peaks at " + juce::String (quietest, 2) + " against " + juce::String (loudest, 2));
        }

        /**
            A clip whose end changes while it plays stops exactly at its new end, or plays on past
            its old one. Tracktion keeps the clip's reader when only its end changes, and the
            clip's node, not the reader, clears what comes after the end
            (cmake/TracktionPatches.cmake, patch 3); before, the reader cleared it and a new one
            was made. The clip is a ramp whose sign flips every 64 frames: its level says roughly
            where in the file it stopped, whatever the gain, and the last flip before says exactly.
        */
        void testEndChangesWhilePlaying (Results& r)
        {
            say ("A clip whose end changes while it plays stops at its new end, to the sample");

            const TempFolder temp;
            const ScopedSilentLog silent;
            Fixture f (temp.folder);
            constexpr double fileRate = 44100.0;
            constexpr int flip = 64;
            const auto ramp = writeWav (temp.folder.getChildFile ("ramp.wav"), 4.0,
                                        [] (int i)
                                        {
                                            const auto level = 0.2f + 0.6f * static_cast<float> (i) / (4.0f * 44100.0f);
                                            return (i / flip) % 2 == 0 ? level : -level;
                                        });
            const auto hash = juce::String::repeatedString ("e", 64);
            // The output is the ramp times the projection's headroom gain, which its slope gives
            // well enough to say which run of 64 frames; the last sign flip says where in it.
            const auto frameAt = [&] (const juce::AudioBuffer<float>& b, int i)
            {
                constexpr int span = 4 * flip;
                const auto level = [&] (int n) { return static_cast<double> (std::abs (b.getSample (0, n))); };
                const auto gain = (level (i) - level (i - span)) / span * 4.0 * fileRate / 0.6;
                const auto rough = (level (i) / gain - 0.2) / 0.6 * 4.0 * fileRate;
                int sinceFlip = 0;
                while (sinceFlip < flip
                       && (b.getSample (0, i - sinceFlip) > 0.0f) == (b.getSample (0, i - sinceFlip - 1) > 0.0f))
                    ++sinceFlip;
                return std::round ((rough - sinceFlip) / flip) * flip + sinceFlip;
            };
            const auto sounds = [] (float x) { return std::fpclassify (x) != FP_ZERO; };
            const auto clip = [&] (const juce::String& type, double length)
            {
                return R"([{"type":")" + type + R"(","args":{"id":"c","trackId":"t1","start":0,"length":)"
                       + juce::String (length, 6)
                       + R"(,"offset":0,"gainDb":0,"fadeIn":0,"fadeOut":0,"fadeInCurve":0,"fadeOutCurve":0)"
                       + (type == "clipAdd" ? R"(,"sampleHash":")" + hash + R"(","file":)" + fileJson (ramp)
                                            : juce::String())
                       + "}}]";
            };
            if (std::abs (f.host->status().sampleRate - fileRate) > 0.5)
            {
                r.expect (false, "the simulated device runs at the file's rate");
                return;
            }

            for (const auto* kind : { "shortened", "lengthened" })
            {
                const juce::String name (kind);
                f.stop();
                f.batch (commands (R"([{"type":"engineReset","args":{"reason":"next case"}},
                    {"type":"trackAdd","args":{"id":"t1","after":""}}])"));
                // Lengthened: it first ends 0.3 s after where playback starts, before the edit.
                f.batch (commands (clip ("clipAdd", name == "shortened" ? 4.0 : 1.3)));
                f.projection->finishFades();
                if (! f.start (1.0))
                    continue;
                f.play (4);
                // An end mid-block, past the look-ahead.
                const auto end = std::floor ((playhead (f) + 0.4) * fileRate) / fileRate + 0.123 / fileRate;
                auto* d = f.device();
                d->startRecording (90 * block);
                f.batch (commands (clip ("clipSet", name == "shortened" ? end : 3.0)));
                f.play (90);
                const auto heard = d->getRecording();
                const auto stopped = f.stoppedSinceStart || ! f.host->getEdit().getTransport().isPlaying();
                f.stop();
                if (stopped)
                {
                    say ("  (the transport stopped by itself during a case, #101: skipped)");
                    continue;
                }

                int lastSounding = -1, silentAfter = 0;
                for (int i = 0; i < heard.getNumSamples(); ++i)
                    if (sounds (heard.getSample (0, i)))
                        lastSounding = i;
                for (int i = lastSounding + 1; i < heard.getNumSamples(); ++i)
                    silentAfter += sounds (heard.getSample (0, i)) ? 0 : 1;
                if (name == "shortened")
                {
                    r.expect (lastSounding > 0 && lastSounding < heard.getNumSamples() - block,
                              name + ": it stopped while recorded, at sample " + juce::String (lastSounding));
                    if (lastSounding > 8 * flip)
                    {
                        // The last frame it plays is the one before its end.
                        const auto stoppedAt = frameAt (heard, lastSounding) + 1.0;
                        r.expect (std::abs (stoppedAt - end * fileRate) < 1.5,
                                  name + ": it stopped at frame " + juce::String (stoppedAt, 1)
                                      + " of the file, its end is at " + juce::String (end * fileRate, 1));
                    }
                }
                else
                {
                    r.expect (lastSounding == heard.getNumSamples() - 1,
                              name + ": it plays on past its old end, the last silent run " + juce::String (silentAfter)
                                  + " samples");
                    int gaps = 0;
                    for (int i = 0; i < heard.getNumSamples(); ++i)
                        gaps += sounds (heard.getSample (0, i)) ? 0 : 1;
                    r.expect (gaps == 0, name + ": without a gap: " + juce::String (gaps) + " silent samples");
                }
            }
        }

        /**
            Edits to a clip whose own fades are longer than the look-ahead, made inside those
            fades (Chad's review of #29). Every other test uses fades of 0 or 10 ms. The clip is
            the ramp from 0 to 4 s with a 1 s fade in and a 1 s fade out; each case edits or
            removes it with the playhead inside one of them, and checks that the output never
            steps and never goes louder than the clip as it was, faded as it was.
        */
        void testEditsInLongFades (Results& r)
        {
            say ("An edit inside a clip's own long fade in or fade out keeps that fade");

            const TempFolder temp;
            const ScopedSilentLog silent;
            Fixture f (temp.folder);
            constexpr double seconds = 4.0;
            const auto ramp = writeWav (temp.folder.getChildFile ("ramp.wav"), seconds, [] (int i)
                                        { return 0.2f + 0.6f * static_cast<float> (i) / (4.0f * 44100.0f); });
            const auto hash = juce::String::repeatedString ("e", 64);
            const auto master = juce::Decibels::decibelsToGain (EngineProjection::headroomDb);

            // The clip as the model has it before the edit: ramp, gain 0 dB, faded in and out over fadeS.
            const auto level = [&] (double t, double fadeInS, double fadeOutS)
            {
                if (t < 0.0 || t >= seconds)
                    return 0.0;
                const auto env = std::min (
                    { 1.0, fadeInS > 0.0 ? t / fadeInS : 1.0, fadeOutS > 0.0 ? (seconds - t) / fadeOutS : 1.0 });
                return (0.2 + 0.6 * t / seconds) * env * master;
            };

            struct Case
            {
                juce::String name;
                double at, fadeIn, fadeOut;
                juce::String edit; ///< empty: the clip is added at `at` instead of being there already
                bool removed;
                /** More edits after the first, about a frame (20 ms) apart, as a slider dragged. */
                juce::StringArray more;
            };
            const auto set = [] (double gainDb, double fadeIn, double fadeOut)
            {
                return R"([{"type":"clipSet","args":{"id":"c","trackId":"t1","start":0,"length":4,"offset":0,"gainDb":)"
                       + juce::String (gainDb) + R"(,"fadeIn":)" + juce::String (fadeIn) + R"(,"fadeOut":)"
                       + juce::String (fadeOut) + R"(,"fadeInCurve":0,"fadeOutCurve":0}}])";
            };
            const juce::String remove = R"([{"type":"clipRemove","args":{"id":"c"}}])";
            const std::vector<Case> cases {
                { "turned down inside its fade in", 0.3, 1.0, 1.0, set (-6.0, 1.0, 1.0), false, {} },
                { "removed inside its fade in", 0.3, 1.0, 1.0, remove, true, {} },
                { "turned down inside its fade out", 3.4, 1.0, 1.0, set (-6.0, 1.0, 1.0), false, {} },
                { "removed inside its fade out", 3.4, 1.0, 1.0, remove, true, {} },
                { "added inside its own 2 s fade in", 0.5, 2.0, 0.0, {}, false, {} },
                { "turned down three times, a frame apart, inside its fade in",
                  0.3,
                  1.0,
                  1.0,
                  set (-3.0, 1.0, 1.0),
                  false,
                  { set (-6.0, 1.0, 1.0), set (-9.0, 1.0, 1.0) } },
                { "turned down three times, a frame apart, inside its fade out",
                  3.4,
                  1.0,
                  1.0,
                  set (-3.0, 1.0, 1.0),
                  false,
                  { set (-6.0, 1.0, 1.0), set (-9.0, 1.0, 1.0) } },
            };

            for (const auto& c : cases)
            {
                f.stop();
                f.batch (commands (R"([{"type":"engineReset","args":{"reason":"next case"}}])"));
                f.projection->finishFades();
                const auto add =
                    R"([{"type":"clipAdd","args":{"id":"c","trackId":"t1","start":0,"length":4,"offset":0,"gainDb":0,"fadeIn":)"
                    + juce::String (c.fadeIn) + R"(,"fadeOut":)" + juce::String (c.fadeOut)
                    + R"(,"fadeInCurve":0,"fadeOutCurve":0,"sampleHash":")" + hash + R"(","file":)" + fileJson (ramp)
                    + "}}]";
                f.batch (commands (R"([{"type":"trackAdd","args":{"id":"t1","after":""}}])"));
                if (c.edit.isNotEmpty())
                    f.batch (commands (add));
                if (! f.start (c.at))
                    continue;
                f.play (4); // past the first reads of the file

                auto* d = f.device();
                const auto t0 = playhead (f);
                d->startRecording (130 * block);
                f.render (1);
                f.batch (commands (c.edit.isNotEmpty() ? c.edit : add));
                for (const auto& next : c.more)
                {
                    f.play (2);
                    f.batch (commands (next));
                }
                f.play (129 - 2 * c.more.size());
                const auto heard = d->getRecording();
                const auto stopped = f.stoppedSinceStart || ! f.host->getEdit().getTransport().isPlaying();
                f.stop();
                if (stopped)
                {
                    say ("  (the transport stopped by itself during a case, #101: skipped)");
                    continue;
                }

                // Never louder than the clip as it was, a block of timing either way.
                double over = 0.0;
                for (int i = 0; i < heard.getNumSamples(); ++i)
                {
                    const auto t = t0 + i / sampleRate;
                    const auto allowed =
                        std::max (level (t - 0.01, c.fadeIn, c.fadeOut), level (t + 0.01, c.fadeIn, c.fadeOut));
                    over = std::max (over, std::abs (static_cast<double> (heard.getSample (0, i))) - allowed);
                }
                const auto step = largestStep (heard, 1, heard.getNumSamples());
                r.expect (over < 0.01,
                          c.name + ": never louder than the clip was, by at most " + juce::String (over, 4));
                r.expect (step < 0.01f, c.name + ": no step; the largest is " + juce::String (step, 4) + " "
                                            + whereLargestStep (heard));
                if (c.removed)
                {
                    f.play (100); // the fade it keeps is at most a second
                    r.expect (f.bridge->engineReadback().tracks.front().clips.empty(),
                              c.name + ": and it is gone from the readback");
                }
            }
        }

        //==============================================================================
        /** How far a clip's fades let it through at `seconds`, by EngineProjection::fadeGain: the
            app's own formula, as fadeLevel in packages/interface/src/engine/reference.ts is the page's. */
        double fadeLevelOf (const bridge::EngineClipState& c, double seconds)
        {
            const auto end = c.start + c.length;
            if (seconds < c.start || seconds >= end)
                return 0.0;
            auto level = 1.0;
            if (c.fadeIn > 0.0 && seconds < c.start + c.fadeIn)
                level *= EngineProjection::fadeGain (c.fadeInCurve, (seconds - c.start) / c.fadeIn);
            if (c.fadeOut > 0.0 && seconds > end - c.fadeOut)
                level *= EngineProjection::fadeGain (c.fadeOutCurve, (end - seconds) / c.fadeOut);
            return level;
        }

        const bridge::EngineClipState* findClipState (const bridge::EngineReadback& rb, const juce::String& id)
        {
            for (const auto& t : rb.tracks)
                for (const auto& c : t.clips)
                    if (c.id == id)
                        return &c;
            return nullptr;
        }

        /**
            The engine plays the curve that is drawn (#198, ADR-0027). The clips of
            09-fade-curves.json, each fade at each extreme, are made of a constant, so what
            Tracktion plays is the fade's level itself; rendered offline, it must be the level the
            example gives at each of its times, which the page's reference is held to as well.
            Without cmake/TracktionPatches.cmake's fade curve patch, Tracktion plays every fade
            as a straight line and this fails.
        */
        void testFadeCurvesAsDrawn (Results& r)
        {
            say ("Fades play the curve the page draws (#198)");

            const TempFolder temp;
            const ScopedSilentLog silent;
            Fixture f (temp.folder);
            const auto samples = temp.folder.getChildFile ("samples");
            samples.createDirectory();
            constexpr float constant = 0.5f;
            for (const auto* name : { "a.wav", "b.wav", "c.wav" })
                writeWav (samples.getChildFile (name), 2.0, [] (int) { return constant; });
            const auto prefix = (samples.getFullPathName() + juce::File::getSeparatorString()).replace ("\\", "\\\\");
            const auto example = juce::JSON::parse (juce::File (COLLABGOD_PROJECTION_EXAMPLES_DIR)
                                                        .getChildFile ("09-fade-curves.json")
                                                        .loadFileAsString()
                                                        .replace ("${samples}/", prefix));
            if (! r.expect (example["levels"].isArray(), "09-fade-curves.json is there, with levels"))
                return;

            r.expect (static_cast<bool> (f.batch (example["commands"])["ok"]), "09-fade-curves.json is carried out");
            f.projection->finishFades();
            const auto readback = f.bridge->engineReadback();

            const auto file = temp.folder.getChildFile ("curves.wav");
            te::Renderer::renderToFile (f.host->getEdit(), file, false);
            juce::AudioFormatManager formats;
            formats.registerBasicFormats();
            juce::AudioBuffer<float> heard;
            double rate = sampleRate;
            if (const std::unique_ptr<juce::AudioFormatReader> reader { formats.createReaderFor (file) })
            {
                rate = reader->sampleRate;
                heard.setSize (static_cast<int> (reader->numChannels), static_cast<int> (reader->lengthInSamples));
                reader->read (&heard, 0, heard.getNumSamples(), 0, true, true);
            }
            if (! r.expect (heard.getNumSamples() > 0, "the clips render"))
                return;

            // Full level: the constant through the clip's gain, its track and the master's headroom.
            const auto at = [&] (double seconds)
            {
                const auto i =
                    juce::jlimit (0, heard.getNumSamples() - 1, static_cast<int> (std::lround (seconds * rate)));
                return static_cast<double> (heard.getSample (0, i));
            };

            int checked = 0;
            double worst = 0.0, worstFormula = 0.0;
            for (const auto& level : *example["levels"].getArray())
            {
                const auto id = level["clip"].toString();
                const auto seconds = static_cast<double> (level["at"]);
                const auto expected = static_cast<double> (level["level"]);
                const auto* clip = findClipState (readback, id);
                if (! r.expect (clip != nullptr, "09-fade-curves.json: clip " + id + " is there"))
                    continue;

                // The app's formula gives the example's level: the same as the page's.
                const auto formula = fadeLevelOf (*clip, seconds);
                worstFormula = std::max (worstFormula, std::abs (formula - expected));
                r.expect (std::abs (formula - expected) < 1e-9,
                          "clip " + id + " at " + juce::String (seconds) + " s: EngineProjection::fadeGain gives "
                              + juce::String (formula, 9) + ", the example " + juce::String (expected, 9));

                // Tracktion plays it. A sample either way of the time, at the steepest of these
                // points, moves the level by under 0.0001.
                const auto full = at (clip->start + clip->length / 2.0);
                const auto played = full > 0.0 ? at (seconds) / full : 0.0;
                worst = std::max (worst, std::abs (played - expected));
                r.expect (full > 0.1 && std::abs (played - expected) < 0.002,
                          "clip " + id + " at " + juce::String (seconds) + " s plays at " + juce::String (played, 5)
                              + " of full level, as drawn " + juce::String (expected, 5) + " (full level "
                              + juce::String (full, 4) + ")");
                ++checked;
            }
            say ("  " + juce::String (checked) + " points on 6 curved fades: largest difference from the curve "
                 + juce::String (worst, 6) + " as played, " + juce::String (worstFormula, 12)
                 + " by the app's formula");
            r.expect (checked >= 18, "every extreme of each fade is checked at several points");
        }

        /**
            A fade's curve changed while the clip plays never clicks (#198): the edit's fades
            (#29) cross from the old curve to the new one as from any other old value to a new
            one. Dragged, as a person drags a fade handle up, the change comes a frame at a time.
            Once the fade is reached, it plays the new curve.
        */
        void testCurveChangesWhilePlaying (Results& r)
        {
            say ("A fade's curve changed while the clip plays: no click, and the new curve plays (#198)");

            const TempFolder temp;
            const ScopedSilentLog silent;
            Fixture f (temp.folder);
            constexpr double seconds = 4.0;
            const auto ramp = writeWav (temp.folder.getChildFile ("ramp.wav"), seconds, [] (int i)
                                        { return 0.2f + 0.6f * static_cast<float> (i) / (4.0f * 44100.0f); });
            const auto hash = juce::String::repeatedString ("f", 64);
            const auto master = juce::Decibels::decibelsToGain (EngineProjection::headroomDb);

            const auto set = [] (double fadeInCurve, double fadeOutCurve)
            {
                return R"([{"type":"clipSet","args":{"id":"c","trackId":"t1","start":0,"length":4,"offset":0,"gainDb":0,"fadeIn":1,"fadeOut":1,"fadeInCurve":)"
                       + juce::String (fadeInCurve) + R"(,"fadeOutCurve":)" + juce::String (fadeOutCurve) + "}}]";
            };

            struct Case
            {
                juce::String name;
                double at;
                /** Each a frame (20 ms) after the last. */
                juce::StringArray edits;
                double fadeInCurve, fadeOutCurve;
                /** Where the new curve must be heard, or 0 for nowhere in the recording. */
                double heardAt;
            };
            const std::vector<Case> cases {
                { "fade out bowed down before it", 2.5, { set (0.0, -1.0) }, 0.0, -1.0, 3.5 },
                { "fade out bowed up before it, dragged",
                  2.5,
                  { set (0.0, 0.25), set (0.0, 0.5), set (0.0, 0.75), set (0.0, 1.0) },
                  0.0,
                  1.0,
                  3.5 },
                // Bowed down, so the clip's own end, which the recording reaches, is not a step: bowed
                // up, a fade's last samples fall from about a quarter of its level to nothing.
                { "fade out bowed down inside it", 3.3, { set (0.0, -1.0) }, 0.0, -1.0, 0.0 },
                { "fade in bowed up inside it", 0.3, { set (1.0, 0.0) }, 1.0, 0.0, 0.0 },
                { "fade in bowed down inside it, dragged",
                  0.3,
                  { set (-0.25, 0.0), set (-0.5, 0.0), set (-0.75, 0.0), set (-1.0, 0.0) },
                  -1.0,
                  0.0,
                  0.0 },
            };

            for (const auto& c : cases)
            {
                f.stop();
                f.batch (commands (R"([{"type":"engineReset","args":{"reason":"next case"}}])"));
                f.projection->finishFades();
                f.batch (commands (R"([{"type":"trackAdd","args":{"id":"t1","after":""}}])"));
                f.batch (commands (
                    R"([{"type":"clipAdd","args":{"id":"c","trackId":"t1","start":0,"length":4,"offset":0,"gainDb":0,"fadeIn":1,"fadeOut":1,"fadeInCurve":0,"fadeOutCurve":0,"sampleHash":")"
                    + hash + R"(","file":)" + fileJson (ramp) + "}}]"));
                if (! f.start (c.at))
                    continue;
                f.play (4); // past the first reads of the file

                auto* d = f.device();
                const auto t0 = playhead (f);
                constexpr int blocks = 130;
                d->startRecording (blocks * block);
                f.render (1);
                for (int i = 0; i < c.edits.size(); ++i)
                {
                    if (i > 0)
                        f.play (2);
                    f.batch (commands (c.edits[i]));
                }
                f.play (blocks - 1 - 2 * (c.edits.size() - 1));
                const auto heard = d->getRecording();
                const auto stopped = f.stoppedSinceStart || ! f.host->getEdit().getTransport().isPlaying();
                f.stop();
                if (stopped)
                {
                    say ("  (the transport stopped by itself during a case, #101: skipped)");
                    continue;
                }

                const auto step = largestStep (heard, 1, heard.getNumSamples());
                say ("  " + c.name + ": largest step " + juce::String (step, 5));
                r.expect (step < 0.01f, c.name + ": no click; the largest step is " + juce::String (step, 4) + " "
                                            + whereLargestStep (heard));

                const auto readback = f.bridge->engineReadback();
                const auto* clip = findClipState (readback, "c");
                r.expect (clip != nullptr && std::abs (clip->fadeInCurve - c.fadeInCurve) < 1e-9
                              && std::abs (clip->fadeOutCurve - c.fadeOutCurve) < 1e-9,
                          c.name + ": the readback has the new curves");

                if (c.heardAt > 0.0 && clip != nullptr)
                {
                    const auto i = static_cast<int> (std::lround ((c.heardAt - t0) * sampleRate));
                    const auto ramped = 0.2 + 0.6 * c.heardAt / seconds;
                    const auto expected = ramped * fadeLevelOf (*clip, c.heardAt) * master;
                    const auto before = ramped * (seconds - c.heardAt) * master; // the straight line it was
                    const auto played = i >= 0 && i < heard.getNumSamples() ? heard.getSample (0, i) : -1.0f;
                    r.expect (std::abs (played - expected) < 0.002 && std::abs (expected - before) > 0.02,
                              c.name + ": at " + juce::String (c.heardAt) + " s it plays " + juce::String (played, 4)
                                  + ", the new curve's " + juce::String (expected, 4) + ", not the old one's "
                                  + juce::String (before, 4));
                }
            }
        }

        //==============================================================================
        /**
            An edit made while the playhead is inside one of a clip's own fades is heard straight
            away (#224): within the look-ahead and an edit's fade of being made, the clip plays at
            exactly the level its new values give, and stays there. Before, the clip as it was
            played on to the end of that fade, most of a second here, or to the clip's end for a
            fade out, so this failed on every case. The recording is a ramp, so a level is a level
            at one place in the file.
        */
        void testEditsInsideFadesHeardAtOnce (Results& r)
        {
            say ("An edit inside a playing fade is heard straight away (#224)");

            const TempFolder temp;
            const ScopedSilentLog silent;
            Fixture f (temp.folder);
            constexpr double seconds = 4.0;
            const auto ramp = writeWav (temp.folder.getChildFile ("ramp.wav"), seconds, [] (int i)
                                        { return 0.2f + 0.6f * static_cast<float> (i) / (4.0f * 44100.0f); });
            const auto hash = juce::String::repeatedString ("d", 64);
            const auto master = juce::Decibels::decibelsToGain (EngineProjection::headroomDb);

            const auto values = [] (double gainDb, double fadeIn, double fadeOut, double inCurve, double outCurve)
            {
                return R"("id":"c","trackId":"t1","start":0,"length":4,"offset":0,"gainDb":)" + juce::String (gainDb)
                       + R"(,"fadeIn":)" + juce::String (fadeIn) + R"(,"fadeOut":)" + juce::String (fadeOut)
                       + R"(,"fadeInCurve":)" + juce::String (inCurve) + R"(,"fadeOutCurve":)"
                       + juce::String (outCurve);
            };
            const auto set = [&] (double gainDb, double fadeIn, double fadeOut, double inCurve, double outCurve)
            { return R"([{"type":"clipSet","args":{)" + values (gainDb, fadeIn, fadeOut, inCurve, outCurve) + "}}]"; };

            struct Case
            {
                juce::String name;
                double at, fadeIn, fadeOut;
                /** Each a frame (20 ms) after the last; the last is the one measured from. */
                juce::StringArray edits;
            };
            const std::vector<Case> cases {
                { "fade out bowed down, inside it", 3.2, 0.0, 1.0, { set (0, 0, 1, 0, -1) } },
                { "fade in bowed up, inside it", 0.3, 1.0, 0.0, { set (0, 1, 0, 1, 0) } },
                { "a whole-clip fade out bowed up, inside it", 1.5, 0.0, 4.0, { set (0, 0, 4, 0, 0.5) } },
                { "both fades bent, inside the fade in and on into the fade out",
                  2.3,
                  2.5,
                  1.5,
                  { set (0, 2.5, 1.5, 0.5, -0.5) } },
                { "turned down 6 dB inside its fade out", 3.2, 0.0, 1.0, { set (-6, 0, 1, 0, 0) } },
                { "a fade out's curve dragged down, a frame at a time, inside it",
                  3.0,
                  0.0,
                  1.0,
                  { set (0, 0, 1, 0, -0.2), set (0, 0, 1, 0, -0.4), set (0, 0, 1, 0, -0.6), set (0, 0, 1, 0, -0.8),
                    set (0, 0, 1, 0, -1) } },
            };

            for (const auto& c : cases)
            {
                f.stop();
                f.batch (commands (R"([{"type":"engineReset","args":{"reason":"next case"}}])"));
                f.projection->finishFades();
                f.batch (commands (R"([{"type":"trackAdd","args":{"id":"t1","after":""}}])"));
                f.batch (commands (R"([{"type":"clipAdd","args":{)" + values (0, c.fadeIn, c.fadeOut, 0, 0)
                                   + R"(,"sampleHash":")" + hash + R"(","file":)" + fileJson (ramp) + "}}]"));
                if (! f.start (c.at))
                    continue;
                f.play (4); // past the first reads of the file

                auto* d = f.device();
                // Roughly where the recording starts: the playhead is where the block just played
                // began, so the first one recorded is the next. Lined up exactly below, on what plays.
                const auto roughly = playhead (f) + block / sampleRate;
                constexpr int blocks = 70;
                d->startRecording (blocks * block);
                f.render (1);
                for (int i = 0; i < c.edits.size(); ++i)
                {
                    if (i > 0)
                        f.play (2);
                    f.batch (commands (c.edits[i]));
                }
                // How far ahead the last edit handed over: the look-ahead, then an edit's fade.
                const auto lookahead = f.projection->lookahead();
                const auto editedAt = (1 + 2 * (c.edits.size() - 1)) * block;
                f.play (blocks - 1 - 2 * (c.edits.size() - 1));
                const auto heard = d->getRecording();
                const auto stopped = f.stoppedSinceStart || ! f.host->getEdit().getTransport().isPlaying();
                f.stop();
                if (stopped)
                {
                    say ("  (the transport stopped by itself during a case, #101: skipped)");
                    continue;
                }

                // Kept: the clip found points into it.
                const auto readback = f.bridge->engineReadback();
                const auto* clip = findClipState (readback, "c");
                if (clip == nullptr)
                {
                    r.expect (false, c.name + ": the clip is in the readback");
                    continue;
                }
                // What a clip with these values plays at the recording's sample i, if the recording
                // starts at t0.
                const auto levelOf = [&] (const bridge::EngineClipState& clipValues, double t0, int i)
                {
                    const auto t = t0 + i / sampleRate;
                    return (0.2 + 0.6 * t / seconds) * juce::Decibels::decibelsToGain (clipValues.gainDb)
                           * fadeLevelOf (clipValues, t) * master;
                };

                // Where the recording starts, lined up on the clip as it was before the first edit
                // can be heard: the playhead read on the message thread can be a block or so from
                // the block the device plays next (on macOS it was), and a fade's slope turns that
                // into a level that is off by more than the tolerance.
                auto before = *clip;
                before.gainDb = 0.0;
                before.fadeIn = c.fadeIn;
                before.fadeOut = c.fadeOut;
                before.fadeInCurve = 0.0;
                before.fadeOutCurve = 0.0;
                const auto unchanged = block + static_cast<int> (0.025 * sampleRate);
                auto t0 = roughly;
                auto fit = std::numeric_limits<double>::max();
                auto shift = 0;
                for (auto k = -3 * block; k <= 3 * block; ++k)
                {
                    const auto start = roughly + k / sampleRate;
                    auto worst = 0.0;
                    for (int i = 0; i < unchanged && worst < fit; ++i)
                        worst = std::max (worst, std::abs (heard.getSample (0, i) - levelOf (before, start, i)));
                    if (worst < fit)
                    {
                        fit = worst;
                        t0 = start;
                        shift = k;
                    }
                }
                if (shift != 0)
                    say ("  " + c.name + ": the recording starts " + juce::String (shift)
                         + " samples from the playhead's " + "block; the clip as it was fits within "
                         + juce::String (fit, 5));
                r.expect (fit < 0.002, c.name + ": before the edit is heard, it plays the clip as it was (within "
                                           + juce::String (fit, 4) + " at best, " + juce::String (shift)
                                           + " samples from the playhead's block)");

                // Where it plays its new values from, to the end of the recording or of the clip:
                // the first sample after which every one is the new level.
                const auto expected = [&] (int i) { return levelOf (*clip, t0, i); };
                const auto last =
                    std::min (heard.getNumSamples(), static_cast<int> ((seconds - 0.005 - t0) * sampleRate));
                int from = last;
                while (from > editedAt && std::abs (heard.getSample (0, from - 1) - expected (from - 1)) < 0.002)
                    --from;
                const auto after = (from - editedAt) / sampleRate;
                const auto step = largestStep (heard, 1, heard.getNumSamples());
                const auto allowed = lookahead + EngineProjection::fadeSeconds + 2.0 * block / sampleRate;
                say ("  " + c.name + ": the new level from " + juce::String (after * 1000.0, 1)
                     + " ms after the edit, with a look-ahead of " + juce::String (lookahead * 1000.0, 1)
                     + " ms; largest step " + juce::String (step, 5));
                // What it played a little after it should have changed, against old and new.
                const auto probe = std::min (last - 1, editedAt + static_cast<int> ((allowed + 0.02) * sampleRate));
                r.expect (from < last && after <= allowed,
                          c.name + ": heard at the new level within the look-ahead and an edit's fade ("
                              + juce::String (allowed * 1000.0, 1) + " ms), and from then on; it was "
                              + (from < last ? juce::String (after * 1000.0, 1) + " ms" : juce::String ("never"))
                              + ". At " + juce::String ((probe - editedAt) * 1000.0 / sampleRate, 1) + " ms it plays "
                              + juce::String (heard.getSample (0, probe), 4) + ", the new values' "
                              + juce::String (expected (probe), 4) + ", the old ones' "
                              + juce::String (levelOf (before, t0, probe), 4));
                r.expect (step < 0.01f, c.name + ": no click; the largest step is " + juce::String (step, 4) + " "
                                            + whereLargestStep (heard));
            }
        }

        //==============================================================================
        /**
            A clip whose fade out is the whole clip, looped, keeps sounding while its curve is
            wiggled up and down for seconds (#198, found by Chad on Windows). Every edit to it is
            inside its fade out, where an edit was heard from the clip's end until #224, and the
            loop takes the playhead back before it gets there.
        */
        void testCurveWiggledInLoop (Results& r)
        {
            say ("A whole-clip fade out, looped, with its curve wiggled for seconds keeps sounding (#198)");

            const TempFolder temp;
            const ScopedSilentLog silent;
            Fixture f (temp.folder);
            const auto flat = writeWav (temp.folder.getChildFile ("flat.wav"), 2.0, [] (int) { return 0.5f; });
            const auto hash = juce::String::repeatedString ("e", 64);
            const auto clip = [] (double curve)
            {
                return R"("id":"c","trackId":"t1","start":0,"length":2,"offset":0,"gainDb":0,"fadeIn":0,"fadeOut":2,"fadeInCurve":0,"fadeOutCurve":)"
                       + juce::String (curve);
            };
            f.batch (commands (R"([{"type":"trackAdd","args":{"id":"t1","after":""}}])"));
            f.batch (commands (R"([{"type":"clipAdd","args":{)" + clip (0.0) + R"(,"sampleHash":")" + hash
                               + R"(","file":)" + fileJson (flat) + "}}]"));
            auto& transport = f.host->getEdit().getTransport();
            transport.setLoopRange ({ te::TimePosition(), te::TimePosition::fromSeconds (2.0) });
            transport.looping = true;
            if (! f.start (0.0))
                return;

            auto* d = f.device();
            constexpr int seconds = 7;
            constexpr int blocks = seconds * 100;
            d->startRecording (blocks * block);
            // Three seconds of wiggling, a frame (20 ms) apart, then four of listening.
            for (int i = 0; i < 150; ++i)
            {
                f.batch (commands (R"([{"type":"clipSet","args":{)" + clip (0.1 * std::sin (i * 0.7)) + "}}]"));
                f.play (2);
            }
            f.play (blocks - 300);
            const auto heard = d->getRecording();
            const auto stopped = f.stoppedSinceStart || ! transport.isPlaying();
            transport.looping = false;
            f.stop();
            if (stopped)
            {
                say ("  (the transport stopped by itself, #101: skipped)");
                return;
            }

            // Silent for a whole pass while it is edited was the bug (2 s, every pass), and after it
            // the start of a pass after an edit near the loop's end, for up to about the look-ahead
            // (#224). What is left is the fade's own end, under 0.0001 for its last few
            // milliseconds, and room for a block Tracktion mutes (docs/realtime.md).
            int longest = 0, run = 0, longestEnd = 0;
            for (int i = 0; i < heard.getNumSamples(); ++i)
            {
                run = std::abs (heard.getSample (0, i)) < 1.0e-4f ? run + 1 : 0;
                if (run > longest)
                {
                    longest = run;
                    longestEnd = i;
                }
            }
            say ("  the longest silence is " + juce::String (longest / sampleRate, 3) + " s, ending "
                 + juce::String (longestEnd / sampleRate, 3) + " s into the recording");
            r.expect (longest < static_cast<int> (0.025 * sampleRate),
                      "it keeps sounding: the longest silence is " + juce::String (longest / sampleRate, 3)
                          + " s, ending " + juce::String (longestEnd / sampleRate, 3) + " s in");
        }

        //==============================================================================
        /**
            A stop lands between the start of a block and a clip's fade node (#228). Tracktion takes
            each block's place on the timeline from the playhead once, at its start, and the clip's
            reader fills the block at the clip's full level; its FadeInOutNode then asked the
            playhead, live, whether it was playing, and a stop made on the message thread in
            between had it pass the block through with no fade and no hand-over: the rest of the
            block at full level, a loud click inside a long fade out.

            The race is made certain here: the fade node's input stops the playhead from inside the
            graph, after the block's range was taken and before the fade node runs. Run through
            Tracktion's own player, as a clip's are.
        */
        void testStopInsideAFadeNode (Results& r)
        {
            say ("A stop inside a fade or a hand-over never lets the block through at full level (#228)");

            /** 1.0 wherever the block's range is on the timeline and silence where it is empty, as
                a clip's reader plays; stops the playhead during block `stopAt`. */
            struct StopsThePlayhead final : te::graph::Node,
                                            te::TracktionEngineNode
            {
                StopsThePlayhead (te::ProcessState& ps, int stopAtBlock)
                    : te::TracktionEngineNode (ps),
                      stopAt (stopAtBlock)
                {
                }
                te::graph::NodeProperties getNodeProperties() override
                {
                    te::graph::NodeProperties props;
                    props.hasAudio = true;
                    props.numberOfChannels = 2;
                    return props;
                }
                bool isReadyToProcess() override { return true; }
                void process (ProcessContext& pc) override
                {
                    const auto value = getEditTimeRange().isEmpty() ? 0.0f : 1.0f;
                    auto& audio = pc.buffers.audio;
                    for (choc::buffer::ChannelCount c = 0; c < audio.getNumChannels(); ++c)
                        for (choc::buffer::FrameCount i = 0; i < audio.getNumFrames(); ++i)
                            audio.getSample (c, i) = value;
                    if (blocks++ == stopAt)
                        getPlayHead().stop();
                }
                const int stopAt;
                int blocks = 0;
            };

            constexpr double rate = 44100.0;
            constexpr int frames = 441;
            const auto at = [] (double s) { return te::TimePosition::fromSeconds (s); };
            struct Case
            {
                juce::String name;
                te::TimeRange fadeOut;
                juce::Range<int64_t> leave;
                int stopAt;
                /** The level of the block before the stop, and the most the block it stops in may play. */
                float before, allowed;
            };
            const std::vector<Case> cases {
                // From 1.5 s, a straight fade out from 1 s to 3 s: 0.75 at the start, 0.65 at block 20.
                { "inside a long fade out", { at (1.0), at (3.0) }, {}, 20, 0.65f, 0.651f },
                // No fade of its own; it leaves over blocks 20 to 30, so block 25 goes from 0.5 to 0.4.
                { "half way through an edit's hand-over",
                  { at (10.0), at (10.0) },
                  { int64_t (20) * frames, int64_t (30) * frames },
                  25,
                  0.6f,
                  0.501f },
                // It left by block 10, and the projection has not removed it yet.
                { "after an edit's hand-over, before the clip is removed",
                  { at (10.0), at (10.0) },
                  { int64_t (5) * frames, int64_t (10) * frames },
                  15,
                  0.0f,
                  1.0e-6f },
            };

            for (const auto& c : cases)
            {
                te::graph::PlayHead playHead;
                te::graph::PlayHeadState playHeadState (playHead);
                te::ProcessState processState (playHeadState);
                auto fade = std::make_unique<te::FadeInOutNode> (
                    std::make_unique<StopsThePlayhead> (processState, c.stopAt), processState, te::TimeRange(),
                    c.fadeOut, te::AudioFadeCurve::linear, te::AudioFadeCurve::linear, true);
                fade->setHandover ({}, c.leave);
                te::TracktionNodePlayer player (processState);
                player.setNumThreads (0); // as the product plays (#27)
                player.setNode (std::move (fade), rate, frames);
                // 1.5 s on the timeline at reference sample 0.
                playHead.play ({ static_cast<int64_t> (1.5 * rate), std::numeric_limits<int64_t>::max() }, false);

                juce::AudioBuffer<float> buffer (2, frames);
                te::MidiMessageArray midi;
                float before = -1.0f, stopBlock = -1.0f, after = 0.0f;
                for (int b = 0; b < c.stopAt + 5; ++b)
                {
                    buffer.clear();
                    midi.clear();
                    auto view = choc::buffer::createChannelArrayView (buffer.getArrayOfWritePointers(), 2,
                                                                      static_cast<choc::buffer::FrameCount> (frames));
                    const te::graph::Node::ProcessContext pc { static_cast<choc::buffer::FrameCount> (frames),
                                                               juce::Range<int64_t> (int64_t (b) * frames,
                                                                                     int64_t (b + 1) * frames),
                                                               { view, midi } };
                    player.process (pc);
                    const auto peak = std::max (buffer.getMagnitude (0, 0, frames), buffer.getMagnitude (1, 0, frames));
                    if (b == c.stopAt - 1)
                        before = peak;
                    else if (b == c.stopAt)
                        stopBlock = peak;
                    else if (b > c.stopAt)
                        after = std::max (after, peak);
                }
                r.expect (playHead.isStopped(), c.name + ": the playhead stopped from inside the graph");
                r.expect (std::abs (before - c.before) < 0.02f,
                          c.name + ": the block before plays at the fade's level: " + juce::String (before, 3));
                r.expect (stopBlock <= c.allowed,
                          c.name + ": the block it stopped in is no louder than the fade lets through, "
                              + juce::String (c.allowed, 3) + ": " + juce::String (stopBlock, 3));
                r.expect (after <= c.allowed, c.name + ": nor anything after: " + juce::String (after, 3));
            }
        }

        /**
            Stopped inside a clip's fade out, or during an edit's hand-over, nothing plays louder than
            it was playing just before (#228). On every stop, a clip's reader ramps down from the
            last sample it read over 40 samples, so as not to click; that sample is from before the
            clip's fades, and the fade node passed the stopped block through as it was: a click at
            the clip's full level each time it stopped inside a fade.
        */
        void testStopInsideAFade (Results& r)
        {
            say ("Stopped inside a fade, nothing plays louder than it was playing (#228)");

            const TempFolder temp;
            const ScopedSilentLog silent;
            Fixture f (temp.folder);
            const auto flat = writeWav (temp.folder.getChildFile ("flat.wav"), 4.0, [] (int) { return 0.5f; });
            const auto hash = juce::String::repeatedString ("f", 64);
            const auto clip = [] (double gainDb)
            {
                return R"("id":"c","trackId":"t1","start":0,"length":4,"offset":0,"gainDb":)" + juce::String (gainDb)
                       + R"(,"fadeIn":0,"fadeOut":3,"fadeInCurve":0,"fadeOutCurve":0)";
            };

            struct Case
            {
                juce::String name;
                /** Blocks played after an edit and before the stop; none for no edit. */
                std::optional<int> editBlocksBefore;
            };
            const std::vector<Case> cases { { "inside a long fade out", std::nullopt },
                                            // The edit's new graph plays the first stopped block.
                                            { "inside a long fade out, in the frame of an edit", 0 },
                                            { "inside a long fade out, just after an edit", 1 },
                                            { "inside a long fade out, as an edit hands over", 4 },
                                            { "inside a long fade out, during an edit's crossing", 5 } };
            for (const auto& c : cases)
            {
                f.stop();
                f.batch (commands (R"([{"type":"engineReset","args":{"reason":"next case"}}])"));
                f.projection->finishFades();
                f.batch (commands (R"([{"type":"trackAdd","args":{"id":"t1","after":""}}])"));
                f.batch (commands (R"([{"type":"clipAdd","args":{)" + clip (0) + R"(,"sampleHash":")" + hash
                                   + R"(","file":)" + fileJson (flat) + "}}]"));
                if (! f.start (3.0))
                    continue;
                f.play (4);

                auto* d = f.device();
                constexpr int blocks = 20;
                d->startRecording (blocks * block);
                f.render (3);
                int played = 3;
                if (c.editBlocksBefore)
                {
                    f.batch (commands (R"([{"type":"clipSet","args":{)" + clip (-1) + "}}]"));
                    f.render (*c.editBlocksBefore);
                    played += *c.editBlocksBefore;
                }
                const auto stopped = f.stoppedSinceStart;
                f.stop();
                f.render (blocks - played);
                const auto heard = d->getRecording();
                if (stopped)
                {
                    say ("  (the transport stopped by itself during a case, #101: skipped)");
                    continue;
                }

                // As loud as the last two blocks before the stop, at most.
                const auto playing = std::max (heard.getMagnitude (0, (played - 2) * block, 2 * block),
                                               heard.getMagnitude (1, (played - 2) * block, 2 * block));
                const auto afterStop = std::max (heard.getMagnitude (0, played * block, (blocks - played) * block),
                                                 heard.getMagnitude (1, played * block, (blocks - played) * block));
                say ("  " + c.name + ": " + juce::String (playing, 4) + " before the stop, at most "
                     + juce::String (afterStop, 4) + " after");
                r.expect (playing > 0.05f, c.name + ": it was playing before the stop: " + juce::String (playing, 4));
                r.expect (afterStop <= playing * 1.01f + 0.001f,
                          c.name + ": after the stop it is never louder than before it: " + juce::String (afterStop, 4)
                              + " against " + juce::String (playing, 4));
            }
        }

        //==============================================================================
        /** Noise from a fixed seed: every sample unlike its neighbours, so a recording lines up
            with it in one place only, and a stretch of it skipped, repeated or played against a
            copy of itself a little out of line is a large difference, where a sine hides it
            (#227). */
        std::vector<float> noise (double seconds, float level)
        {
            juce::Random random (227);
            std::vector<float> samples (static_cast<std::size_t> (seconds * sampleRate));
            for (auto& s : samples)
                s = level * (2.0f * random.nextFloat() - 1.0f);
            return samples;
        }

        /** Where a recording starts in `source`, in samples, near `roughly`: the place the first
            `length` samples recorded fit it best, and how well, the largest difference. */
        std::pair<int, float> lineUp (const juce::AudioBuffer<float>& heard, const std::vector<float>& source,
                                      float gain, int roughly, int length)
        {
            int best = roughly;
            auto fit = std::numeric_limits<float>::max();
            for (auto k = roughly - 3 * block; k <= roughly + 3 * block; ++k)
            {
                if (k < 0 || k + length > static_cast<int> (source.size()))
                    continue;
                auto worst = 0.0f;
                for (int i = 0; i < length && worst < fit; ++i)
                    worst = std::max (
                        worst, std::abs (heard.getSample (0, i)
                                         - gain * source[static_cast<std::size_t> (k) + static_cast<std::size_t> (i)]));
                if (worst < fit)
                {
                    fit = worst;
                    best = k;
                }
            }
            return { best, fit };
        }

        /** A file the drag tests play: 8 seconds of noise, as a person might add it (#227). */
        struct Material
        {
            juce::String kind;
            juce::String fileName = "noise.wav";
            std::unordered_map<juce::String, juce::String> metadata;
            /** Whether Tracktion reads it as a loop with a key, which it would stretch and shift. */
            bool loop = false;
        };

        Material plainFile()
        {
            return { "a plain file" };
        }

        /** ACID tags as a loop from a sample pack has them: 17 beats, so 127.5 BPM for the
            8 seconds the tests write, which Tracktion would stretch to the edit's 120; and D as the
            root note, which it would shift to its default key, C. (ACID keeps whole beats only.) */
        Material taggedLoop()
        {
            return { "a loop with ACID tags",
                     "noise.wav",
                     { { juce::WavAudioFormat::acidRootSet, "1" },
                       { juce::WavAudioFormat::acidRootNote, "62" },
                       { juce::WavAudioFormat::acidBeats, "17" },
                       { juce::WavAudioFormat::acidNumerator, "4" },
                       { juce::WavAudioFormat::acidDenominator, "4" },
                       { juce::WavAudioFormat::acidOneShot, "0" } },
                     true };
        }

        /** A loop named as sample packs name them, with nothing in the file: Tracktion reads a
            tempo and a key from the name of a file with no tempo of its own (LoopInfo::deduceTempo),
            here 90 BPM, so 12 beats for the 8 seconds the tests write, and D, and stretches and
            shifts it as it does a tagged loop. Chad's loop in #227 was one of these, with no tags,
            and "124BPM" and "G#m" in its name. */
        Material namedLoop()
        {
            return { "a loop named with its tempo and key", "noise 90BPM Dm.wav", {}, true };
        }

        /** That Tracktion reads the file as a loop with a key, or as neither, as the material means:
            otherwise a test of a loop would pass with nothing for the projection to turn off. */
        void expectReadAsLoop (Results& r, const Fixture& f, const juce::File& file, const Material& m)
        {
            const auto info = te::AudioFile (f.host->getEdit().engine, file).getInfo();
            const auto loopable = info.loopInfo.isLoopable();
            const auto rootNote = info.loopInfo.getRootNote();
            r.expect (loopable == m.loop && (rootNote != -1) == m.loop,
                      m.kind + ": Tracktion reads the file as "
                          + (m.loop ? "a loop with a key" : "neither a loop nor a key") + " (loopable "
                          + juce::String (static_cast<int> (loopable)) + ", "
                          + juce::String (info.loopInfo.getNumBeats()) + " beats, root note " + juce::String (rootNote)
                          + ")");
        }

        /** That every clip the projection made plays its file as it is: Tracktion neither
            stretches it to the tempo nor shifts it to a key, whatever the file's ACID tags or name say (#227). */
        void expectPlainClip (Results& r, const Fixture& f, const juce::String& name)
        {
            for (auto* t : te::getAudioTracks (f.host->getEdit()))
                for (auto* c : t->getClips())
                    if (auto* w = dynamic_cast<te::WaveAudioClip*> (c))
                        r.expect (! w->getAutoTempo() && ! w->getAutoPitch()
                                      && w->getActualTimeStretchMode() == te::TimeStretcher::disabled,
                                  name + ": the clip plays the file as it is (auto tempo "
                                      + juce::String (static_cast<int> (w->getAutoTempo())) + ", auto pitch "
                                      + juce::String (static_cast<int> (w->getAutoPitch())) + ", stretch mode "
                                      + juce::String (static_cast<int> (w->getActualTimeStretchMode())) + ")");
        }

        /**
            A clip of real material, not a tone, dragged while it plays: its gain, a fade's
            length, or a fade's curve, an edit every frame for two seconds, with the playhead
            nowhere near the fade, in a loop and not (#227, Chad on Windows: a stutter for as
            long as the drag lasted). Each edit to a sounding clip crosses from a copy of it as
            it was to a copy as it is; if the two are not sample for sample the same stretch of
            the file, the noise here comes out different. Where the edit changes nothing heard,
            what plays must be the file exactly; where it changes the gain, every sample must be
            the file's at a gain between the drag's lowest and highest. A loop from a sample pack,
            with ACID tags or with its tempo and key in its name, is played as it is too: Tracktion
            stretched it to the tempo, and did not play the loop point right even without a drag.
        */
        void testDragsOnRealMaterial (Results& r, const Material& m)
        {
            say ("A clip of real material, " + m.kind
                 + ", dragged while it plays: nothing but the change is heard (#227)");

            const TempFolder temp;
            const ScopedSilentLog silent;
            Fixture f (temp.folder);
            constexpr double seconds = 8.0;
            const auto source = noise (seconds, 0.5f);
            juce::WavAudioFormat wav;
            const auto file = writeAudio (
                temp.folder.getChildFile (m.fileName), seconds,
                [&source] (int i) { return source[static_cast<std::size_t> (i)]; }, wav, 16, m.metadata);
            expectReadAsLoop (r, f, file, m);
            const auto hash = juce::String::repeatedString ("a", 64);
            const auto master = juce::Decibels::decibelsToGain (EngineProjection::headroomDb);

            const auto values = [] (double gainDb, double fadeIn, double inCurve)
            {
                return R"("id":"c","trackId":"t1","start":0,"length":8,"offset":0,"gainDb":)" + juce::String (gainDb)
                       + R"(,"fadeIn":)" + juce::String (fadeIn) + R"(,"fadeOut":1,"fadeInCurve":)"
                       + juce::String (inCurve) + R"(,"fadeOutCurve":0)";
            };

            struct Case
            {
                juce::String name;
                bool looping;
                /** The clip's values at the drag's edit i: gain in dB, fade in, fade in's curve. */
                std::function<juce::String (int)> edit;
                /** The lowest and highest gain the drag passes through. */
                double lowestDb = 0.0, highestDb = 0.0;
            };
            const auto wiggle = [] (int i) { return std::sin (i * 0.3); };
            const std::vector<Case> cases {
                { "the fade in's curve, the playhead past it", false,
                  [&] (int i) { return values (0, 1, 0.8 * wiggle (i)); } },
                { "the fade in's length, the playhead past it", false,
                  [&] (int i) { return values (0, 1.0 + 0.5 * wiggle (i), 0); } },
                { "the gain", false, [&] (int i) { return values (3.0 * wiggle (i), 1, 0); }, -3.0, 3.0 },
                { "the fade in's curve, the playhead past it, looping", true,
                  [&] (int i) { return values (0, 1, 0.8 * wiggle (i)); } },
                { "the gain, looping", true, [&] (int i) { return values (3.0 * wiggle (i), 1, 0); }, -3.0, 3.0 },
            };

            constexpr double from = 3.0, loopStart = 2.5, loopEnd = 4.0;
            constexpr int edits = 100, blocks = 260;
            auto& transport = f.host->getEdit().getTransport();
            for (const auto& c : cases)
            {
                f.stop();
                transport.looping = false;
                f.batch (commands (R"([{"type":"engineReset","args":{"reason":"next case"}}])"));
                f.projection->finishFades();
                f.batch (commands (R"([{"type":"trackAdd","args":{"id":"t1","after":""}}])"));
                f.batch (commands (R"([{"type":"clipAdd","args":{)" + values (0, 1, 0) + R"(,"sampleHash":")" + hash
                                   + R"(","file":)" + fileJson (file) + "}}]"));
                expectPlainClip (r, f, c.name);
                transport.setLoopRange (
                    { te::TimePosition::fromSeconds (loopStart), te::TimePosition::fromSeconds (loopEnd) });
                transport.looping = c.looping;
                if (! f.start (from))
                    continue;
                f.play (4); // past the first reads of the file

                auto* d = f.device();
                const auto roughly = static_cast<int> (std::llround ((playhead (f) + block / sampleRate) * sampleRate));
                d->startRecording (blocks * block);
                f.render (1);
                for (int i = 0; i < edits; ++i)
                {
                    f.batch (commands (R"([{"type":"clipSet","args":{)" + c.edit (i) + "}}]"));
                    f.play (2);
                }
                f.play (blocks - 1 - 2 * edits);
                const auto heard = d->getRecording();
                const auto stopped = f.stoppedSinceStart || ! transport.isPlaying();
                transport.looping = false;
                f.stop();
                if (stopped)
                {
                    say ("  (the transport stopped by itself during a case, #101: skipped)");
                    continue;
                }

                // Lined up on the file before the first edit can be heard: a block and the shortest look-ahead.
                // Plain variables, not a structured binding: sourceAt below captures `start`.
                const auto lined = lineUp (heard, source, master, roughly, block + 1000);
                const int start = lined.first;
                const float fit = lined.second;
                if (! r.expect (fit < 0.002f, c.name + ": before the drag it plays the file (within "
                                                  + juce::String (fit, 4) + " at best)"))
                    continue;

                // The file's sample heard at recording sample i, round the loop if it loops.
                const auto loopFrom = static_cast<int> (loopStart * sampleRate);
                const auto loopTo = static_cast<int> (loopEnd * sampleRate);
                const auto sourceAt = [&] (int i)
                {
                    auto at = start + i;
                    while (c.looping && at >= loopTo)
                        at -= loopTo - loopFrom;
                    return source[static_cast<std::size_t> (at)] * master;
                };
                const auto lowest = static_cast<float> (juce::Decibels::decibelsToGain (c.lowestDb));
                const auto highest = static_cast<float> (juce::Decibels::decibelsToGain (c.highestDb));
                int wrong = 0, firstWrong = -1;
                auto worst = 0.0f;
                for (int i = 0; i < heard.getNumSamples(); ++i)
                {
                    const auto x = sourceAt (i);
                    for (int ch = 0; ch < 2; ++ch)
                    {
                        const auto y = heard.getSample (ch, i);
                        // How far outside the gains the drag passes through: 0 if inside.
                        const auto lo = std::min (lowest * x, highest * x), hi = std::max (lowest * x, highest * x);
                        const auto off = y < lo ? lo - y : (y > hi ? y - hi : 0.0f);
                        worst = std::max (worst, off);
                        if (off > 0.002f)
                        {
                            ++wrong;
                            if (firstWrong < 0)
                                firstWrong = i;
                        }
                    }
                }
                say ("  " + c.name + ": largest difference from the file " + juce::String (worst, 5) + ", "
                     + juce::String (wrong) + " samples off"
                     + (firstWrong >= 0 ? ", the first " + juce::String (1000.0 * firstWrong / sampleRate, 1) + " ms in"
                                        : juce::String()));
                r.expect (wrong == 0,
                          c.name + ": every sample is the file's, at a gain the drag passed through; "
                              + juce::String (wrong) + " were not, by up to " + juce::String (worst, 4)
                              + (firstWrong >= 0 ? ", the first " + juce::String (1000.0 * firstWrong / sampleRate, 1)
                                                       + " ms into the recording"
                                                 : juce::String()));
            }
        }

        /**
            As testDragsOnRealMaterial, with the audio thread running on its own in real time, as a
            driver's does, so that graphs are rebuilt while it plays and swapped in at whichever
            block they are ready for, with `threads` audio threads.
        */
        void testDragsOnRealMaterialInRealTime (Results& r, const Material& m)
        {
            say ("A clip of real material, " + m.kind
                 + ", dragged while it plays in real time: nothing but the change is heard, and the audio "
                   "thread never stretches it (#227)");

            const TempFolder temp;
            const ScopedSilentLog silent;
            Fixture f (temp.folder, SimulatedAudioDeviceType::Clock::realTime);
            constexpr double seconds = 8.0;
            const auto source = noise (seconds, 0.5f);
            juce::WavAudioFormat wav;
            const auto file = writeAudio (
                temp.folder.getChildFile (m.fileName), seconds,
                [&source] (int i) { return source[static_cast<std::size_t> (i)]; }, wav, 16, m.metadata);
            expectReadAsLoop (r, f, file, m);
            const auto hash = juce::String::repeatedString ("a", 64);
            const auto master = juce::Decibels::decibelsToGain (EngineProjection::headroomDb);

            const auto values = [] (double gainDb, double inCurve)
            {
                return R"("id":"c","trackId":"t1","start":0,"length":8,"offset":0,"gainDb":)" + juce::String (gainDb)
                       + R"(,"fadeIn":1,"fadeOut":1,"fadeInCurve":)" + juce::String (inCurve) + R"(,"fadeOutCurve":0)";
            };
            struct Case
            {
                juce::String name;
                bool looping;
                std::function<juce::String (int)> edit;
                double lowestDb = 0.0, highestDb = 0.0;
            };
            const auto wiggle = [] (int i) { return std::sin (i * 0.3); };
            const std::vector<Case> cases {
                { "the fade in's curve, the playhead past it", false,
                  [&] (int i) { return values (0, 0.8 * wiggle (i)); } },
                { "the gain", false, [&] (int i) { return values (3.0 * wiggle (i), 0); }, -3.0, 3.0 },
                { "the fade in's curve, the playhead past it, looping", true,
                  [&] (int i) { return values (0, 0.8 * wiggle (i)); } },
                { "the gain, looping", true, [&] (int i) { return values (3.0 * wiggle (i), 0); }, -3.0, 3.0 },
            };

            constexpr double from = 2.0, loopStart = 2.5, loopEnd = 4.0;
            constexpr double recordSeconds = 3.0;
            auto& transport = f.host->getEdit().getTransport();
            for (const auto& c : cases)
            {
                f.stop();
                transport.looping = false;
                pumpFor (50);
                f.batch (commands (R"([{"type":"engineReset","args":{"reason":"next case"}}])"));
                f.projection->finishFades();
                f.batch (commands (R"([{"type":"trackAdd","args":{"id":"t1","after":""}}])"));
                f.batch (commands (R"([{"type":"clipAdd","args":{)" + values (0, 0) + R"(,"sampleHash":")" + hash
                                   + R"(","file":)" + fileJson (file) + "}}]"));
                transport.setLoopRange (
                    { te::TimePosition::fromSeconds (loopStart), te::TimePosition::fromSeconds (loopEnd) });
                transport.looping = c.looping;
                pumpUntil ([&f] { return f.host->isSettled(); }, settleWaitMs);
                transport.setPosition (te::TimePosition::fromSeconds (from));
                transport.play (false);
                if (! pumpUntil ([&] { return transport.isPlaying(); }, 3000))
                    continue;
                pumpFor (300); // past the first reads of the file

                auto* d = f.device();
                d->startRecording (static_cast<int> (recordSeconds * sampleRate));
                const auto roughly = static_cast<int> (std::llround (playhead (f) * sampleRate));
                // Where the audio thread broke a rule, by stack (docs/realtime.md).
                rt::setCaptureStacks (true);
                bool stopped = false;
                const auto end = juce::Time::getMillisecondCounterHiRes() + 2000.0;
                for (int i = 0; juce::Time::getMillisecondCounterHiRes() < end; ++i)
                {
                    f.batch (commands (R"([{"type":"clipSet","args":{)" + c.edit (i) + "}}]"));
                    pumpFor (16);
                    stopped = stopped || ! transport.isPlaying();
                }
                pumpUntil ([d] { return d->getNumRecorded() >= static_cast<int> (recordSeconds * sampleRate); }, 3000);
                rt::setCaptureStacks (false);
                // Tracktion's time-stretcher allocates on the audio thread, and each edit's new copy
                // starts a new one: a dropout on a real device. A gate where the stacks' frames have
                // names, on Linux and macOS (CI); on Windows no frame mentions it and this passes.
                int stretches = 0;
                for (const auto& report : rt::reports())
                    if (report.mentions ("TimeStretch"))
                        stretches += static_cast<int> (report.times);
                r.expect (stretches == 0, c.name + ": the audio thread never ran Tracktion's time-stretcher: "
                                              + juce::String (stretches) + " rule breaks in it");
                d->freeze (true);
                juce::Thread::sleep (30);
                juce::AudioBuffer<float> heard (d->getRecording());
                d->freeze (false);
                stopped = stopped || ! transport.isPlaying();
                transport.looping = false;
                f.stop();
                if (stopped)
                {
                    say ("  (the transport stopped by itself during a case, #101: skipped)");
                    continue;
                }

                // The playhead read here is a block or two from where the recording starts.
                // Plain variables, not a structured binding: sourceAt below captures `start`.
                auto lined = lineUp (heard, source, master, roughly, 1000);
                for (int wider = 1; lined.second >= 0.002f && wider <= 10; ++wider)
                    lined = lineUp (heard, source, master,
                                    roughly + (wider % 2 == 0 ? 1 : -1) * ((wider + 1) / 2) * 6 * block, 1000);
                const int start = lined.first;
                const float fit = lined.second;
                if (! r.expect (fit < 0.002f, c.name + ": before the drag it plays the file (within "
                                                  + juce::String (fit, 4) + " at best)"))
                    continue;

                const auto loopFrom = static_cast<int> (loopStart * sampleRate);
                const auto loopTo = static_cast<int> (loopEnd * sampleRate);
                const auto sourceAt = [&] (int i)
                {
                    auto at = start + i;
                    while (c.looping && at >= loopTo)
                        at -= loopTo - loopFrom;
                    return source[static_cast<std::size_t> (at)] * master;
                };
                const auto lowest = static_cast<float> (juce::Decibels::decibelsToGain (c.lowestDb));
                const auto highest = static_cast<float> (juce::Decibels::decibelsToGain (c.highestDb));
                int wrong = 0, firstWrong = -1, wrongBlocks = 0, lastWrongBlock = -1;
                auto worst = 0.0f;
                for (int i = 0; i < heard.getNumSamples(); ++i)
                {
                    const auto x = sourceAt (i);
                    for (int ch = 0; ch < 2; ++ch)
                    {
                        const auto y = heard.getSample (ch, i);
                        const auto lo = std::min (lowest * x, highest * x), hi = std::max (lowest * x, highest * x);
                        const auto off = y < lo ? lo - y : (y > hi ? y - hi : 0.0f);
                        worst = std::max (worst, off);
                        if (off > 0.002f)
                        {
                            ++wrong;
                            if (firstWrong < 0)
                                firstWrong = i;
                            if (i / block != lastWrongBlock)
                            {
                                ++wrongBlocks;
                                lastWrongBlock = i / block;
                            }
                        }
                    }
                }
                say ("  " + c.name + ": largest difference from the file " + juce::String (worst, 5) + ", "
                     + juce::String (wrong) + " samples off in " + juce::String (wrongBlocks) + " blocks"
                     + (firstWrong >= 0 ? ", the first " + juce::String (1000.0 * firstWrong / sampleRate, 1) + " ms in"
                                        : juce::String()));
                r.expect (wrong == 0, c.name + ": every sample is the file's, at a gain the drag passed through; "
                                          + juce::String (wrong) + " in " + juce::String (wrongBlocks)
                                          + " blocks were not, by up to " + juce::String (worst, 4));
            }
        }

        //==============================================================================
        /**
            A new graph never costs a block of silence. Every rebuild posts a new graph to
            Tracktion's graph player, and the player's process gives up and plays nothing for the
            block if it cannot take its process lock at once. Tracktion took that lock on every
            post, to check its worker threads, so a callback that came while a rebuild held it,
            or while the system had paused the thread that held it, was silent: about once in
            3,000 rebuilds in --edit-check's storm, failing CI. cmake/TracktionPatches.cmake
            stops the post taking it when the threads are already there.

            Here one thread posts graphs as fast as it can while another plays, as the audio
            thread would, and every block must have the graph's sound in it. Without the patch,
            this found hundreds of silent blocks in a second.
        */
        void testGraphSwapsKeepPlaying (Results& r)
        {
            say ("A new graph never costs a block of silence");

            /** Plays a constant, so a block without it is a block the player left out. */
            struct Constant final : te::graph::Node
            {
                te::graph::NodeProperties getNodeProperties() override
                {
                    te::graph::NodeProperties props;
                    props.hasAudio = true;
                    props.numberOfChannels = 2;
                    return props;
                }
                bool isReadyToProcess() override { return true; }
                void process (ProcessContext& pc) override
                {
                    auto& audio = pc.buffers.audio;
                    for (choc::buffer::ChannelCount c = 0; c < audio.getNumChannels(); ++c)
                        for (choc::buffer::FrameCount i = 0; i < audio.getNumFrames(); ++i)
                            audio.getSample (c, i) = 0.5f;
                }
            };

            constexpr double rate = 44100.0;
            constexpr int frames = 64;
            // As the product plays: one audio thread, so no workers (#27).
            te::graph::LockFreeMultiThreadedNodePlayer player;
            player.setNumThreads (0);
            player.setNode (std::make_unique<Constant>(), rate, frames);

            std::atomic<bool> stop { false };
            std::atomic<int> posted { 0 };
            std::thread rebuilds (
                [&]
                {
                    while (! stop.load())
                    {
                        player.setNode (std::make_unique<Constant>());
                        posted.fetch_add (1);
                    }
                });

            juce::AudioBuffer<float> buffer (2, frames);
            te::MidiMessageArray midi;
            juce::int64 at = 0;
            int blocks = 0, silent = 0;
            const auto end = juce::Time::getMillisecondCounterHiRes() + 1000.0;

            while (juce::Time::getMillisecondCounterHiRes() < end)
            {
                buffer.clear();
                midi.clear();
                auto view = choc::buffer::createChannelArrayView (buffer.getArrayOfWritePointers(), 2,
                                                                  static_cast<choc::buffer::FrameCount> (frames));
                const te::graph::Node::ProcessContext pc { static_cast<choc::buffer::FrameCount> (frames),
                                                           juce::Range<int64_t> (at, at + frames),
                                                           { view, midi } };
                player.process (pc);
                at += frames;
                ++blocks;
                if (buffer.getSample (0, 0) < 0.25f || buffer.getSample (1, frames - 1) < 0.25f)
                    ++silent;
            }

            stop.store (true);
            rebuilds.join();

            say ("  " + juce::String (posted.load()) + " graphs posted while " + juce::String (blocks)
                 + " blocks played; " + juce::String (silent) + " silent");
            r.expect (posted.load() > 1000 && blocks > 1000, "graphs were posted while blocks played");
            r.expect (silent == 0, "no block was left silent by a new graph: " + juce::String (silent) + " of "
                                       + juce::String (blocks));
        }

        //==============================================================================
        void testHeadroom (Results& r)
        {
            say ("The mix has headroom (engine-projection finding 11)");

            const TempFolder temp;
            const ScopedSilentLog silent;
            Fixture f (temp.folder);
            const auto full =
                fileJson (writeWav (temp.folder.getChildFile ("full.wav"), 2.0, [] (int) { return 1.0f; }));
            const auto hash = juce::String::repeatedString ("c", 64);
            f.batch (commands (R"([{"type":"trackAdd","args":{"id":"t1","after":""}},
                {"type":"clipAdd","args":{"id":"c","trackId":"t1","start":0,"length":2,"offset":0,"gainDb":0,"fadeIn":0,"fadeOut":0,"fadeInCurve":0,"fadeOutCurve":0,"sampleHash":")"
                               + hash + R"(","file":)" + full + R"(}}])"));

            const auto master = f.host->getEdit().getMasterVolumePlugin();
            r.expect (master != nullptr && std::abs (master->getVolumeDb() - EngineProjection::headroomDb) < 0.01f,
                      "the master volume parameter is at the headroom");

            f.start (0.5);
            f.play (30);
            const auto heard = f.record (20);
            float peak = 0.0f;
            for (int ch = 0; ch < heard.getNumChannels(); ++ch)
                peak = std::max (peak, heard.getMagnitude (ch, 0, heard.getNumSamples()));
            const auto db = juce::Decibels::gainToDecibels (peak);
            say ("  a full-scale clip on a track at 0 dB peaks at " + juce::String (db, 2) + " dBFS");
            r.expect (std::abs (db - EngineProjection::headroomDb) < 0.1f,
                      "a full-scale clip comes out at the headroom");
            f.stop();
        }

        //==============================================================================
        void testFilesThatCannotBeRead (Results& r)
        {
            say ("A clip whose file cannot be read is silent and reads back as not playable; the rest plays");

            const TempFolder temp;
            const ScopedSilentLog silent;
            Fixture f (temp.folder);
            const auto tone = fileJson (writeTone (temp.folder.getChildFile ("tone.wav"), 330.0));
            const auto gone = fileJson (temp.folder.getChildFile ("not-here.wav"));
            const auto hash = juce::String::repeatedString ("d", 64);

            const auto answer = f.batch (commands (R"([{"type":"trackAdd","args":{"id":"t1","after":""}},
                {"type":"clipAdd","args":{"id":"here","trackId":"t1","start":0,"length":2,"offset":0,"gainDb":0,"fadeIn":0,"fadeOut":0,"fadeInCurve":0,"fadeOutCurve":0,"sampleHash":")"
                                                   + hash + R"(","file":)" + tone + R"(}},
                {"type":"clipAdd","args":{"id":"gone","trackId":"t1","start":0,"length":2,"offset":0,"gainDb":0,"fadeIn":0,"fadeOut":0,"fadeInCurve":0,"fadeOutCurve":0,"sampleHash":")"
                                                   + hash + R"(","file":)" + gone + R"(}}])"));
            r.expect (static_cast<bool> (answer["ok"]), "a file that cannot be read does not refuse the batch");

            const auto rb = f.bridge->engineReadback();
            bool herePlayable = false, goneUnplayable = false;
            for (const auto& t : rb.tracks)
                for (const auto& c : t.clips)
                {
                    herePlayable = herePlayable || (c.id == "here" && c.playable);
                    goneUnplayable = goneUnplayable || (c.id == "gone" && ! c.playable);
                }
            r.expect (herePlayable && goneUnplayable, "the readback says which clip can play");

            f.start (0.5);
            const auto heard = f.record (20);
            r.expect (rms (heard, 0, heard.getNumSamples()) > 0.02f, "the clip whose file is here plays");
            f.stop();

            const auto relative = f.batch (commands (
                R"([{"type":"clipAdd","args":{"id":"rel","trackId":"t1","start":0,"length":1,"offset":0,"gainDb":0,"fadeIn":0,"fadeOut":0,"fadeInCurve":0,"fadeOutCurve":0,"sampleHash":")"
                + hash + R"(","file":"samples/kick.wav"}}])"));
            r.expect (! static_cast<bool> (relative["ok"]) && relative["error"].toString().contains ("absolute"),
                      "a path that is not absolute is refused: " + relative["error"].toString());
            r.expect (f.projection->stats().refused == 1 && f.projection->stats().lastRefusal.contains ("absolute"),
                      "and counted, with why");
        }

        void testAifcFilesPlay (Results& r)
        {
            say ("An AIFF-C file named .aifc plays, as the same audio in WAV does (#196)");

            const TempFolder temp;
            const ScopedSilentLog silent;
            Fixture f (temp.folder);
            // 16-bit samples, so that the two files hold exactly the same audio.
            const auto tone = [] (int i)
            {
                const auto v =
                    0.25 * std::sin (juce::MathConstants<double>::twoPi * 330.0 * static_cast<double> (i) / sampleRate);
                return static_cast<float> (juce::roundToInt (v * 32768.0)) / 32768.0f;
            };
            const auto aifc = writeAifc (temp.folder.getChildFile ("tone.aifc"), 2.0, tone);
            juce::WavAudioFormat wavFormat;
            const auto wav = writeAudio (temp.folder.getChildFile ("tone.wav"), 2.0, tone, wavFormat, 16);
            const auto hash = juce::String::repeatedString ("f", 64);
            const auto clipOf = [&] (const juce::File& file)
            {
                return commands (
                    R"([{"type":"clipAdd","args":{"id":"c","trackId":"t1","start":0,"length":2,"offset":0,"gainDb":0,"fadeIn":0,"fadeOut":0,"fadeInCurve":0,"fadeOutCurve":0,"sampleHash":")"
                    + hash + R"(","file":)" + fileJson (file) + R"(}}])");
            };

            // Read as AIFF, through JUCE's own format (cmake/JucePatches.cmake), so that Tracktion
            // maps the file as it does a WAV or AIFF one. A format it does not know as uncompressed
            // would have the file decoded whole into memory first, and silent until it was.
            const auto info = te::AudioFile (f.host->getEngine(), aifc).getInfo();
            r.expect (dynamic_cast<juce::AiffAudioFormat*> (info.format) != nullptr && ! info.needsCachedProxy,
                      "the engine reads it with JUCE's AIFF format, as a file it need not decode first: "
                          + (info.format != nullptr ? info.format->getFormatName() : juce::String ("no format")));
            juce::AudioFormat* mappedBy = nullptr;
            const std::unique_ptr<juce::MemoryMappedAudioFormatReader> mapped {
                te::AudioFileUtils::createMemoryMappedReader (f.host->getEngine(), aifc, mappedBy)
            };
            r.expect (mapped != nullptr && dynamic_cast<juce::AiffAudioFormat*> (mappedBy) != nullptr,
                      "and can map it into memory");

            f.batch (commands (R"([{"type":"trackAdd","args":{"id":"t1","after":""}}])"));
            r.expect (static_cast<bool> (f.batch (clipOf (aifc))["ok"]), "a clip of a .aifc file is added");
            bool playable = false;
            for (const auto& t : f.bridge->engineReadback().tracks)
                for (const auto& c : t.clips)
                    playable = playable || (c.id == "c" && c.playable);
            r.expect (playable, "the readback says the engine can play it");

            f.start (0.5);
            const auto heard = f.record (20);
            const auto level = rms (heard, 0, heard.getNumSamples());
            if (f.stoppedSinceStart)
                say ("  (the transport stopped by itself, #101: the sound card check is skipped)");
            else
                r.expect (level > 0.02f, "it plays on the sound card: rms " + juce::String (level, 4));
            f.stop();

            const auto fromAifc = renderOffline (f, temp.folder.getChildFile ("from-aifc.wav"));
            f.batch (commands (R"([{"type":"clipRemove","args":{"id":"c"}}])"));
            f.batch (clipOf (wav));
            f.projection->finishFades();
            const auto fromWav = renderOffline (f, temp.folder.getChildFile ("from-wav.wav"));

            float most = 0.0f, loudest = 0.0f;
            for (int i = 0; i < std::min (fromAifc.getNumSamples(), fromWav.getNumSamples()); ++i)
                for (int ch = 0; ch < std::min (fromAifc.getNumChannels(), fromWav.getNumChannels()); ++ch)
                {
                    most = std::max (most, std::abs (fromAifc.getSample (ch, i) - fromWav.getSample (ch, i)));
                    loudest = std::max (loudest, std::abs (fromAifc.getSample (ch, i)));
                }
            r.expect (fromAifc.getNumSamples() > 0 && fromAifc.getNumSamples() == fromWav.getNumSamples(),
                      "rendered offline, both are the same length");
            say ("  rendered offline: loudest sample " + juce::String (loudest, 3) + ", largest difference from WAV "
                 + juce::String (most, 7));
            r.expect (loudest > 0.05f, "the .aifc clip makes sound: loudest " + juce::String (loudest, 3));
            r.expect (most < 1e-4f, "and the same sound as the WAV: largest difference " + juce::String (most, 7));
        }

        //==============================================================================
        /**
            A clip from a file not read before never starts with a hard edge (#185). Tracktion maps
            a WAV or AIFF file on a thread that looks for new files every 20 ms, and decodes a
            compressed file from its start on another; until then the clip's reads miss, and
            WaveNodeRealTime plays silence rather than wait. The first read to land was blended in
            over 10 samples from that silence: the waveform at its full level within a quarter of a
            millisecond, wherever it had got to. cmake/TracktionPatches.cmake's patch 7 brings the
            clip back over 10 ms instead.

            Every case here uses a file under a new name, which is all "not read before" means to
            Tracktion; --engine-bench --cold-files measures files the system has not read either.
            Play is pressed with nothing between it and the batch that made the clip, and the first
            blocks are rendered at once, so the reads miss in most cases, as they do on a busy
            machine or a slow disk. A case whose reads all landed in time says so and is judged the
            same way, except from inside a clip, where Tracktion's own 40-sample start is all there
            is and is not this test's business.
        */
        void testFilesNotReadBefore (Results& r)
        {
            say ("A clip from a file not read before starts from silence, with no hard edge");

            const TempFolder temp;
            const ScopedSilentLog silent;
            Fixture f (temp.folder);
            pumpUntil ([&] { return f.host->isSettled(); }, settleWaitMs);
            auto& transport = f.host->getEdit().getTransport();
            auto& cache = f.host->getEdit().engine.getAudioFileManager().cache;

            // Low, so that an edge stands far above the tone's own largest step between samples.
            const auto tone = [] (int i)
            {
                return 0.25f
                       * static_cast<float> (std::sin (juce::MathConstants<double>::twoPi * 110.0 * i / sampleRate));
            };
            juce::WavAudioFormat wav;
            juce::AiffAudioFormat aiff;
            juce::FlacAudioFormat flac;

            struct Unread
            {
                juce::String name;
                juce::File file;
                double offset; ///< where in the file the clip starts
                double length; ///< of the clip: long enough to still be playing once a slow runner's read lands
                bool mustMiss; ///< far enough into a compressed file that the decoder cannot be there yet
            };
            const std::vector<Unread> materials {
                { "WAV", writeAudio (temp.folder.getChildFile ("tone.wav"), 4.0, tone, wav), 0.0, 3.5, false },
                { "AIFF", writeAudio (temp.folder.getChildFile ("tone.aiff"), 4.0, tone, aiff), 0.0, 3.5, false },
                { "FLAC, from 40 s in", writeAudio (temp.folder.getChildFile ("tone.flac"), 60.0, tone, flac), 40.0,
                  19.0, true },
            };
            const std::vector<juce::String> ways { "play pressed at once, from the clip's start",
                                                   "play pressed at once, from inside the clip",
                                                   "added under the playhead while playing" };
            constexpr int tries = 3;
            constexpr int maxBlocks = 1800, blocksAfter = 12;
            constexpr double clipStart = 1.0;
            // What a 10 ms line from silence adds to the tone's own step is under a tenth of it; a
            // 10-sample one, over ten times it; Tracktion's 40 samples, about three times it.
            constexpr float limit = 1.5f;

            int serial = 0, missedMapped = 0;
            for (const auto& material : materials)
                for (const auto& way : ways)
                    for (int attempt = 0; attempt < tries; ++attempt)
                    {
                        const auto name = material.name + ", " + way + ", try " + juce::String (attempt + 1);
                        // The same audio under a name Tracktion has not seen.
                        const auto file = temp.folder.getChildFile ("unread-" + juce::String (++serial)
                                                                    + material.file.getFileExtension());
                        if (! r.expect (material.file.copyFileTo (file), name + ": the file is copied"))
                            continue;

                        f.stop();
                        f.batch (commands (R"([{"type":"engineReset","args":{"reason":"next case"}},
                            {"type":"trackAdd","args":{"id":"t1","after":""}}])"));
                        f.projection->finishFades();
                        const auto clipAt = [&] (double start)
                        {
                            return commands (
                                R"([{"type":"clipAdd","args":{"id":"c","trackId":"t1","start":)"
                                + juce::String (start, 6) + R"(,"length":)" + juce::String (material.length)
                                + R"(,"offset":)" + juce::String (material.offset)
                                + R"(,"gainDb":0,"fadeIn":0.01,"fadeOut":0.01,"fadeInCurve":0,"fadeOutCurve":0,"sampleHash":")"
                                + juce::String::repeatedString ("e", 64) + R"(","file":)" + fileJson (file) + "}}])");
                        };

                        auto* d = f.device();
                        if (d == nullptr)
                            continue;
                        const bool whilePlaying = way.startsWith ("added");
                        if (whilePlaying)
                        {
                            if (! f.start (clipStart))
                                continue;
                            f.play (4);
                        }
                        d->startRecording (maxBlocks * block);
                        cache.hasCacheMissed (true);
                        if (whilePlaying)
                        {
                            f.batch (clipAt (transport.getPosition().inSeconds() - 0.3));
                        }
                        else
                        {
                            f.batch (clipAt (clipStart));
                            transport.setPosition (
                                te::TimePosition::fromSeconds (way.contains ("inside") ? clipStart + 0.5 : clipStart));
                            transport.play (false);
                            f.stoppedSinceStart = false;
                        }

                        // At once, with no time given to Tracktion's threads; then at about a quarter of
                        // real time until the clip has sounded for a while.
                        const auto began = juce::Time::getMillisecondCounterHiRes();
                        double heardAfterMs = 0.0;
                        int rendered = 0, soundingFor = 0;
                        bool missed = false;
                        while (rendered < maxBlocks && soundingFor < blocksAfter)
                        {
                            d->resetOutputPeak();
                            f.render (1);
                            ++rendered;
                            missed = cache.hasCacheMissed (true) || missed;
                            soundingFor = d->outputPeak() > 1e-4f ? soundingFor + 1 : 0;
                            if (soundingFor == 1)
                                heardAfterMs = juce::Time::getMillisecondCounterHiRes() - began;
                            if (rendered > 2 && soundingFor == 0)
                                juce::Thread::sleep (2);
                        }
                        const auto stopped = f.stoppedSinceStart || ! transport.isPlaying();
                        f.stop();
                        if (stopped)
                            continue; // #101
                        const auto& heard = d->getRecording();
                        const auto samples = std::min (heard.getNumSamples(), rendered * block);

                        int onset = -1;
                        for (int i = 0; i < samples && onset < 0; ++i)
                            if (std::abs (heard.getSample (0, i)) > 1e-6f)
                                onset = i;
                        if (! r.expect (onset >= 0 && samples - onset >= 10 * block,
                                        name + ": the clip sounds within " + juce::String (maxBlocks) + " blocks"))
                            continue;

                        // The tone's own largest step, once it is all the way in, against the largest
                        // over the 30 ms it comes in.
                        const auto in = onset + 3 * block;
                        const auto own = largestStep (heard, in, samples);
                        const auto edge = largestStep (heard, std::max (1, onset), in);
                        const auto ratio = own > 0.0f ? edge / own : 0.0f;
                        missedMapped += missed && ! material.mustMiss ? 1 : 0;

                        say ("  " + name + ": first heard in block " + juce::String (onset / block) + ", "
                             + juce::String (heardAfterMs, 1) + " ms after, "
                             + (missed ? "after reads that missed" : "every read landed") + "; largest step coming in "
                             + juce::String (ratio, 2) + " times the tone's own");
                        if (material.mustMiss)
                            r.expect (missed, name + ": its first reads miss, the decoder being far behind");
                        if (missed || ! way.contains ("inside"))
                            r.expect (ratio <= limit, name + ": it comes in from silence with no hard edge: a step "
                                                          + juce::String (ratio, 2) + " times the tone's own, in block "
                                                          + juce::String (onset / block));
                    }

            r.expect (missedMapped > 0, "some WAV and AIFF clips were played before Tracktion had mapped their file: "
                                            + juce::String (missedMapped) + " of "
                                            + juce::String (2 * tries * static_cast<int> (ways.size())));
        }

        //==============================================================================
        /**
            What patch 7 remembers of a missed read is for the block after it, not for a later
            play (#185, found in review).

            A read that missed left the clip's node waiting to bring the clip back over 10 ms, and
            a stop kept it waiting. Play from before the clip, once its file had arrived, then
            faded in the clip's first 10 ms, and its attack was gone: half the level at the first
            sample of a clip that starts on a peak. Here a clip's first read misses, play stops,
            the file is given time to arrive, and play starts again, from before the clip and from
            inside it. What is heard must be what is heard with no missed read before it, sample
            for sample.
        */
        void testAnEarlierMissedReadIsForgotten (Results& r)
        {
            say ("A read that missed before a stop does not soften the clip when play starts again");

            const TempFolder temp;
            const ScopedSilentLog silent;
            Fixture f (temp.folder);
            pumpUntil ([&] { return f.host->isSettled(); }, settleWaitMs);
            auto& transport = f.host->getEdit().getTransport();
            auto& cache = f.host->getEdit().engine.getAudioFileManager().cache;

            // On a peak wherever a whole second into it a clip starts, so a fade there is seen at once.
            const auto tone = [] (int i)
            {
                return 0.25f
                       * static_cast<float> (std::cos (juce::MathConstants<double>::twoPi * 110.0 * i / sampleRate));
            };
            juce::WavAudioFormat wav;
            juce::FlacAudioFormat flac;

            struct Peak
            {
                juce::String name;
                juce::File file;
                double offset; ///< where in the file the clip starts
                int waitMs; ///< for the file to be mapped, or decoded as far as the clip
                bool mustMiss; ///< far enough into a compressed file that the decoder cannot be there yet
            };
            const std::vector<Peak> materials {
                { "WAV", writeAudio (temp.folder.getChildFile ("peak.wav"), 4.0, tone, wav), 0.0, 400, false },
                { "FLAC, from 40 s in", writeAudio (temp.folder.getChildFile ("peak.flac"), 60.0, tone, flac), 40.0,
                  2500, true },
            };
            constexpr double clipStart = 1.0;
            constexpr int tries = 3, compared = 3 * block;
            int serial = 0;

            // What is heard of the clip's first three blocks when play starts 2.5 blocks before it, or
            // a quarter of a second into it, on a file given time to arrive; after a first read that
            // missed and a stop, if asked. Nothing if that read landed, or a later one missed.
            const auto heardFrom = [&] (const Peak& material, bool fromInside,
                                        bool afterMiss) -> std::optional<std::vector<float>>
            {
                const auto file =
                    temp.folder.getChildFile ("earlier-" + juce::String (++serial) + material.file.getFileExtension());
                auto* d = f.device();
                if (d == nullptr || ! material.file.copyFileTo (file))
                    return std::nullopt;
                f.stop();
                f.batch (commands (R"([{"type":"engineReset","args":{"reason":"next case"}},
                    {"type":"trackAdd","args":{"id":"t1","after":""}}])"));
                f.batch (commands (
                    R"([{"type":"clipAdd","args":{"id":"c","trackId":"t1","start":)" + juce::String (clipStart, 6)
                    + R"(,"length":3,"offset":)" + juce::String (material.offset)
                    + R"(,"gainDb":0,"fadeIn":0,"fadeOut":0.01,"fadeInCurve":0,"fadeOutCurve":0,"sampleHash":")"
                    + juce::String::repeatedString ("e", 64) + R"(","file":)" + fileJson (file) + "}}])"));
                const auto playFrom = [&] (double seconds)
                {
                    transport.setPosition (te::TimePosition::fromSeconds (seconds));
                    transport.play (false);
                    f.stoppedSinceStart = false;
                };

                if (afterMiss)
                {
                    cache.hasCacheMissed (true);
                    playFrom (clipStart + 0.5);
                    f.render (2);
                    const auto missed = cache.hasCacheMissed (true);
                    f.stop();
                    if (! missed)
                        return std::nullopt;
                }
                pumpFor (material.waitMs);
                f.render (4);
                f.projection->finishFades();

                constexpr int blocks = 16;
                d->startRecording (blocks * block);
                cache.hasCacheMissed (true);
                playFrom (fromInside ? clipStart + 0.25 : clipStart - 2.5 * block / sampleRate);
                f.render (blocks);
                const auto stopped = f.stoppedSinceStart || ! transport.isPlaying();
                f.stop();
                if (cache.hasCacheMissed (true) || stopped) // the file had not arrived yet, or #101
                    return std::nullopt;

                const auto& heard = d->getRecording();
                int onset = -1;
                for (int i = 0; i < heard.getNumSamples() && onset < 0; ++i)
                    if (std::abs (heard.getSample (0, i)) > 1e-6f)
                        onset = i;
                if (onset < 0 || heard.getNumSamples() - onset < compared)
                    return std::nullopt;
                return std::vector<float> (heard.getReadPointer (0) + onset,
                                           heard.getReadPointer (0) + onset + compared);
            };

            for (const auto& material : materials)
                for (const auto fromInside : { false, true })
                {
                    const auto name =
                        material.name + ", play from "
                        + (fromInside ? juce::String ("inside the clip") : juce::String ("before the clip"));
                    std::optional<std::vector<float>> plain, after;
                    for (int attempt = 0; attempt < tries && ! plain; ++attempt)
                        plain = heardFrom (material, fromInside, false);
                    for (int attempt = 0; attempt < tries && ! after; ++attempt)
                        after = heardFrom (material, fromInside, true);
                    r.expect (plain.has_value(), name + ": the clip plays with every read landing");
                    if (! plain)
                        continue;
                    if (! after)
                    {
                        // A WAV file can be mapped before the first block is played; the FLAC cannot be decoded.
                        say ("  " + name + ": no first read missed in " + juce::String (tries) + " tries");
                        r.expect (! material.mustMiss, name + ": its first read misses, the decoder being far behind");
                        continue;
                    }
                    float differs = 0.0f;
                    for (std::size_t i = 0; i < plain->size(); ++i)
                        differs = std::max (differs, std::abs ((*plain)[i] - (*after)[i]));
                    say ("  " + name + ": first sample " + juce::String ((*plain)[0], 4) + ", and "
                         + juce::String ((*after)[0], 4) + " after a read that missed and a stop");
                    r.expect (differs <= 1e-5f,
                              name
                                  + ": after a read that missed, a stop and time for the file to arrive, the clip "
                                    "sounds as it does with no missed read: its first 30 ms differ by "
                                  + juce::String (differs, 5));
                }
        }

        //==============================================================================
        /** --engine-bench --cold-files, which a maintainer runs on a slow disk (#185), still runs:
            on a folder of tones, where it has nothing to find. */
        void testColdFilesBenchRuns (Results& r)
        {
            say ("The bench for files not read before runs");

            const TempFolder temp;
            const auto library = temp.folder.getChildFile ("library");
            library.getChildFile ("more").createDirectory();
            for (int i = 0; i < 15; ++i)
                writeTone (
                    library.getChildFile (i % 2 == 0 ? "more" : ".").getChildFile ("tone-" + juce::String (i) + ".wav"),
                    110.0 * (1 + i), 1.0, 0.1f);
            library.getChildFile ("notes.txt").replaceWithText ("not audio");
            // What macOS leaves beside files on a FAT or exFAT disk, and a disk's own hidden folder: not
            // audio, and they sort before every file that is.
            for (int i = 0; i < 15; ++i)
                library.getChildFile (i % 2 == 0 ? "more" : ".")
                    .getChildFile ("._tone-" + juce::String (i) + ".wav")
                    .replaceWithText ("Mac OS X        ");
            library.getChildFile (".Trashes").createDirectory();
            writeTone (library.getChildFile (".Trashes").getChildFile ("deleted.wav"), 110.0, 1.0, 0.1f);
            // And a file with an audio file's name that the engine cannot read.
            library.getChildFile ("zz-broken.wav").replaceWithText ("not audio either");

            std::ostringstream report;
            const auto code = runColdFilesBench (library, report, 16);
            const juce::String text (report.str());
            r.expect (code == 0, "it runs on 16 files: exit " + juce::String (code) + "\n" + text);
            r.expect (text.contains ("16 of its 16 audio files") && text.contains ("## Opened, and played at once")
                          && text.contains ("## Added under the playhead while playing"),
                      "and reports both ways of playing them, leaving out hidden files and folders:\n" + text);
            r.expect (text.contains ("The engine could read 8 of these 8 files.")
                          && text.contains ("The engine could read 7 of these 8 files.")
                          && text.contains ("It could not read `zz-broken.wav`"),
                      "and says which files the engine could not read:\n" + text);

            std::ostringstream tooFew;
            r.expect (runColdFilesBench (library.getChildFile ("more"), tooFew, 16) == 2,
                      "a folder with too few files is refused: " + juce::String (tooFew.str()));
        }
    }

    int runProjectionTests()
    {
        Results r;
        testExamples (r);
        testBothWaysSoundTheSame (r);
        testEditsWhilePlaying (r);
        testFadesOnEdits (r);
        testEditsJustAhead (r);
        testEditsEndingSoon (r);
        testResampledClips (r);
        testResampledSeeks (r);
        testResampledClipStarts (r);
        testEndChangesWhilePlaying (r);
        testEditsInLongFades (r);
        testFadeCurvesAsDrawn (r);
        testCurveChangesWhilePlaying (r);
        testEditsInsideFadesHeardAtOnce (r);
        testCurveWiggledInLoop (r);
        testStopInsideAFadeNode (r);
        testStopInsideAFade (r);
        testDragsOnRealMaterial (r, plainFile());
        testDragsOnRealMaterial (r, taggedLoop());
        testDragsOnRealMaterial (r, namedLoop());
        testDragsOnRealMaterialInRealTime (r, taggedLoop());
        testGraphSwapsKeepPlaying (r);
        testHeadroom (r);
        testFilesThatCannotBeRead (r);
        testAifcFilesPlay (r);
        testFilesNotReadBefore (r);
        testAnEarlierMissedReadIsForgotten (r);
        testColdFilesBenchRuns (r);

        std::cout << (r.failed == 0 ? "PASS" : "FAILED") << ": " << r.passed << " passed, " << r.failed << " failed"
                  << std::endl;
        return r.failed == 0 ? 0 : 1;
    }

    //==============================================================================
    namespace
    {
        juce::String ms (double v)
        {
            return juce::String (v, v < 10.0 ? 2 : 1);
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

        /** A clip as a command, at random on one of `tracks` tracks within `seconds`. */
        juce::var randomClip (juce::Random& random, int index, int tracks, double seconds,
                              const juce::Array<juce::File>& files)
        {
            auto* args = new juce::DynamicObject();
            args->setProperty ("id", "c" + juce::String (index));
            args->setProperty ("trackId", "t" + juce::String (random.nextInt (tracks)));
            args->setProperty ("start", random.nextDouble() * seconds);
            args->setProperty ("length", 0.2 + random.nextDouble() * 1.3);
            args->setProperty ("offset", 0.0);
            args->setProperty ("gainDb", -12.0);
            args->setProperty ("fadeIn", 0.0);
            args->setProperty ("fadeOut", 0.0);
            args->setProperty ("fadeInCurve", 0.0);
            args->setProperty ("fadeOutCurve", 0.0);
            args->setProperty ("sampleHash", juce::String::repeatedString ("e", 64));
            args->setProperty ("file", files[random.nextInt (files.size())].getFullPathName());
            auto* command = new juce::DynamicObject();
            command->setProperty ("type", "clipAdd");
            command->setProperty ("args", juce::var (args));
            return juce::var (command);
        }

        juce::var trackAddCommand (int index)
        {
            auto* args = new juce::DynamicObject();
            args->setProperty ("id", "t" + juce::String (index));
            args->setProperty ("after", index == 0 ? juce::String() : "t" + juce::String (index - 1));
            auto* command = new juce::DynamicObject();
            command->setProperty ("type", "trackAdd");
            command->setProperty ("args", juce::var (args));
            return juce::var (command);
        }

        /** What an edit costs as the session grows, playing in real time (finding 6). */
        void benchRebuilds (const juce::File& folder)
        {
            say ("## Graph rebuilds while playing\n");
            say ("A simulated sound card in real time (44.1 kHz, 441 samples), one audio thread, proxies off. Each "
                 "session is built in one batch on 50 tracks; then 20 moves of one clip each, each its own batch, away "
                 "from the playhead.\n");
            say ("| Clips | Build in one batch: apply, then rebuild | One move: apply | One move: rebuild (max) | "
                 "Readback | "
                 "Late callbacks |");
            say ("| --- | --- | --- | --- | --- | --- |");

            Fixture f (folder, SimulatedAudioDeviceType::Clock::realTime);
            juce::Array<juce::File> files;
            for (int i = 0; i < 8; ++i)
                files.add (
                    writeTone (folder.getChildFile ("tone-" + juce::String (i) + ".wav"), 110.0 * (1 + i), 1.5, 0.1f));

            pumpUntil ([&] { return f.host->isSettled(); }, settleWaitMs);
            auto& transport = f.host->getEdit().getTransport();
            transport.setLoopRange ({ te::TimePosition(), te::TimePosition::fromSeconds (8.0) });
            transport.looping = true;
            transport.play (false);
            pumpUntil ([&] { return transport.isPlaying(); }, 3000);

            for (const int clips : { 100, 1000, 5000 })
            {
                f.batch (commands (R"([{"type":"engineReset","args":{"reason":"bench"}}])"));
                f.projection->finishFades();
                pumpFor (200);

                juce::Random random (29);
                juce::Array<juce::var> build;
                for (int t = 0; t < 50; ++t)
                    build.add (trackAddCommand (t));
                for (int c = 0; c < clips; ++c)
                    build.add (randomClip (random, c, 50, 120.0, files));
                const auto late0 = f.host->lateCallbacks();
                f.batch (juce::var (build));
                const auto [buildApply, buildRebuild] = f.projection->lastBatchMs();
                pumpFor (300);

                std::vector<double> apply, rebuild;
                for (int m = 0; m < 20; ++m)
                {
                    const auto id = random.nextInt (clips);
                    const auto json =
                        R"([{"type":"clipSet","args":{"id":"c)" + juce::String (id) + R"(","trackId":"t)"
                        + juce::String (random.nextInt (50)) + R"(","start":)"
                        + juce::String (20.0 + random.nextDouble() * 100.0)
                        + R"(,"length":0.5,"offset":0,"gainDb":-12,"fadeIn":0,"fadeOut":0,"fadeInCurve":0,"fadeOutCurve":0}}])";
                    f.batch (commands (json));
                    const auto [a, b] = f.projection->lastBatchMs();
                    apply.push_back (a);
                    rebuild.push_back (b);
                    pumpFor (50);
                }

                const auto readStart = juce::Time::getMillisecondCounterHiRes();
                const auto readback = f.bridge->engineReadback();
                const auto readMs = juce::Time::getMillisecondCounterHiRes() - readStart;
                juce::ignoreUnused (readback);

                say ("| " + juce::String (clips) + " | " + ms (buildApply) + " ms, then " + ms (buildRebuild) + " ms | "
                     + ms (median (apply)) + " ms | " + ms (median (rebuild)) + " ms (" + ms (largest (rebuild))
                     + ") | " + ms (readMs) + " ms | " + juce::String (f.host->lateCallbacks() - late0) + " |");
            }
            transport.stop (false, false);
            say ("");
        }

        /** What clips cost to play from compressed files and stretched, with proxies off (finding 4). */
        void benchFormats (const juce::File& folder)
        {
            say ("## Clips from compressed files and stretched, proxies off\n");
            say ("64 clips on 8 tracks, back to back, so every block plays 8 at once. The test drives the simulated "
                 "sound card a block at a time, at about real time, and times each block on the audio thread: the "
                 "whole engine, of which the clips are most. A "
                 "silent block is one where every clip's read missed the file cache (WaveNodeRealTime plays silence "
                 "rather than wait); the first second, while the cache fills, is counted apart.\n");
            say ("| Clips | Heard at | Per block: median (max) | Silent blocks, first second | Silent blocks after |");
            say ("| --- | --- | --- | --- | --- |");

            const auto tone = [] (int i)
            {
                return 0.2f
                       * static_cast<float> (std::sin (juce::MathConstants<double>::twoPi * 220.0 * i / sampleRate));
            };
            juce::WavAudioFormat wav;
            juce::FlacAudioFormat flac;
            juce::OggVorbisAudioFormat ogg;
            const auto wavFile = writeAudio (folder.getChildFile ("tone.wav"), 1.0, tone, wav);
            const auto flacFile = writeAudio (folder.getChildFile ("tone.flac"), 1.0, tone, flac);
            const auto oggFile = writeAudio (folder.getChildFile ("tone.ogg"), 1.0, tone, ogg, 16);

            struct Config
            {
                juce::String name;
                juce::File file;
                std::function<void (te::WaveAudioClip&)> setup;
            };
            const std::vector<Config> configs {
                { "WAV, 24-bit", wavFile, nullptr },
                { "FLAC", flacFile, nullptr },
                { "Ogg Vorbis", oggFile, nullptr },
                { "WAV, sped up 1.25 times (resampled)", wavFile,
                  [] (te::WaveAudioClip& c) { c.setSpeedRatio (1.25); } },
                { "WAV, pitched up 2 semitones (SoundTouch time stretch)", wavFile,
                  [] (te::WaveAudioClip& c)
                  {
                      c.setTimeStretchMode (te::TimeStretcher::soundtouchBetter);
                      c.setPitchChange (2.0f);
                  } },
            };

            int stopsSeen = 0;
            for (const auto& config : configs)
            {
                const TempFolder settings;
                Fixture f (settings.folder);
                juce::Array<juce::var> build;
                for (int t = 0; t < 8; ++t)
                    build.add (trackAddCommand (t));
                for (int c = 0; c < 64; ++c)
                {
                    auto* args = new juce::DynamicObject();
                    args->setProperty ("id", "c" + juce::String (c));
                    args->setProperty ("trackId", "t" + juce::String (c % 8));
                    const int row = c / 8; // rows of 8 clips, one row after another
                    args->setProperty ("start", 0.8 * row);
                    args->setProperty ("length", 0.8);
                    args->setProperty ("offset", 0.0);
                    args->setProperty ("gainDb", -12.0);
                    args->setProperty ("fadeIn", 0.0);
                    args->setProperty ("fadeOut", 0.0);
                    args->setProperty ("fadeInCurve", 0.0);
                    args->setProperty ("fadeOutCurve", 0.0);
                    args->setProperty ("sampleHash", juce::String::repeatedString ("f", 64));
                    args->setProperty ("file", config.file.getFullPathName());
                    auto* command = new juce::DynamicObject();
                    command->setProperty ("type", "clipAdd");
                    command->setProperty ("args", juce::var (args));
                    build.add (juce::var (command));
                }
                f.batch (juce::var (build));
                if (config.setup != nullptr)
                {
                    for (auto* track : te::getAudioTracks (f.host->getEdit()))
                        for (auto* clip : track->getClips())
                            if (auto* wave = dynamic_cast<te::WaveAudioClip*> (clip))
                                config.setup (*wave);
                    f.host->getEdit().dispatchPendingUpdatesSynchronously();
                }

                f.start (0.0);
                auto* d = f.device();
                if (d == nullptr)
                    continue;

                std::vector<double> perBlock;
                std::vector<bool> stopped;
                int silentFirst = 0, silentAfter = 0, stops = 0;
                constexpr int blocks = 380; // 3.8 s
                auto& transport = f.host->getEdit().getTransport();
                d->startRecording (blocks * block);
                for (int b = 0; b < blocks; ++b)
                {
                    double took = 0.0;
                    std::thread audio (
                        [d, &took]
                        {
                            const auto t0 = juce::Time::getMillisecondCounterHiRes();
                            d->render (1);
                            took = juce::Time::getMillisecondCounterHiRes() - t0;
                        });
                    audio.join();
                    perBlock.push_back (took);
                    juce::MessageManager::getInstance()->runDispatchLoopUntil (1);
                    // Tracktion stops the transport around its first MIDI device scan (#101): play on,
                    // and leave those blocks out.
                    stopped.push_back (! transport.isPlaying());
                    if (stopped.back())
                    {
                        ++stops;
                        transport.play (false);
                    }
                    juce::Thread::sleep (8);
                }
                const auto& heard = d->getRecording();
                for (int b = 0; b < blocks; ++b)
                {
                    const bool nearStop = stopped[static_cast<std::size_t> (b)]
                                          || (b > 0 && stopped[static_cast<std::size_t> (b - 1)])
                                          || (b + 1 < blocks && stopped[static_cast<std::size_t> (b) + 1]);
                    if (! nearStop && heard.getMagnitude (0, b * block, block) < 1e-4f)
                        ++(b < 100 ? silentFirst : silentAfter);
                }
                if (stops > 0)
                    stopsSeen += stops;

                // The tone's pitch, from upward zero crossings in the second second: 220 Hz as
                // written, 275 sped up 1.25 times, 247 pitched up 2 semitones.
                int crossings = 0;
                for (int i = 100 * block + 1; i < 200 * block; ++i)
                    if (heard.getSample (0, i - 1) < 0.0f && heard.getSample (0, i) >= 0.0f)
                        ++crossings;
                f.stop();

                say ("| " + config.name + " | " + juce::String (crossings) + " Hz | " + ms (median (perBlock)) + " ms ("
                     + ms (largest (perBlock)) + ") | " + juce::String (silentFirst) + " of 100 | "
                     + juce::String (silentAfter) + " of " + juce::String (blocks - 100) + " |");
            }
            say ("\nA block is 10 ms. The transport stopped by itself " + juce::String (stopsSeen)
                 + " times in all (#101); the blocks around each stop are left out.");
        }
    }

    //==============================================================================
    namespace
    {
        constexpr double coldClipSeconds = 1.0;
        constexpr int coldTracks = 8;
        constexpr double blockMs = 1000.0 * block / sampleRate;

        /** Every other clip starts this far into its file. Tracktion keeps the first second of a
            file it has a reader for in memory, from a thread of its own, so a clip from a file's
            start finds its first pages there; one from further in is the first to touch them. A
            file shorter than this is silent in such a clip. */
        constexpr double coldOffsetSeconds = 2.0;

        juce::var coldClip (int index, double start, const juce::File& file)
        {
            auto* args = new juce::DynamicObject();
            args->setProperty ("id", "c" + juce::String (index));
            args->setProperty ("trackId", "t" + juce::String (index % coldTracks));
            args->setProperty ("start", start);
            args->setProperty ("length", coldClipSeconds);
            args->setProperty ("offset", (index / coldTracks) % 2 == 1 ? coldOffsetSeconds : 0.0);
            args->setProperty ("gainDb", -12.0);
            args->setProperty ("fadeIn", 0.0);
            args->setProperty ("fadeOut", 0.01);
            args->setProperty ("fadeInCurve", 0.0);
            args->setProperty ("fadeOutCurve", 0.0);
            args->setProperty ("sampleHash", juce::String::repeatedString ("e", 64));
            args->setProperty ("file", file.getFullPathName());
            auto* command = new juce::DynamicObject();
            command->setProperty ("type", "clipAdd");
            command->setProperty ("args", juce::var (args));
            return juce::var (command);
        }

        /** What playing `blocks` blocks at real time found. */
        struct ColdBlocks
        {
            std::vector<double> ms; ///< how long each block took on the audio thread
            std::vector<bool> missed; ///< whether a clip's read missed the file cache in it
            int stops = 0; ///< times the transport stopped by itself (#101)

            int slow() const
            {
                return static_cast<int> (std::count_if (ms.begin(), ms.end(), [] (double v) { return v > blockMs; }));
            }

            int missedIn (int from, int to) const
            {
                int n = 0;
                for (int b = std::max (0, from); b < std::min (to, static_cast<int> (missed.size())); ++b)
                    n += missed[static_cast<std::size_t> (b)] ? 1 : 0;
                return n;
            }
        };

        /** Plays `blocks` blocks, each on a thread of its own as a driver's would be, and each no
            sooner than a block's length after the one before it started, so the disk and Tracktion's
            file threads always have the time a sound card would give them. `before (block)` runs on
            this thread, the message thread, before each. Whatever holds this thread up, a slow
            `before` or a block that waited for the disk, makes the run longer: blocks are never
            played back to back to catch up, which would leave a file no time to arrive and count
            clips as late that a sound card would have played on time (#185, found in review). */
        ColdBlocks playCold (const Fixture& f, int blocks, const std::function<void (int)>& before)
        {
            ColdBlocks found;
            auto* d = f.device();
            if (d == nullptr)
                return found;
            auto& transport = f.host->getEdit().getTransport();
            auto& cache = f.host->getEdit().engine.getAudioFileManager().cache;
            cache.hasCacheMissed (true);
            for (int b = 0; b < blocks; ++b)
            {
                if (before != nullptr)
                    before (b);
                const auto next = juce::Time::getMillisecondCounterHiRes() + blockMs;
                double took = 0.0;
                std::thread audio (
                    [d, &took]
                    {
                        const auto t0 = juce::Time::getMillisecondCounterHiRes();
                        d->render (1);
                        took = juce::Time::getMillisecondCounterHiRes() - t0;
                    });
                audio.join();
                found.ms.push_back (took);
                found.missed.push_back (cache.hasCacheMissed (true));
                juce::MessageManager::getInstance()->runDispatchLoopUntil (1);
                if (! transport.isPlaying())
                {
                    ++found.stops;
                    transport.play (false);
                }
                // Sleeps wake late by up to a millisecond: sleep short of it, then give way until it is time.
                if (const auto wait = next - juce::Time::getMillisecondCounterHiRes(); wait >= 2.0)
                    juce::Thread::sleep (static_cast<int> (wait) - 1);
                while (juce::Time::getMillisecondCounterHiRes() < next)
                    std::this_thread::yield();
            }
            return found;
        }
    }

    int runColdFilesBench (const juce::File& folder, std::ostream& out, int maxFiles)
    {
        sayTo = &out;
        const struct Restore
        {
            Restore() = default;
            Restore (const Restore&) = delete;
            Restore& operator= (const Restore&) = delete;
            Restore (Restore&&) = delete;
            Restore& operator= (Restore&&) = delete;
            ~Restore() { sayTo = &std::cout; }
        } restore;

        say ("# Clips from files not read before\n");
        say (juce::SystemStats::getOperatingSystemName() + ", " + juce::SystemStats::getCpuModel() + ", "
             + juce::String (juce::SystemStats::getNumCpus()) + " CPUs\n");
        if (! folder.isDirectory())
        {
            say ("`" + folder.getFullPathName() + "` is not a folder.");
            return 2;
        }

        // By name only: nothing here opens a file before the engine does. Hidden files and folders are
        // left out, by their name too: macOS writes a "._name.wav" beside a file on a FAT or exFAT disk
        // to hold what the disk cannot, and they sort first, are not audio, and would be half the
        // files played (#185, found in review). So are a disk's own folders, such as ".Trashes".
        auto all = folder.findChildFiles (juce::File::findFiles | juce::File::ignoreHiddenFiles, true,
                                          "*.wav;*.aif;*.aiff;*.aifc;*.flac;*.ogg;*.mp3");
        all.removeIf (
            [&folder] (const juce::File& file)
            { return ("/" + file.getRelativePathFrom (folder).replaceCharacter ('\\', '/')).contains ("/."); });
        all.sort();
        juce::Array<juce::File> files;
        const auto use = std::min (all.size(), std::max (2, maxFiles));
        for (int i = 0; i < use; ++i)
            files.add (all[static_cast<int> (static_cast<juce::int64> (i) * all.size() / use)]);
        std::map<juce::String, int> kinds;
        for (const auto& file : files)
            ++kinds[file.getFileExtension().toLowerCase().trimCharactersAtStart (".")];
        juce::StringArray kindList;
        for (const auto& [kind, count] : kinds)
            kindList.add (juce::String (count) + " " + kind);
        say ("`" + folder.getFullPathName() + "`: " + juce::String (files.size()) + " of its "
             + juce::String (all.size()) + " audio files (" + kindList.joinIntoString (", ")
             + "), spread across the folder.\n");
        if (files.size() < 2 * coldTracks)
        {
            say ("Too few to measure: it needs at least " + juce::String (2 * coldTracks) + ".");
            return 2;
        }

        say ("Each file is played by one clip of " + juce::String (coldClipSeconds, 0)
             + " s, half of them from the "
               "file's start and half from "
             + juce::String (coldOffsetSeconds, 0)
             + " s in (silent if the file is shorter), on a simulated sound card at 44.1 kHz with 441-sample blocks "
               "(10 ms), driven a "
               "block at a time at real time, with the product's settings: one audio thread, proxies off. A block "
               "with a missed read is one in which a clip's read missed Tracktion's file cache, so the clip was "
               "silent for it, and comes in over the 10 ms after (#185). A block over 10 ms is one the audio thread "
               "did not finish in time, most likely waiting for the disk: a real sound card would have dropped "
               "out.\n");

        const TempFolder temp;
        const ScopedSilentLog silent;
        Fixture f (temp.folder);
        pumpUntil ([&] { return f.host->isSettled(); }, settleWaitMs);
        auto& transport = f.host->getEdit().getTransport();
        const auto half = files.size() / 2;
        const auto tracks = [&]
        {
            juce::Array<juce::var> commandList;
            auto* args = new juce::DynamicObject();
            args->setProperty ("reason", "bench");
            auto* reset = new juce::DynamicObject();
            reset->setProperty ("type", "engineReset");
            reset->setProperty ("args", juce::var (args));
            commandList.add (juce::var (reset));
            for (int t = 0; t < coldTracks; ++t)
                commandList.add (trackAddCommand (t));
            return commandList;
        };
        const auto refused = [] (const juce::var& answer)
        { return static_cast<bool> (answer["ok"]) ? juce::String() : juce::JSON::toString (answer, true); };
        // Asked after the engine has made the file's clip, so that the engine is first to open it. A
        // file it cannot read makes a clip that is silent and never misses a read: it must not pass for
        // a file that was played.
        auto& engine = f.host->getEdit().engine;
        const auto readable = [&engine] (const juce::File& file) { return te::AudioFile (engine, file).isValid(); };
        const auto sayRead = [&folder] (int of, const juce::StringArray& unread)
        {
            juce::String text = "The engine could read " + juce::String (of - unread.size()) + " of these "
                                + juce::String (of) + " files.";
            if (! unread.isEmpty())
            {
                juce::StringArray shown;
                for (int i = 0; i < std::min (5, unread.size()); ++i)
                    shown.add ("`" + unread[i] + "`");
                text +=
                    " **It could not read " + shown.joinIntoString (", ")
                    + (unread.size() > shown.size() ? " and " + juce::String (unread.size() - shown.size()) + " more"
                                                    : juce::String())
                    + "**: their clips are silent, and nothing above counts them.";
            }
            say ("\n" + text);
        };

        // Opened, and played at once: every clip is made in one batch, as opening a project does,
        // and play is pressed with nothing in between. A new file starts every eighth of a second.
        {
            auto build = tracks();
            for (int i = 0; i < half; ++i)
            {
                const int row = i / coldTracks, track = i % coldTracks;
                build.add (coldClip (i, (row + static_cast<double> (track) / coldTracks) * coldClipSeconds, files[i]));
            }
            const auto t0 = juce::Time::getMillisecondCounterHiRes();
            const auto problem = refused (f.batch (juce::var (build)));
            const auto made = juce::Time::getMillisecondCounterHiRes() - t0;
            if (problem.isNotEmpty())
            {
                say ("The engine refused the clips: " + problem);
                return 2;
            }
            juce::StringArray unread;
            for (int i = 0; i < half; ++i)
                if (! readable (files[i]))
                    unread.add (files[i].getRelativePathFrom (folder));
            const int rows = (half - 1) / coldTracks + 1;
            const auto seconds = (rows + 1) * coldClipSeconds;
            const auto blocks = static_cast<int> (seconds * 1000.0 / blockMs);
            transport.setPosition (te::TimePosition());
            transport.play (false);
            const auto found = playCold (f, blocks, nullptr);
            f.stop();

            int lastMissed = -1;
            for (int b = 0; b < static_cast<int> (found.missed.size()); ++b)
                if (found.missed[static_cast<std::size_t> (b)])
                    lastMissed = b;
            say ("## Opened, and played at once\n");
            say ("| Clips | Made in | Blocks | With a missed read: first second | After | Last one at | Per block: "
                 "median "
                 "(longest) | Blocks over 10 ms |");
            say ("| --- | --- | --- | --- | --- | --- | --- | --- |");
            say ("| " + juce::String (half) + " | " + ms (made) + " ms | " + juce::String (blocks) + " | "
                 + juce::String (found.missedIn (0, 100)) + " | " + juce::String (found.missedIn (100, blocks)) + " | "
                 + (lastMissed < 0 ? juce::String ("none") : juce::String (lastMissed * blockMs / 1000.0, 2) + " s")
                 + " | " + ms (median (found.ms)) + " ms (" + ms (largest (found.ms)) + ") | "
                 + juce::String (found.slow()) + " |");
            sayRead (half, unread);
            say ("\nThe transport stopped by itself " + juce::String (found.stops) + " times (#101).\n");
        }

        // Added under the playhead while playing, four a second, as a person dropping samples on
        // the timeline or another member's edits arriving would.
        {
            if (const auto problem = refused (f.batch (juce::var (tracks()))); problem.isNotEmpty())
            {
                say ("The engine refused the tracks: " + problem);
                return 2;
            }
            f.projection->finishFades();
            transport.setPosition (te::TimePosition());
            transport.play (false);
            constexpr int every = 25, settle = 50;
            const auto adds = files.size() - half;
            const auto blocks = settle + adds * every + 100;
            std::vector<double> batchMs;
            juce::String problem;
            juce::StringArray unread;
            const auto found =
                playCold (f, blocks,
                          [&] (int b)
                          {
                              const auto k = (b - settle) / every;
                              if (b < settle || (b - settle) % every != 0 || k >= adds)
                                  return;
                              juce::Array<juce::var> add;
                              add.add (coldClip (half + k, transport.getPosition().inSeconds() - 0.1, files[half + k]));
                              const auto t0 = juce::Time::getMillisecondCounterHiRes();
                              const auto answer = refused (f.batch (juce::var (add)));
                              batchMs.push_back (juce::Time::getMillisecondCounterHiRes() - t0);
                              if (answer.isNotEmpty() && problem.isEmpty())
                                  problem = answer;
                              if (! readable (files[half + k]))
                                  unread.add (files[half + k].getRelativePathFrom (folder));
                          });
            f.stop();
            if (problem.isNotEmpty())
            {
                say ("The engine refused a clip: " + problem);
                return 2;
            }

            // A clip added under the playhead is silent for the look-ahead, 30 ms at the least, before
            // it comes in (docs/realtime.md, "Fades on edits"): a read that misses in the three blocks
            // after it was added is not heard. One that misses later is the clip heard late.
            constexpr int lookaheadBlocks = 3;
            int late = 0;
            for (int k = 0; k < adds; ++k)
                late += found.missedIn (settle + k * every + lookaheadBlocks, settle + (k + 1) * every) > 0 ? 1 : 0;
            say ("## Added under the playhead while playing, four a second\n");
            say ("A clip added under the playhead is silent for the engine's look-ahead, 30 ms at the least, and then "
                 "comes in over 10 ms, so a read that misses in the first 30 ms is not heard. A clip heard late is one "
                 "whose reads still missed after that.\n");
            say ("| Clips | Each made in: median (longest) | Blocks | With a missed read | Clips heard late | Per "
                 "block: median (longest) | Blocks over 10 ms |");
            say ("| --- | --- | --- | --- | --- | --- | --- |");
            say ("| " + juce::String (adds) + " | " + ms (median (batchMs)) + " ms (" + ms (largest (batchMs)) + ") | "
                 + juce::String (blocks) + " | " + juce::String (found.missedIn (0, blocks)) + " | "
                 + juce::String (late) + " | " + ms (median (found.ms)) + " ms (" + ms (largest (found.ms)) + ") | "
                 + juce::String (found.slow()) + " |");
            sayRead (adds, unread);
            say ("\nThe transport stopped by itself " + juce::String (found.stops)
                 + " times (#101). Making a clip reads its file's header on the interface's thread, so a long \"made "
                   "in\" is the interface held up, not the sound.");
        }
        return 0;
    }

    int runEngineBench()
    {
        return runEngineBench (std::cout);
    }

    int runEngineBench (std::ostream& out)
    {
        sayTo = &out;
        const struct Restore
        {
            Restore() = default;
            Restore (const Restore&) = delete;
            Restore& operator= (const Restore&) = delete;
            Restore (Restore&&) = delete;
            Restore& operator= (Restore&&) = delete;
            ~Restore() { sayTo = &std::cout; }
        } restore;
        const TempFolder temp;
        const ScopedSilentLog silent;
        say ("# Engine projection bench\n");
        say (juce::SystemStats::getOperatingSystemName() + ", " + juce::SystemStats::getCpuModel() + ", "
             + juce::String (juce::SystemStats::getNumCpus()) + " CPUs\n");
        benchRebuilds (temp.folder);
        benchFormats (temp.folder);
        return 0;
    }
}
