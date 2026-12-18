// CollabGod. Copyright (C) 2026 chadalon and contributors.
// SPDX-License-Identifier: GPL-3.0-or-later
//
// `CollabGod --audio-test`. No sound card: every device here is a SimulatedAudioDevice in the
// real juce::AudioDeviceManager and Tracktion DeviceManager, so the app's own code runs on the
// path a real device takes. Where the test calls the audio callback itself, it does so from a
// thread of its own, as a driver's audio thread would, never the message thread.

#include "AudioTests.h"

#include "AudioSettings.h"
#include "EngineHost.h"
#include "Log.h"
#include "SimulatedAudio.h"

#include <iostream>
#include <thread>

namespace te = tracktion;

namespace collabgod
{
    namespace
    {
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

        /** A folder of its own for each host's settings, deleted afterwards. */
        struct TempFolder
        {
            TempFolder() : folder (juce::File::createTempFile ("collabgod-audio-test")) { folder.createDirectory(); }
            ~TempFolder() { folder.deleteRecursively(); }
            juce::File folder;
        };

        /** Runs the message loop (timers, change messages) until `done` or `timeoutMs`. */
        bool pumpUntil (const std::function<bool()>& done, int timeoutMs = 5000)
        {
            const auto end = juce::Time::getMillisecondCounter() + (juce::uint32) timeoutMs;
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

        /** Calls the device's audio callback `blocks` times from a thread that plays the
            driver's audio thread. Returns how many blocks were rendered. */
        int renderOnAudioThread (SimulatedAudioDevice* device, int blocks)
        {
            if (device == nullptr)
                return 0;
            int rendered = 0;
            std::thread audio ([&] { rendered = device->render (blocks); });
            audio.join();
            return rendered;
        }

        struct Fixture
        {
            explicit Fixture (const juce::File& folder,
                              SimulatedAudioDeviceType::Clock clock = SimulatedAudioDeviceType::Clock::manual,
                              const juce::String& typeName = SimulatedAudioDeviceType::typeName, int defaultBlock = 441,
                              int threadsOverride = 0, const juce::String& otherTypeName = {}, bool pollOnTimer = true,
                              bool opensAtDefaultBlock = false,
                              double firstMidiListMaxMs = EngineHost::firstMidiListMaxMs)
            {
                const juce::StringArray names { "Simulated Output 1", "Simulated Output 2" };
                auto t = std::make_unique<SimulatedAudioDeviceType> (clock, names, typeName, defaultBlock);
                t->setOpensAtDefaultBlockSize (opensAtDefaultBlock);
                type = t.get();

                EngineHost::Options options;
                options.settingsFolder = folder;
                options.systemDevices = false;
                options.extraTypes.push_back (std::move (t));

                // A second type listing the same devices, as Windows Audio and its exclusive mode do.
                if (otherTypeName.isNotEmpty())
                {
                    auto o = std::make_unique<SimulatedAudioDeviceType> (clock, names, otherTypeName, defaultBlock);
                    other = o.get();
                    options.extraTypes.push_back (std::move (o));
                }
                options.audioThreadsOverride = threadsOverride;
                options.watchForStalls = clock == SimulatedAudioDeviceType::Clock::realTime;
                options.pollOnTimer = pollOnTimer;
                options.firstMidiListMaxMs = firstMidiListMaxMs;
                host = std::make_unique<EngineHost> (std::move (options));
            }

            SimulatedAudioDevice* openDevice() const
            {
                if (auto* d = host->getDeviceManager().getCurrentAudioDevice())
                    return type->findOpenDevice (d->getName());
                return nullptr;
            }

            bool settle (int timeoutMs = 6000)
            {
                return pumpUntil ([this] { return host->isSettled(); }, timeoutMs);
            }

            SimulatedAudioDeviceType* type = nullptr; // owned by the device manager
            SimulatedAudioDeviceType* other = nullptr; // likewise; only with otherTypeName
            std::unique_ptr<EngineHost> host;
        };

        //==============================================================================
        void testSettings (Results& r)
        {
            AudioChoice c { "Windows Audio", "Focusrite USB", 48000.0, 256, 2 };
            const auto xml = c.toXml();
            r.expect (AudioChoice::fromXml (xml.get()) == c, "a choice survives XML");

            juce::XmlElement bad ("AUDIO_OUTPUT");
            bad.setAttribute ("sampleRate", -5.0);
            bad.setAttribute ("bufferSize", -1);
            bad.setAttribute ("audioThreads", -3);
            const auto read = AudioChoice::fromXml (&bad);
            r.expect (juce::exactlyEqual (read.sampleRate, 0.0) && read.bufferSize == 0 && read.audioThreads == 0,
                      "negative numbers in the settings file read as defaults");
            r.expect (AudioChoice::fromXml (nullptr) == AudioChoice {}, "no settings means every default");

            const auto setup = c.toDeviceSetupXml();
            r.expect (setup->getStringAttribute ("audioInputDeviceName").isEmpty()
                          && setup->getStringAttribute ("audioDeviceInChans") == "0",
                      "the device setup names no input device and no input channels");
            r.expect (setup->getStringAttribute ("audioOutputDeviceName") == "Focusrite USB"
                          && setup->getIntAttribute ("audioDeviceBufferSize") == 256,
                      "the device setup names the output and its block size");
            r.expect (
                ! AudioChoice { "CoreAudio", "MacBook Pro Speakers", 0.0, 0, 0 }.toDeviceSetupXml()->hasAttribute (
                    "audioDeviceRate"),
                "an unchosen rate is left to the device");

            r.expect (defaultAudioThreads (4) == 1 && defaultAudioThreads (32) == 1,
                      "one audio thread by default until #113");
            r.expect (defaultBlockSize ({ 32, 64, 128, 448, 960 }, 44100.0, 32) == 448,
                      "the default block: the smallest of 10 ms or more");
            r.expect (defaultBlockSize ({ 64, 128, 256, 512, 1024 }, 44100.0, 256) == 512
                          && defaultBlockSize ({ 64, 128, 256, 512, 1024 }, 48000.0, 256) == 512,
                      "the default block: 512 samples at 44.1 and 48 kHz from a driver offering powers of two");
            r.expect (defaultBlockSize ({ 64, 441, 480 }, 44100.0, 64) == 441
                          && defaultBlockSize ({ 64, 441, 480 }, 48000.0, 64) == 480,
                      "the default block: exactly 10 ms where the driver offers it");
            r.expect (defaultBlockSize ({ 64, 128, 512, 1024 }, 48000.0, 1024) == 1024
                          && defaultBlockSize ({ 64, 128, 512 }, 44100.0, 441) == 441,
                      "the default block: the driver's default when it is 10 ms or more already");
            r.expect (defaultBlockSize ({ 32, 64, 128 }, 48000.0, 32) == 128,
                      "the default block: the largest when none is 10 ms");
            r.expect (defaultBlockSize ({ 32, 64 }, 48000.0, 128) == 128,
                      "the default block: never smaller than the driver's default");
            r.expect (defaultBlockSize ({}, 48000.0, 96) == 96,
                      "the default block: the current size when the device lists none");

            TempFolder temp;
            {
                SettingsFile file (temp.folder);
                r.expect (file.audioChoice() == AudioChoice {}, "a new settings file chooses nothing");
                file.setAudioChoice (c);
            }
            r.expect (SettingsFile (temp.folder).audioChoice() == c, "the settings file remembers the choice at once");
        }

        void testOutputsOnly (Results& r)
        {
            const ScopedSilentLog silent;
            TempFolder temp;
            Fixture f (temp.folder);

            auto* device = f.openDevice();
            r.expect (device != nullptr, "with nothing chosen, the default output opens");
            if (device == nullptr)
                return;

            r.expect (device->getName() == "Simulated Output 1", "the default is the type's default device");
            r.expect (! device->inputDeviceWasRequested() && device->getActiveInputChannels().isZero(),
                      "no input is opened, so macOS would not ask for the microphone");
            r.expect (device->getActiveOutputChannels().countNumberOfSetBits() == 2, "both outputs are opened");
            r.expect (f.type->numOpenDevices() == 1, "one device is open");

            // Tracktion makes its own list of inputs and outputs from the card's channels, after
            // the device opens. The simulated card has two inputs; an input in that list is fed on
            // the audio thread every block, under locks (docs/realtime.md, #27).
            auto& engineDevices = f.host->getEngine().getDeviceManager();
            r.expect (pumpUntil ([&] { return engineDevices.getNumWaveOutDevices() > 0; }),
                      "the engine has an output to play through");
            r.expect (engineDevices.getNumWaveOutDevices() == 1 && engineDevices.getWaveOutDevice (0) != nullptr
                          && engineDevices.getWaveOutDevice (0)->isEnabled()
                          && engineDevices.getWaveOutDevice (0)->getChannels().getNumChannels() == 2,
                      "one stereo output, enabled");
            r.expect (engineDevices.getWaveInputDevices().empty(),
                      "the engine lists no audio inputs, though the card has two: "
                          + juce::String (static_cast<int> (engineDevices.getWaveInputDevices().size())));

            const auto s = f.host->status();
            r.expect (s.state == AudioState::open && s.type == SimulatedAudioDeviceType::typeName && s.bufferSize == 441
                          && juce::exactlyEqual (s.sampleRate, 44100.0),
                      "the status shows the open device: " + toString (s.state) + " " + s.device);
            r.expect (s.sampleRates.size() == 3 && s.bufferSizes.contains (256),
                      "the status lists the device's rates and block sizes");
        }

        void testChooseAndRemember (Results& r)
        {
            const ScopedSilentLog silent;
            TempFolder temp;
            const AudioChoice wanted { SimulatedAudioDeviceType::typeName, "Simulated Output 2", 48000.0, 256, 1 };

            {
                Fixture f (temp.folder);
                const auto s = f.host->choose (wanted);
                r.expect (s.state == AudioState::open && s.device == "Simulated Output 2",
                          "choosing a device opens it: " + s.message);
                r.expect (juce::exactlyEqual (s.sampleRate, 48000.0) && s.bufferSize == 256,
                          "at the chosen rate and block size");
                r.expect (s.chosen == wanted, "and remembers it");
                r.expect (f.type->numOpenDevices() == 1, "the old device was closed");
                auto* device = f.openDevice();
                r.expect (device != nullptr && ! device->inputDeviceWasRequested(),
                          "a chosen device is opened with outputs only too");
            }

            r.expect (SettingsFile (temp.folder).audioChoice() == wanted, "the choice is in the settings file");
            // On Windows and macOS file names are not case-sensitive: Tracktion's Settings.xml
            // once overwrote the app's settings.xml.
            juce::StringArray files;
            for (const auto& file : temp.folder.findChildFiles (juce::File::findFiles, false))
                files.add (file.getFileName());
            r.expect (files == juce::StringArray { "settings.xml" },
                      "the engine's settings are kept apart from the app's: " + files.joinIntoString (", "));
            r.expect (temp.folder.getChildFile ("Engine").isDirectory(), "in a folder of their own");

            {
                Fixture f (temp.folder);
                const auto s = f.host->status();
                r.expect (s.state == AudioState::open && s.device == "Simulated Output 2"
                              && juce::exactlyEqual (s.sampleRate, 48000.0) && s.bufferSize == 256,
                          "the next start opens the remembered device, rate and block size: " + s.device + " "
                              + juce::String (s.sampleRate) + " " + juce::String (s.bufferSize));

                const auto missing = f.host->choose ({ "Nope", "", 0.0, 0, 0 });
                r.expect (missing.message.contains ("Nope") && missing.device == "Simulated Output 2"
                              && missing.chosen == wanted,
                          "a driver type that does not exist is refused, and nothing changes: " + missing.message);

                const auto unplugged =
                    f.host->choose ({ SimulatedAudioDeviceType::typeName, "Simulated Output 9", 0.0, 0, 0 });
                r.expect (unplugged.message.contains ("not connected") && unplugged.device == "Simulated Output 2"
                              && unplugged.chosen == wanted,
                          "a device that is not there is refused, and nothing changes: " + unplugged.message);
                r.expect (SettingsFile (temp.folder).audioChoice() == wanted, "a refused choice is not remembered");

                const auto byType = f.host->choose ({ SimulatedAudioDeviceType::typeName, "", 0.0, 0, 0 });
                r.expect (byType.state == AudioState::open && byType.device == "Simulated Output 1"
                              && byType.bufferSize == 441,
                          "a type with no device chosen opens its default device at its own block size");
            }
        }

        void testSoundAfterSettling (Results& r)
        {
            const ScopedSilentLog silent;
            TempFolder temp;
            Fixture f (temp.folder);
            auto& engine = f.host->getEngine();
            auto& edit = f.host->getEdit();

            bool ran = false;
            f.host->whenSettled ([&] { ran = true; });
            r.expect (! f.host->isSettled() && ! ran, "nothing waiting on the engine runs before it has settled");

            // A tone on one track, through the edit's normal output to the open device.
            engine.getPluginManager().createBuiltInType<te::ToneGeneratorPlugin>();
            edit.ensureNumberOfAudioTracks (1);
            auto* track = te::getAudioTracks (edit)[0];
            auto plugin = edit.getPluginCache().createNewPlugin (te::ToneGeneratorPlugin::xmlTypeName, {});
            track->pluginList.insertPlugin (plugin, 0, nullptr);
            if (auto* tone = dynamic_cast<te::ToneGeneratorPlugin*> (plugin.get()))
                tone->levelParam->setParameter (0.2f, juce::sendNotificationSync);

            r.expect (f.settle(), "the engine settles within 6 s");
            r.expect (ran, "what was waiting runs once it has");
            r.expect (f.host->firstMidiListApplied(),
                      "after Tracktion's first MIDI device list, which the app sees through its settings (#192)");

            bool ranAfter = false;
            f.host->whenSettled ([&] { ranAfter = true; });
            r.expect (ranAfter, "once settled, it runs at once");

            r.expect (f.host->status().settled, "the status says it has settled");

            auto* device = f.openDevice();
            edit.getTransport().play (false);
            pumpFor (200);
            if (device != nullptr)
                device->resetOutputPeak();
            const auto rendered = renderOnAudioThread (device, 200);
            r.expect (rendered == 200, "the audio callback runs block by block: " + juce::String (rendered));
            r.expect (device != nullptr && device->outputPeak() > 0.01f,
                      "sound reaches the device: peak "
                          + juce::String (device != nullptr ? device->outputPeak() : 0.0f));
            // Rendering faster than real time, a block is late only if the machine preempted it.
            r.expect (f.host->lateCallbacks() < 20, "almost no late callbacks rendering faster than real time: "
                                                        + juce::String (f.host->lateCallbacks()) + " of 200");
            edit.getTransport().stop (false, false);
        }

        /** Sleeps through its block when told to, as a slow plugin would. */
        struct SlowCallback final : juce::AudioIODeviceCallback
        {
            void audioDeviceIOCallbackWithContext (const float* const*, int, float* const* outputs, int numOutputs,
                                                   int numSamples, const juce::AudioIODeviceCallbackContext&) override
            {
                for (int i = 0; i < numOutputs; ++i)
                    if (outputs[i] != nullptr)
                        juce::FloatVectorOperations::clear (outputs[i], numSamples);
                if (slow.load())
                    juce::Thread::sleep (25); // a block of 441 at 44.1 kHz is 10 ms
            }
            void audioDeviceAboutToStart (juce::AudioIODevice*) override {}
            void audioDeviceStopped() override {}
            std::atomic<bool> slow { false };
        };

        void testLateCallbacks (Results& r)
        {
            const ScopedSilentLog silent;
            TempFolder temp;
            Fixture f (temp.folder);
            SlowCallback slow;
            f.host->getDeviceManager().addAudioCallback (&slow);

            auto* device = f.openDevice();
            renderOnAudioThread (device, 200);
            const auto fast = f.host->lateCallbacks();
            // Not zero on a loaded machine (a CI runner, other tests): a preempted block is late.
            r.expect (fast < 20,
                      "blocks that take less than their length are not late: " + juce::String (fast) + " of 200");

            slow.slow = true;
            renderOnAudioThread (device, 4);
            slow.slow = false;
            const auto late = f.host->lateCallbacks() - fast;
            r.expect (late == 4, "four blocks that took longer than their length count as four late callbacks: "
                                     + juce::String (late)
                                     + " (the timer sees the whole callback; see EngineHost::CallbackTimer)");
            r.expect (f.host->status().lateCallbacks == f.host->lateCallbacks(), "the status shows them");
            r.expect (f.host->status().deviceDropouts == -1, "a device with no dropout counter says so");

            f.host->getDeviceManager().removeAudioCallback (&slow);
        }

        void testAudioThreads (Results& r)
        {
            const ScopedSilentLog silent;
            const auto cpus = juce::jmax (1, juce::SystemStats::getNumCpus());

            TempFolder temp;
            {
                Fixture f (temp.folder);
                r.expect (f.host->status().audioThreads == 1, "one audio thread by default");
                r.expect (f.host->getEngine().getEngineBehaviour().getNumberOfCPUsToUseForAudio() == 1,
                          "and Tracktion is told so");

                auto c = f.host->status().chosen;
                c.audioThreads = 2;
                const auto s = f.host->choose (c);
                r.expect (s.audioThreads == juce::jmin (2, cpus)
                              && f.host->getEngine().getEngineBehaviour().getNumberOfCPUsToUseForAudio()
                                     == s.audioThreads,
                          "the number of audio threads is a setting: " + juce::String (s.audioThreads));

                c.audioThreads = 10000;
                r.expect (f.host->choose (c).audioThreads == cpus, "no more than the machine has");
            }

            r.expect (SettingsFile (temp.folder).audioChoice().audioThreads == 10000,
                      "the chosen number is remembered as chosen");

            Fixture f (temp.folder, SimulatedAudioDeviceType::Clock::manual, SimulatedAudioDeviceType::typeName, 441,
                       1);
            r.expect (f.host->status().audioThreads == 1, "--audio-threads overrides it");
            r.expect (SettingsFile (temp.folder).audioChoice().audioThreads == 10000,
                      "without changing what is remembered");
        }

        /** With no block size chosen, a device opens at 10 ms or more, under every driver type; a
            size the person chose is kept, smaller ones included (#183). */
        void testDefaultBlockSize (Results& r)
        {
            const ScopedSilentLog silent;
            const juce::String type = SimulatedAudioDeviceType::typeName;
            TempFolder temp;
            {
                // Stands in for an ASIO driver whose default is 256 samples, or Windows Audio's
                // exclusive mode, which opens at a few ms.
                Fixture f (temp.folder, SimulatedAudioDeviceType::Clock::manual, type, 64);

                auto s = f.host->status();
                r.expect (s.state == AudioState::open && s.bufferSize == 441,
                          "with no block size chosen, the device opens at the smallest of 10 ms or more, not its "
                          "default of 64: "
                              + juce::String (s.bufferSize));
                if (auto* device = f.openDevice())
                    r.expect (device->getCurrentBufferSizeSamples() == 441, "the device itself is at that size");

                s = f.host->choose ({ type, "Simulated Output 2", 48000.0, 0, 0 });
                r.expect (s.bufferSize == 480, "at 48 kHz, 10 ms is 480 samples: " + juce::String (s.bufferSize));

                s = f.host->choose ({ type, "Simulated Output 2", 44100.0, 128, 0 });
                r.expect (s.state == AudioState::open && s.bufferSize == 128,
                          "a smaller block size the person chose is kept: " + juce::String (s.bufferSize));
                r.expect (SettingsFile (temp.folder).audioChoice().bufferSize == 128, "and remembered");
            }
            {
                Fixture f (temp.folder, SimulatedAudioDeviceType::Clock::manual, type, 64);
                auto s = f.host->status();
                r.expect (s.state == AudioState::open && s.device == "Simulated Output 2" && s.bufferSize == 128,
                          "the next start opens it at the chosen size, not the default: "
                              + juce::String (s.bufferSize));

                s = f.host->choose ({ type, "Simulated Output 2", 44100.0, 0, 0 });
                r.expect (s.bufferSize == 441,
                          "back to the default, it is 10 ms or more again: " + juce::String (s.bufferSize));
                r.expect (s.chosen.bufferSize == 0 && SettingsFile (temp.folder).audioChoice().bufferSize == 0,
                          "and the default is what is remembered, not the size it opened at");
            }
            {
                TempFolder other;
                Fixture f (other.folder, SimulatedAudioDeviceType::Clock::manual, type, 1024);
                const auto s = f.host->status();
                r.expect (s.bufferSize == 1024, "a driver whose default is over 10 ms already opens at its default: "
                                                    + juce::String (s.bufferSize));
            }
            {
                // A size chosen for one device is not carried over to the fallback, which gets the
                // default; the chosen device gets its chosen size back when it returns.
                TempFolder other;
                Fixture f (other.folder, SimulatedAudioDeviceType::Clock::manual, type, 64);
                f.host->choose ({ type, "Simulated Output 2", 44100.0, 128, 0 });
                f.type->unplug ("Simulated Output 2");
                r.expect (pumpUntil ([&] { return f.host->status().state == AudioState::fallback; }),
                          "with the chosen device unplugged, it falls back");
                // JUCE moves to another output on its own; the app sees it when the change message arrives.
                pumpFor (200);
                auto s = f.host->status();
                const auto tenMs = static_cast<int> (std::ceil (s.sampleRate * minimumDefaultBlockMs / 1000.0));
                r.expect (s.device == "Simulated Output 1" && s.sampleRate > 0.0 && s.bufferSize >= tenMs,
                          "the fallback opens at the default of 10 ms or more, not the 128 chosen for the other: "
                              + s.device + " " + juce::String (s.bufferSize) + " at " + juce::String (s.sampleRate));

                f.type->plugIn ("Simulated Output 2");
                r.expect (pumpUntil ([&] { return f.host->status().state == AudioState::open; }),
                          "the chosen device comes back");
                s = f.host->status();
                r.expect (s.device == "Simulated Output 2" && s.bufferSize == 128,
                          "at its chosen size: " + s.device + " " + juce::String (s.bufferSize));
            }
            {
                TempFolder other;
                Fixture f (other.folder, SimulatedAudioDeviceType::Clock::manual, "Simulated (Exclusive Mode)", 64);
                auto s = f.host->status();
                r.expect (s.state == AudioState::open && s.bufferSize == 441,
                          "exclusive mode opens at 10 ms or more too: " + juce::String (s.bufferSize));

                s = f.host->choose ({ "Simulated (Exclusive Mode)", "Simulated Output 2", 44100.0, 128, 0 });
                r.expect (s.bufferSize == 128,
                          "a block size chosen in exclusive mode is kept: " + juce::String (s.bufferSize));
            }
        }

        void testSameDeviceOtherType (Results& r)
        {
            const ScopedSilentLog silent;
            TempFolder temp;
            // Windows Audio and its exclusive mode list the same devices by the same names.
            const juce::String shared = SimulatedAudioDeviceType::typeName, exclusive = "Simulated (Exclusive Mode)";
            Fixture f (temp.folder, SimulatedAudioDeviceType::Clock::manual, shared, 441, 0, exclusive);

            auto openType = [&f]
            {
                auto* d = f.host->getDeviceManager().getCurrentAudioDevice();
                return d != nullptr ? d->getTypeName() : juce::String ("nothing");
            };

            auto s = f.host->choose ({ shared, "Simulated Output 1", 44100.0, 441, 0 });
            r.expect (s.state == AudioState::open && openType() == shared,
                      "the device opens under the first type: " + openType());
            r.expect (f.settle(), "and settles");

            // Same name, rate and block size: JUCE alone keeps the first type's device open.
            s = f.host->choose ({ exclusive, "Simulated Output 1", 44100.0, 441, 0 });
            r.expect (! f.host->isSettled(), "a new type is a new device: settling starts again");
            r.expect (s.state == AudioState::open && s.type == exclusive && openType() == exclusive,
                      "choosing the same device under another type opens it under that type: " + openType());
            r.expect (f.other->findOpenDevice ("Simulated Output 1") != nullptr
                          && f.type->findOpenDevice ("Simulated Output 1") == nullptr,
                      "and closes the first type's");

            s = f.host->choose ({ shared, "Simulated Output 1", 0.0, 0, 0 });
            r.expect (s.state == AudioState::open && openType() == shared, "and back again: " + openType());
        }

        void testRemovalAndReconnection (Results& r)
        {
            const ScopedSilentLog silent;
            const ScopedLogCapture captured;
            TempFolder temp;
            Fixture f (temp.folder);
            const AudioChoice wanted { SimulatedAudioDeviceType::typeName, "Simulated Output 2", 48000.0, 256, 0 };
            f.host->choose (wanted);
            r.expect (f.settle(), "settled before the device is pulled out");

            int changes = 0;
            f.host->onStatusChanged = [&] (const AudioStatus&) { ++changes; };

            // Pulled out while it is in use.
            renderOnAudioThread (f.openDevice(), 10);
            f.type->unplug ("Simulated Output 2");
            // JUCE closes the device as soon as its driver says the list changed, so it is gone now.
            r.expect (f.type->findOpenDevice ("Simulated Output 2") == nullptr, "an unplugged device is closed");
            r.expect (! f.host->isSettled(), "nothing may start playback on a device that has just changed");

            r.expect (pumpUntil ([&] { return f.host->status().state == AudioState::fallback && changes > 0; }),
                      "the app notices it is gone, falls back and says so: " + toString (f.host->status().state));
            auto s = f.host->status();
            r.expect (s.device == "Simulated Output 1" && s.chosen == wanted,
                      "to another output, keeping the choice: " + s.device);
            r.expect (s.message.contains ("Simulated Output 2"), "and says why: " + s.message);
            int saidSo = 0;
            for (const auto& line : captured.lines())
                saidSo += line == s.message ? 1 : 0;
            r.expect (saidSo == 1,
                      "and the log says so, once, though JUCE moved the output on its own, as on CoreAudio: "
                          + juce::String (saidSo) + " times");
            r.expect (SettingsFile (temp.folder).audioChoice() == wanted,
                      "the remembered choice is not overwritten by the fallback");
            r.expect (f.type->numOpenDevices() == 1, "only the fallback is open");
            r.expect (renderOnAudioThread (f.openDevice(), 10) == 10, "the fallback plays");
            auto* fallbackDevice = f.openDevice();
            r.expect (fallbackDevice != nullptr && ! fallbackDevice->inputDeviceWasRequested(),
                      "the fallback is opened with outputs only");
            r.expect (! f.host->isSettled(), "playback waits for the engine to settle on the new device");
            r.expect (f.settle(), "and it settles");

            // Plugged in again.
            f.type->plugIn ("Simulated Output 2");
            r.expect (pumpUntil ([&] { return f.host->status().state == AudioState::open; }),
                      "the chosen device is opened again when it comes back");
            s = f.host->status();
            r.expect (s.device == "Simulated Output 2" && juce::exactlyEqual (s.sampleRate, 48000.0)
                          && s.bufferSize == 256,
                      "at the chosen rate and block size: " + s.device + " " + juce::String (s.sampleRate) + " "
                          + juce::String (s.bufferSize));
            r.expect (s.message.isEmpty(), "with nothing to complain about: " + s.message);
            r.expect (renderOnAudioThread (f.openDevice(), 10) == 10, "and it plays");
            r.expect (f.settle(), "and settles again");

            // Every device gone, then one back.
            f.type->unplug ("Simulated Output 2");
            f.type->unplug ("Simulated Output 1");
            r.expect (pumpUntil ([&] { return f.host->status().state == AudioState::none; }),
                      "with no device at all, nothing is open");
            r.expect (f.type->numOpenDevices() == 0, "and no device is left open");
            r.expect (! f.host->isSettled(), "and nothing counts as settled");
            pumpFor (100);

            f.type->plugIn ("Simulated Output 1");
            r.expect (pumpUntil ([&] { return f.host->status().state == AudioState::fallback; }),
                      "a device that appears is used while the chosen one is missing: "
                          + toString (f.host->status().state));
            f.type->plugIn ("Simulated Output 2");
            r.expect (pumpUntil ([&] { return f.host->status().state == AudioState::open; })
                          && f.host->status().device == "Simulated Output 2",
                      "and the chosen one is back when it is");
            r.expect (f.type->numOpenDevices() == 1, "one device open at the end");
            f.host->onStatusChanged = nullptr;
        }

        /** Devices unplugged and plugged in again while a device's own thread calls back in real time. */
        void testRemovalWhilePlaying (Results& r)
        {
            const ScopedSilentLog silent;
            TempFolder temp;
            Fixture f (temp.folder, SimulatedAudioDeviceType::Clock::realTime);
            f.host->choose ({ SimulatedAudioDeviceType::typeName, "Simulated Output 2", 44100.0, 441, 0 });
            r.expect (f.settle(), "a real-time device settles");

            juce::Random random (27);
            for (int i = 0; i < 25; ++i)
            {
                const juce::String name = random.nextBool() ? "Simulated Output 1" : "Simulated Output 2";
                f.type->unplug (name);
                pumpFor (random.nextInt (40));
                f.type->plugIn (name);
                pumpFor (random.nextInt (40));
            }

            r.expect (pumpUntil ([&] { return f.host->status().state == AudioState::open; }),
                      "after 25 removals while playing, the chosen device is open: "
                          + toString (f.host->status().state));
            r.expect (f.type->numOpenDevices() == 1, "and only it");
            auto* device = f.openDevice();
            const auto blocks = device != nullptr ? device->blocksRendered() : 0;
            pumpFor (200);
            r.expect (device != nullptr && device->blocksRendered() > blocks, "and it is playing");
            r.expect (f.settle(), "and the engine settles");
        }

        /** A driver type with no devices is refused, not saved as if it had opened (JUCE would open the old type's default). */
        void testDriverTypeWithNoDevices (Results& r)
        {
            const ScopedSilentLog silent;
            TempFolder temp;
            Fixture f (temp.folder);
            f.host->getDeviceManager().addAudioDeviceType (std::make_unique<SimulatedAudioDeviceType> (
                SimulatedAudioDeviceType::Clock::manual, juce::StringArray(), "Empty Driver"));

            const auto s = f.host->choose ({ "Empty Driver", "", 0.0, 0, 0 });
            r.expect (s.message.contains ("has no output devices"),
                      "a driver type with no devices is refused: " + s.message);
            r.expect (s.state == AudioState::open && s.type == SimulatedAudioDeviceType::typeName
                          && s.device == "Simulated Output 1",
                      "and what was open stays open: " + s.type + " " + s.device);
            r.expect (s.chosen == AudioChoice {}, "the choice is unchanged");
            r.expect (SettingsFile (temp.folder).audioChoice() == AudioChoice {}, "and nothing is saved");

            // A type-only choice counts as open only under that type.
            f.host->choose ({ SimulatedAudioDeviceType::typeName, "", 0.0, 0, 0 });
            f.type->unplug ("Simulated Output 1");
            f.type->unplug ("Simulated Output 2");
            pumpFor (100);
            const auto gone = f.host->status();
            r.expect (gone.state != AudioState::open,
                      "a type-only choice whose type has no device left is not open: " + toString (gone.state));
        }

        /** Settling must not finish on a device it was not watching. JUCE replaces the
            device at once when a driver's list changes; the change message comes later. */
        void testSettlingSeesADeviceChangeBeforeItsMessage (Results& r)
        {
            const ScopedSilentLog silent;
            TempFolder temp;
            Fixture f (temp.folder, SimulatedAudioDeviceType::Clock::manual, SimulatedAudioDeviceType::typeName, 441, 0,
                       {}, false);

            // Poll without the message loop, so no change message can arrive in between.
            const auto pollFor = [&] (int ms)
            {
                for (const auto end = juce::Time::getMillisecondCounter() + (juce::uint32) ms;
                     juce::Time::getMillisecondCounter() < end;)
                {
                    juce::Thread::sleep (20);
                    f.host->poll();
                }
            };

            f.host->choose ({ SimulatedAudioDeviceType::typeName, "Simulated Output 1", 0.0, 0, 0 });
            bool ran = false;
            f.host->whenSettled ([&] { ran = true; });

            // Let every message through (Tracktion rebuilds its playback context on them) without
            // polling, so settling has not begun counting quiet. Then poll alone for most of the
            // 300 ms of quiet it needs.
            pumpFor (2000);
            pollFor (200);
            r.expect (! ran, "not settled yet: 200 ms of 300 ms of quiet");

            f.type->unplug ("Simulated Output 1"); // JUCE opens Output 2 now; its message is still queued
            pollFor (250);
            r.expect (! ran, "what waits for settling does not run on the device that just replaced the watched one");

            r.expect (pumpUntil (
                          [&]
                          {
                              f.host->poll();
                              return ran;
                          },
                          6000)
                          && f.host->status().device == "Simulated Output 2",
                      "it runs once the new device has settled");
        }

        /** Polls without the message loop, so nothing Tracktion does from a timer or a message,
            its first MIDI device list included, happens in between. */
        void pollAlone (EngineHost& host, int ms)
        {
            for (const auto end = juce::Time::getMillisecondCounter() + (juce::uint32) ms;
                 juce::Time::getMillisecondCounter() < end;)
            {
                juce::Thread::sleep (20);
                host.poll();
            }
        }

        /** Tracktion applies its first MIDI device list from a timer after the engine starts, and
            applying it stops a playing transport (#101). On a slow machine it came after settling
            had stopped waiting for it, and stopped tests that had started playing (#192). */
        void testSettlingWaitsForTheFirstMidiList (Results& r)
        {
            const ScopedSilentLog silent;
            TempFolder temp;
            Fixture f (temp.folder, SimulatedAudioDeviceType::Clock::manual, SimulatedAudioDeviceType::typeName, 441, 0,
                       {}, false);
            bool ran = false;
            f.host->whenSettled ([&] { ran = true; });

            // Past the old 1.5 s wait for it and the 3 s limit on settling, with the first list held
            // back: only the message loop runs Tracktion's timer.
            pollAlone (*f.host, 3500);
            r.expect (f.host->getEdit().getTransport().isPlayContextActive() && ! f.host->firstMidiListApplied(),
                      "the playback context is ready and the first MIDI device list has not been applied");
            r.expect (! ran && ! f.host->isSettled(), "the engine does not settle before the first MIDI device list");

            // By now the limit on settling has run out, so it must not settle in the poll that
            // sees the list, before what Tracktion does after it: only once it has been quiet.
            double seen = -1.0;
            r.expect (pumpUntil (
                          [&]
                          {
                              f.host->poll();
                              if (seen < 0.0 && f.host->firstMidiListApplied())
                                  seen = juce::Time::getMillisecondCounterHiRes();
                              return ran;
                          },
                          6000),
                      "it settles once the list is in");
            r.expect (seen >= 0.0, "and has seen it");
            const auto waited = juce::Time::getMillisecondCounterHiRes() - seen;
            r.expect (seen >= 0.0 && waited >= EngineHost::settleQuietMs - 20.0,
                      "after it was quiet: " + juce::String (juce::roundToInt (waited)) + " ms after the list");
        }

        /** If the first MIDI device list comes after settling stopped waiting for it, the engine
            has not settled after all until it is quiet again (#192). */
        void testLateFirstMidiListUnsettles (Results& r)
        {
            const ScopedSilentLog silent;
            TempFolder temp;
            Fixture f (temp.folder, SimulatedAudioDeviceType::Clock::manual, SimulatedAudioDeviceType::typeName, 441, 0,
                       {}, false, false, 200.0);

            // Settling stops waiting for the list after 200 ms here, and the list is held back.
            for (const auto end = juce::Time::getMillisecondCounter() + 3000u;
                 ! f.host->isSettled() && juce::Time::getMillisecondCounter() < end;)
                pollAlone (*f.host, 20);
            r.expect (f.host->isSettled() && ! f.host->firstMidiListApplied(),
                      "with a short wait, it settles before the first MIDI device list");

            r.expect (pumpUntil (
                          [&]
                          {
                              f.host->poll();
                              return f.host->firstMidiListApplied();
                          },
                          3000),
                      "the list is applied once the message loop runs");
            r.expect (! f.host->isSettled() && ! f.host->status().settled,
                      "a first list after settling makes the engine unsettled again");

            bool ran = false;
            f.host->whenSettled ([&] { ran = true; });
            r.expect (! ran, "and what starts playback waits again");

            const auto unsettled = juce::Time::getMillisecondCounterHiRes();
            r.expect (pumpUntil (
                          [&]
                          {
                              f.host->poll();
                              return ran;
                          },
                          6000),
                      "until it has settled again");
            const auto waited = juce::Time::getMillisecondCounterHiRes() - unsettled;
            r.expect (waited >= EngineHost::settleQuietMs - 20.0,
                      "after it was quiet: " + juce::String (juce::roundToInt (waited)) + " ms");
        }

        /** A device that lists the default block size but opens smaller is tried once, not reopened
            on every change message. */
        void testDefaultBlockSizeTriedOnce (Results& r)
        {
            const ScopedSilentLog silent;
            const ScopedLogCapture captured;
            TempFolder temp;
            Fixture f (temp.folder, SimulatedAudioDeviceType::Clock::manual, SimulatedAudioDeviceType::typeName, 64, 0,
                       {}, true, true);
            pumpFor (500);

            int tries = 0, refusals = 0;
            for (const auto& line : captured.lines())
            {
                tries += line.startsWith ("No block size chosen:") ? 1 : 0;
                refusals += line.startsWith ("The device did not take") ? 1 : 0;
            }
            r.expect (tries == 1, "the default block size is tried once: " + juce::String (tries) + " times");
            r.expect (refusals == 1, "and the log says the device did not take it");
            const auto s = f.host->status();
            r.expect (s.state == AudioState::open && s.bufferSize == 64,
                      "the device stays open as it is: " + juce::String (s.bufferSize));

            // Unplugged and back: a fresh opening may try again, once.
            f.type->unplug ("Simulated Output 1");
            pumpFor (100);
            f.type->plugIn ("Simulated Output 1");
            pumpFor (300);
            int triesAfter = 0;
            for (const auto& line : captured.lines())
                triesAfter += line.startsWith ("No block size chosen:") ? 1 : 0;
            r.expect (triesAfter <= 3,
                      "and a replug tries again at most once per device: " + juce::String (triesAfter));
        }

        /** The default block size is applied again whenever the device reopens at its small
            default: after a chosen block size is set back to the default, and after a stalled
            device is reopened. Only a device that refused the size is left alone. */
        void testDefaultBlockSizeAppliesAgainAfterAReopen (Results& r)
        {
            const ScopedSilentLog silent;
            {
                TempFolder temp;
                Fixture f (temp.folder, SimulatedAudioDeviceType::Clock::manual, SimulatedAudioDeviceType::typeName,
                           64);
                r.expect (f.host->status().bufferSize == 441,
                          "with no block size chosen, it starts at the default size");

                auto s = f.host->choose ({ SimulatedAudioDeviceType::typeName, "Simulated Output 1", 44100.0, 128, 0 });
                r.expect (s.bufferSize == 128, "a chosen block size is kept");

                s = f.host->choose ({ SimulatedAudioDeviceType::typeName, "Simulated Output 1", 44100.0, 0, 0 });
                r.expect (s.bufferSize == 441,
                          "back to the default, the default size is applied again: " + juce::String (s.bufferSize));
            }
            {
                TempFolder temp;
                Fixture f (temp.folder, SimulatedAudioDeviceType::Clock::realTime, SimulatedAudioDeviceType::typeName,
                           64);
                r.expect (f.settle(), "a real-time device settles");
                if (auto* device = f.openDevice())
                    device->freeze (true);
                r.expect (pumpUntil ([&] { return f.host->status().message.contains ("stopped playing"); }, 5000),
                          "the stall is noticed");

                const auto s = f.host->choose (f.host->status().chosen);
                r.expect (s.bufferSize == 441, "a stalled device reopened by choosing it again is at the default size: "
                                                   + juce::String (s.bufferSize));
            }
        }

        /** During a fallback, a change that leaves the device alone (the audio threads) is taken,
            not refused because the chosen device cannot open while it is unplugged. */
        void testChangesDuringAFallback (Results& r)
        {
            const ScopedSilentLog silent;
            const auto cpus = juce::jmax (1, juce::SystemStats::getNumCpus());
            TempFolder temp;
            Fixture f (temp.folder);
            const AudioChoice wanted { SimulatedAudioDeviceType::typeName, "Simulated Output 2", 48000.0, 256, 0 };
            f.host->choose (wanted);
            f.type->unplug ("Simulated Output 2");
            r.expect (pumpUntil ([&] { return f.host->status().state == AudioState::fallback; }), "falls back");

            auto changed = wanted;
            changed.audioThreads = 2;
            const auto s = f.host->choose (changed);
            r.expect (s.chosen == changed && s.audioThreads == juce::jmin (2, cpus),
                      "the audio threads change during a fallback: chosen " + juce::String (s.chosen.audioThreads)
                          + ", in use " + juce::String (s.audioThreads)
                          + (s.message.isNotEmpty() ? " (" + s.message + ")" : juce::String()));
            r.expect (s.state == AudioState::fallback && s.device == "Simulated Output 1",
                      "the fallback keeps playing");
            r.expect (! s.message.contains ("not connected"), "and nothing is refused: " + s.message);
            r.expect (SettingsFile (temp.folder).audioChoice() == changed,
                      "the change is remembered, with the chosen device");

            f.type->plugIn ("Simulated Output 2");
            r.expect (pumpUntil ([&] { return f.host->status().state == AudioState::open; }),
                      "the chosen device comes back");
            const auto back = f.host->status();
            r.expect (back.device == "Simulated Output 2" && back.bufferSize == 256 && back.chosen.audioThreads == 2,
                      "at its rate and size, with the new threads");
        }

        /** Dropouts from a device that has gone, or whose driver reset its count, are kept in the total. */
        void testDropoutsSurviveADeviceChange (Results& r)
        {
            const ScopedSilentLog silent;
            TempFolder temp;
            Fixture f (temp.folder);
            f.host->choose ({ SimulatedAudioDeviceType::typeName, "Simulated Output 2", 0.0, 0, 0 });
            if (auto* device = f.openDevice())
                device->setDropouts (3);
            // poll() here, not a wait for the host's timer to call it: on a slow runner the timer
            // did not fire within 60 ms, and a count was never read (#27, seen on #169's macOS run).
            f.host->poll();
            r.expect (f.host->status().deviceDropouts == 3,
                      "the driver's dropouts are shown: " + juce::String (f.host->status().deviceDropouts));

            // A driver that starts counting again (the device reopened, perhaps at the same address).
            if (auto* device = f.openDevice())
            {
                device->setDropouts (0);
                f.host->poll();
                device->setDropouts (2);
                f.host->poll();
            }
            r.expect (f.host->status().deviceDropouts == 5, "a count that starts again is added, not lost: "
                                                                + juce::String (f.host->status().deviceDropouts));

            f.type->unplug ("Simulated Output 2");
            pumpUntil ([&] { return f.host->status().state == AudioState::fallback; });
            f.host->poll();
            r.expect (f.host->status().deviceDropouts == 5,
                      "and kept when the device goes: " + juce::String (f.host->status().deviceDropouts));
        }

        /** A device that is still there but has stopped calling back, as a stuck driver does. */
        void testStalledDevice (Results& r)
        {
            const ScopedSilentLog silent;
            TempFolder temp;
            Fixture f (temp.folder, SimulatedAudioDeviceType::Clock::realTime);
            r.expect (f.settle(), "a real-time device settles");

            auto* device = f.openDevice();
            if (device == nullptr)
                return;
            device->freeze (true);

            // Stalled after 2 s, reopened at the next check, at most 2 s later. A new device can
            // reuse the old one's address; the frozen one's block count no longer moves.
            const auto frozenAt = device->blocksRendered();
            r.expect (pumpUntil (
                          [&]
                          {
                              auto* d = f.openDevice();
                              return d != nullptr && d->blocksRendered() > 10 && d->blocksRendered() != frozenAt;
                          },
                          8000),
                      "a device that stops calling back is opened again, and plays");
            r.expect (f.host->status().state == AudioState::open && f.host->status().message.isEmpty(),
                      "with nothing to complain about: " + f.host->status().message);

            device = f.openDevice();
            if (device == nullptr)
                return;
            device->freeze (true);
            const auto s = f.host->choose (f.host->status().chosen);
            r.expect (
                pumpUntil ([&] { return f.openDevice() != nullptr && f.openDevice()->blocksRendered() > 10; }, 3000),
                "choosing it again reopens it too, and it plays: " + s.message);
        }

        void testGoneButListed (Results& r)
        {
            // An ASIO driver with its USB interface pulled out: still listed, silent, will not open.
            const ScopedSilentLog silent;
            TempFolder temp;
            Fixture f (temp.folder, SimulatedAudioDeviceType::Clock::realTime);
            const AudioChoice wanted { SimulatedAudioDeviceType::typeName, "Simulated Output 2", 0.0, 0, 0 };
            f.host->choose (wanted);
            r.expect (f.settle(), "settled on the chosen device");

            f.type->unplugListed ("Simulated Output 2");
            r.expect (pumpUntil ([&] { return f.host->status().state == AudioState::fallback; }, 8000),
                      "it falls back to another output: " + f.host->status().message);
            r.expect (f.type->findOpenDevice ("Simulated Output 1") != nullptr && f.host->status().chosen == wanted,
                      "which plays, and the choice is kept");

            // Retries while it is gone must not cut off the fallback: the same device keeps playing.
            auto* fallback = f.openDevice();
            const auto before = fallback != nullptr ? fallback->blocksRendered() : 0;
            pumpFor (6000); // more than retryListedMs: at least one try
            // 6 s is about 600 blocks; a device reopened during it would have counted from 0.
            r.expect (f.openDevice() == fallback && fallback != nullptr && fallback->blocksRendered() >= before + 500
                          && f.host->status().state == AudioState::fallback,
                      "trying the chosen device again leaves the fallback playing");

            // A change of audio threads meanwhile is taken: the device still listed is not tried
            // again for it, which would cut off the fallback and refuse the change.
            const auto cpus = juce::jmax (1, juce::SystemStats::getNumCpus());
            auto changed = wanted;
            changed.audioThreads = 2;
            const auto s = f.host->choose (changed);
            r.expect (s.chosen == changed && s.audioThreads == juce::jmin (2, cpus)
                          && SettingsFile (temp.folder).audioChoice() == changed,
                      "the audio threads change while an ASIO-style device is gone but listed: chosen "
                          + juce::String (s.chosen.audioThreads)
                          + (s.message.isNotEmpty() ? " (" + s.message + ")" : juce::String()));
            r.expect (f.openDevice() == fallback && s.state == AudioState::fallback, "and the fallback is not cut off");

            f.type->plugInListed ("Simulated Output 2");
            r.expect (pumpUntil ([&] { return f.host->status().state == AudioState::open; }, 8000),
                      "when it is back, with nobody told, it is opened again within seconds: "
                          + f.host->status().message);
            r.expect (f.host->status().chosen.audioThreads == 2, "with the threads chosen meanwhile");
            r.expect (pumpUntil (
                          [&]
                          {
                              return f.openDevice() != nullptr && f.openDevice()->getName() == "Simulated Output 2"
                                     && f.openDevice()->blocksRendered() > 10;
                          },
                          3000),
                      "and plays");
        }

        void testFallbackToAnotherType (Results& r)
        {
            // As on Chad's desktop: ASIO's default device is the chosen one, which has gone, so
            // the fallback has to come from another driver type (Windows Audio).
            const ScopedSilentLog silent;
            TempFolder temp;
            const juce::String asio = SimulatedAudioDeviceType::typeName, windows = "Simulated Other";
            Fixture f (temp.folder, SimulatedAudioDeviceType::Clock::realTime, asio, 441, 0, windows);
            const AudioChoice wanted { asio, "Simulated Output 1", 0.0, 0, 0 };
            f.host->choose (wanted);
            r.expect (f.settle(), "settled on the chosen device, its type's default");

            f.type->unplugListed ("Simulated Output 1");
            r.expect (pumpUntil ([&] { return f.host->status().state == AudioState::fallback; }, 8000),
                      "it falls back: " + f.host->status().message);
            r.expect (f.host->status().type == windows && f.other->findOpenDevice ("Simulated Output 1") != nullptr,
                      "to another type's default, its own being the device that has gone: " + f.host->status().type);

            f.type->plugInListed ("Simulated Output 1");
            r.expect (
                pumpUntil ([&] { return f.host->status().state == AudioState::open && f.host->status().type == asio; },
                           8000),
                "and goes back when it is there again: " + f.host->status().message);
        }
    }

    int runAudioTests()
    {
        Results r;
        testSettings (r);
        testOutputsOnly (r);
        testChooseAndRemember (r);
        testSoundAfterSettling (r);
        testLateCallbacks (r);
        testAudioThreads (r);
        testDefaultBlockSize (r);
        testSameDeviceOtherType (r);
        testRemovalAndReconnection (r);
        testRemovalWhilePlaying (r);
        testStalledDevice (r);
        testDriverTypeWithNoDevices (r);
        testChangesDuringAFallback (r);
        testSettlingSeesADeviceChangeBeforeItsMessage (r);
        testSettlingWaitsForTheFirstMidiList (r);
        testLateFirstMidiListUnsettles (r);
        testDefaultBlockSizeTriedOnce (r);
        testDefaultBlockSizeAppliesAgainAfterAReopen (r);
        testDropoutsSurviveADeviceChange (r);
        testGoneButListed (r);
        testFallbackToAnotherType (r);

        std::cout << r.passed << " passed, " << r.failed << " failed" << std::endl;
        return r.failed == 0 ? 0 : 1;
    }
}
