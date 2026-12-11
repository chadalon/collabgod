// CollabGod. Copyright (C) 2026 chadalon and contributors.
// SPDX-License-Identifier: GPL-3.0-or-later

#include "EngineHost.h"
#include "AudioFormats.h"
#include "Log.h"
#include "RealtimeCheck.h"
#include "RealtimeQueue.h"

namespace te = tracktion;

namespace collabgod
{
    juce::String toString (AudioState state)
    {
        switch (state)
        {
            case AudioState::open:     return "open";
            case AudioState::fallback: return "fallback";
            case AudioState::none:     return "none";
        }
        return {};
    }

    bool AudioStatus::sameExceptCounters (const AudioStatus& o) const
    {
        return state == o.state && type == o.type && device == o.device && juce::exactlyEqual (sampleRate, o.sampleRate)
               && bufferSize == o.bufferSize && juce::exactlyEqual (outputLatencyMs, o.outputLatencyMs)
               && sampleRates == o.sampleRates && bufferSizes == o.bufferSizes && chosen == o.chosen
               && audioThreads == o.audioThreads && cpus == o.cpus && settled == o.settled && message == o.message;
    }

    namespace
    {
        constexpr int pollIntervalMs = 20;
        /** A poll counts at most this much towards settling, so a stalled message thread does not
            pass for quiet (webview-ui finding 8). */
        constexpr double maxCountedPollMs = 50.0;
        /** And settling times out only once it has been watched for this long. */
        constexpr double settleObserveMs = 1000.0;

        double nowMs()
        {
            return juce::Time::getMillisecondCounterHiRes();
        }

        juce::String describe (const juce::String& type, const juce::String& device)
        {
            return "\"" + device + "\" (" + type + ")";
        }
    }

    //==============================================================================
    class EngineHost::Behaviour final : public te::EngineBehaviour
    {
    public:
        Behaviour (const std::atomic<int>& t, bool system) : threads (t), systemTypes (system) {}

        /** The app opens the device itself, with outputs only, after adding its own types. */
        bool autoInitialiseDeviceManager() override { return false; }
        bool addSystemAudioIODeviceTypes() override { return systemTypes; }

        /** The app says which of a sound card's channels Tracktion uses, so that it can say "no
            inputs". Left to itself Tracktion makes a wave input for every input channel the card
            has, opened or not, and feeds each one on the audio thread every block, under locks
            (docs/realtime.md, #27). v1 records nothing. */
        bool isDescriptionOfWaveDevicesSupported() override { return true; }

        void describeWaveDevices (std::vector<te::WaveDeviceDescription>& devices, juce::AudioIODevice& device,
                                  bool isInput) override
        {
            devices.clear();
            if (isInput)
                return;

            // Outputs as Tracktion lays them out itself: stereo pairs, and a last odd channel alone.
            const auto channels = static_cast<uint32_t> (device.getOutputChannelNames().size());
            for (uint32_t first = 0; first < channels; first += 2)
                devices.push_back (
                    te::WaveDeviceDescription::withNumChannels ({}, first, juce::jmin (2u, channels - first), true));
        }

        /** Read by Tracktion whenever it makes a playback graph, and by
            DeviceManager::updateNumCPUs when this changes. */
        int getNumberOfCPUsToUseForAudio() override { return juce::jmax (1, threads.load()); }

    private:
        const std::atomic<int>& threads;
        const bool systemTypes;
    };

    //==============================================================================
    /** Tracktion's settings, in a folder of their own inside the app's settings folder: its
        file is Settings.xml, which on Windows and macOS (case-insensitive) is the same file as
        the app's settings.xml. The audio device setup is not
        Tracktion's to keep: it comes from the choice in the app's own settings, so there is one
        record of what was chosen, and a fallback device Tracktion saw open is never written
        over it (ADR-0018). */
    class EngineHost::Storage final : public te::PropertyStorage
    {
    public:
        Storage (const juce::File& f, std::function<std::unique_ptr<juce::XmlElement>()> setup)
            : te::PropertyStorage ("CollabGod"),
              folder (f),
              deviceSetup (std::move (setup))
        {
        }

        juce::File getAppPrefsFolder() override
        {
            folder.createDirectory();
            return folder;
        }

        std::unique_ptr<juce::XmlElement> getXmlProperty (te::SettingID setting) override
        {
            if (setting == te::SettingID::audio_device_setup)
                return deviceSetup();
            return te::PropertyStorage::getXmlProperty (setting);
        }

        void setXmlProperty (te::SettingID setting, const juce::XmlElement& xml) override
        {
            if (setting != te::SettingID::audio_device_setup)
                te::PropertyStorage::setXmlProperty (setting, xml);
        }

        void removeProperty (te::SettingID setting) override
        {
            if (setting != te::SettingID::audio_device_setup)
                te::PropertyStorage::removeProperty (setting);
        }

        /** Tracktion reads its virtual MIDI devices each time it builds a MIDI device list,
            at the start of `DeviceManager::applyNewMidiDeviceList`. The first time, the list
            always differs from the empty one before it (it holds the "All MIDI Ins" virtual
            input), so it is applied on the message thread before that returns: the first read
            means the first list has been applied (#192). Its change message cannot say so,
            since the device manager sends the same message for its wave device list. The
            audio test checks the read still happens. */
        juce::var getProperty (te::SettingID setting, const juce::var& defaultValue) override
        {
            if (setting == te::SettingID::virtualmididevices)
                midiListsBuilt.fetch_add (1, std::memory_order_relaxed);
            return te::PropertyStorage::getProperty (setting, defaultValue);
        }

        int midiDeviceListsBuilt() const noexcept { return midiListsBuilt.load (std::memory_order_relaxed); }

    private:
        const juce::File folder;
        std::function<std::unique_ptr<juce::XmlElement>()> deviceSetup;
        std::atomic<int> midiListsBuilt { 0 };
    };

    //==============================================================================
    /**
        Times every audio callback, so the app counts late ones itself: not every driver counts
        its dropouts (CoreAudio's count needs cmake/JucePatches.cmake), and a late callback still
        makes clean audio, so a check of the output cannot see it (engine-projection finding 13).

        Two callbacks, registered with the device manager before Tracktion's. JUCE calls the
        first one first and the rest from the last to the second, so with [start, end, Tracktion]
        the order is start, Tracktion, end: `end` sees how long Tracktion took. A callback that
        took longer than its block is late. The app's audio test checks the order still holds.

        Audio thread: no locks, no allocation; atomics only.
    */
    class EngineHost::CallbackTimer
    {
    public:
        struct Start final : juce::AudioIODeviceCallback
        {
            explicit Start (CallbackTimer& t) : timer (t) {}

            void audioDeviceIOCallbackWithContext (const float* const*, int, float* const* outputs, int numOutputs,
                                                   int numSamples, const juce::AudioIODeviceCallbackContext&) override
            {
                // From here to the end of End, this thread is the audio thread, and the rule check
                // counts what it must not do (docs/realtime.md): Tracktion's callback runs between.
                realtime::enterAudioThread();

                // The first callback writes the device's buffers; the others are added to them.
                for (int i = 0; i < numOutputs; ++i)
                    if (outputs[i] != nullptr)
                        juce::FloatVectorOperations::clear (outputs[i], numSamples);

                timer.startTicks = juce::Time::getHighResolutionTicks();
                timer.samplesThisBlock = numSamples;
            }

            void audioDeviceAboutToStart (juce::AudioIODevice* device) override
            {
                timer.sampleRate.store (device->getCurrentSampleRate());
            }

            void audioDeviceStopped() override {}

            CallbackTimer& timer;
        };

        struct End final : juce::AudioIODeviceCallback
        {
            explicit End (CallbackTimer& t) : timer (t) {}

            void audioDeviceIOCallbackWithContext (const float* const*, int, float* const* outputs, int numOutputs,
                                                   int numSamples, const juce::AudioIODeviceCallbackContext&) override
            {
                for (int i = 0; i < numOutputs; ++i)
                    if (outputs[i] != nullptr)
                        juce::FloatVectorOperations::clear (outputs[i], numSamples);

                const auto took = juce::Time::getHighResolutionTicks() - timer.startTicks;
                const auto rate = timer.sampleRate.load();

                if (rate > 0.0 && timer.samplesThisBlock > 0)
                {
                    const auto ticksPerSecond = static_cast<double> (juce::Time::getHighResolutionTicksPerSecond());
                    const auto blockTicks = static_cast<double> (timer.samplesThisBlock) / rate * ticksPerSecond;
                    if (static_cast<double> (took) > blockTicks)
                    {
                        timer.late.fetch_add (1, std::memory_order_relaxed);
                        // How late, for the log: the message thread reads it in poll().
                        if (! timer.lateBlocks.push ({ 1000.0 * static_cast<double> (took) / ticksPerSecond,
                                                       1000.0 * blockTicks / ticksPerSecond }))
                            timer.lateUnreported.fetch_add (1, std::memory_order_relaxed);
                    }
                }

                timer.callbacks.fetch_add (1, std::memory_order_relaxed);
                timer.lastEndTicks.store (juce::Time::getHighResolutionTicks(), std::memory_order_relaxed);
                realtime::leaveAudioThread();
            }

            void audioDeviceAboutToStart (juce::AudioIODevice*) override {}
            void audioDeviceStopped() override {}

            CallbackTimer& timer;
        };

        CallbackTimer() : start (*this), end (*this) {}

        Start start;
        End end;
        std::atomic<juce::int64> late { 0 }, callbacks { 0 };
        /** When the last callback ended, in high-resolution ticks; 0 before the first. */
        std::atomic<juce::int64> lastEndTicks { 0 };

        /** Each late callback, from the audio thread to the message thread: room for a few
            seconds of them between polls. */
        struct LateBlock
        {
            double tookMs = 0.0, blockMs = 0.0;
        };
        RealtimeQueue<LateBlock> lateBlocks { 1024 };
        /** Late callbacks the queue had no room for. */
        std::atomic<juce::int64> lateUnreported { 0 };

    private:
        // Written and read on the audio thread only, between start and end of one callback.
        juce::int64 startTicks = 0;
        int samplesThisBlock = 0;
        std::atomic<double> sampleRate { 0.0 };
    };

    //==============================================================================
    EngineHost::EngineHost (Options options)
        : settings (options.settingsFolder == juce::File() ? SettingsFile::defaultFolder() : options.settingsFolder),
          chosen (settings.audioChoice()),
          audioThreadsOverride (juce::jmax (0, options.audioThreadsOverride)),
          watchForStalls (options.watchForStalls),
          midiListWaitMs (options.firstMidiListMaxMs)
    {
        audioThreads.store (threadsFor (chosen));
        timing = std::make_unique<CallbackTimer>();

        // What Tracktion opens at start: the remembered choice, outputs only. Nothing
        // remembered: JUCE's default device, which initialise opens with no inputs.
        auto deviceSetup = [this]
        {
            const auto c = effectiveChoice (chosen);
            return c.device.isEmpty() ? nullptr : c.toDeviceSetupXml();
        };
        auto engineStorage =
            std::make_unique<Storage> (settings.getFolder().getChildFile ("Engine"), std::move (deviceSetup));
        storage = engineStorage.get();
        engine = std::make_unique<te::Engine> (std::move (engineStorage), nullptr,
                                               std::make_unique<Behaviour> (audioThreads, options.systemDevices));
        // Before any file is read: the engine plays every file the app lets a person add (#196).
        addSampleFormats (engine->getAudioFileFormatManager());

        auto& dm = getDeviceManager();

        for (auto& type : options.extraTypes)
            dm.addAudioDeviceType (std::move (type));
        options.extraTypes.clear();

        // Before Tracktion's own callback: see CallbackTimer.
        dm.addAudioCallback (&timing->start);
        dm.addAudioCallback (&timing->end);

        startSettling();
        engineStart = nowMs();
        // No inputs: v1 does not record, and opening inputs makes macOS ask for the microphone.
        engine->getDeviceManager().initialise (0, 2);
        // initialise asks for the first MIDI device list in 5 ms, then puts it off to the next
        // periodic rescan, 4 s on, by when something may be playing; applying it stops a playing
        // transport (#101). Ask again, so it comes from the message loop's next turn. Settling
        // waits for it either way (#192).
        engine->getDeviceManager().rescanMidiDeviceList();

        if (chosen.device.isNotEmpty() && dm.getCurrentAudioDevice() != nullptr
            && dm.getCurrentAudioDevice()->getName() != chosen.device)
            lastMessage = describe (chosen.type, chosen.device) + " did not open";

        dm.addChangeListener (this);
        engine->getDeviceManager().addChangeListener (this);

        edit = te::createEmptyEdit (*engine, juce::File());
        edit->getTransport().addListener (this);
        edit->getTransport().ensureContextAllocated();

        deviceChanged();

        const auto s = status();
        log ("Audio threads: " + juce::String (s.audioThreads) + " of " + juce::String (s.cpus) + " CPUs"
             + (audioThreadsOverride > 0 ? " (--audio-threads)" : ""));

        if (options.pollOnTimer)
            startTimer (pollIntervalMs);
    }

    EngineHost::~EngineHost()
    {
        stopTimer();
        auto& dm = getDeviceManager();
        dm.removeChangeListener (this);
        engine->getDeviceManager().removeChangeListener (this);

        edit->getTransport().removeListener (this);
        edit->getTransport().stop (false, false);
        edit.reset();

        // End before start, or a block could run end without start: a leave without an enter,
        // which stops a Debug build (RealtimeCheck.cpp). This way round a block may run start
        // alone, leaving the driver thread marked, which is harmless once nothing reports.
        dm.removeAudioCallback (&timing->end);
        dm.removeAudioCallback (&timing->start);
        engine.reset();
        timing.reset();
    }

    juce::AudioDeviceManager& EngineHost::getDeviceManager()
    {
        return engine->getDeviceManager().deviceManager;
    }

    int EngineHost::threadsFor (const AudioChoice& c) const
    {
        const auto cpus = juce::jmax (1, juce::SystemStats::getNumCpus());
        const auto wanted = audioThreadsOverride > 0 ? audioThreadsOverride
                            : c.audioThreads > 0     ? c.audioThreads
                                                     : defaultAudioThreads (cpus);
        return juce::jlimit (1, cpus, wanted);
    }

    /** The choice with its device filled in: a driver type chosen without a device means
        that type's default device. */
    AudioChoice EngineHost::effectiveChoice (AudioChoice c) const
    {
        if (c.type.isNotEmpty() && c.device.isEmpty())
        {
            for (auto* type : engine->getDeviceManager().deviceManager.getAvailableDeviceTypes())
            {
                if (type->getTypeName() == c.type)
                {
                    const auto names = type->getDeviceNames (false);
                    const auto index = type->getDefaultDeviceIndex (false);
                    if (juce::isPositiveAndBelow (index, names.size()))
                        c.device = names[index];
                }
            }
        }

        return c;
    }

    std::vector<AudioDeviceTypeInfo> EngineHost::deviceTypes (bool rescan)
    {
        std::vector<AudioDeviceTypeInfo> types;

        for (auto* type : getDeviceManager().getAvailableDeviceTypes())
        {
            if (rescan)
                type->scanForDevices();
            types.push_back ({ type->getTypeName(), type->getDeviceNames (false) });
        }

        return types;
    }

    bool EngineHost::isConnected (const AudioChoice& choice)
    {
        const auto want = effectiveChoice (choice);

        if (want.type.isEmpty())
            return want.device.isEmpty(); // the default: whatever there is

        for (auto* type : getDeviceManager().getAvailableDeviceTypes())
        {
            if (type->getTypeName() != want.type)
                continue;

            type->scanForDevices();
            const auto names = type->getDeviceNames (false);
            return want.device.isEmpty() ? ! names.isEmpty() : names.contains (want.device);
        }

        return false;
    }

    juce::String EngineHost::open (const AudioChoice& choice)
    {
        auto& dm = getDeviceManager();
        juce::AudioIODeviceType* type = nullptr;
        juce::StringArray typeNames;

        for (auto* t : dm.getAvailableDeviceTypes())
        {
            typeNames.add (t->getTypeName());
            if (t->getTypeName() == choice.type)
                type = t;
        }

        if (choice.type.isNotEmpty() && type == nullptr)
            return "There is no driver type \"" + choice.type
                   + "\" on this machine. It has: " + typeNames.joinIntoString (", ");

        if (type != nullptr)
        {
            type->scanForDevices();
            const auto names = type->getDeviceNames (false);

            // Without this, JUCE opens the old type's default instead, and the choice was saved as
            // if the type had opened (ASIO picked on a machine with no ASIO driver).
            if (names.isEmpty())
                return "\"" + choice.type + "\" has no output devices on this machine";

            if (choice.device.isNotEmpty() && ! names.contains (choice.device))
                return describe (choice.type, choice.device) + " is not connected";
        }

        juce::String error;
        reopening = true;
        exclusiveRefused = {}; // opened on purpose: worth asking a device that refused once more

        // The same setup again is not reopened by JUCE; a device that has stopped needs it.
        if (stalled)
        {
            dm.closeAudioDevice();
            stalled = false;
        }

        // Nor is a device of the same name under another driver type: initialiseFromXML
        // changes the type's name but compares only the device names, rate and block size,
        // so the old type's device kept playing. Windows Audio and its exclusive mode list
        // the same devices, and switching between them did nothing (#27, on Chad's desktop).
        if (auto* open = dm.getCurrentAudioDevice();
            open != nullptr && choice.type.isNotEmpty() && open->getTypeName() != choice.type)
            dm.closeAudioDevice();

        if (choice.device.isEmpty())
            error = dm.initialise (0, 2, nullptr, false);
        else
            // false: if it will not open, open nothing else; the caller decides what to fall back to.
            error = dm.initialise (0, 2, choice.toDeviceSetupXml().get(), false);

        reopening = false;

        // A device just opened has not had time to call back: the stall watch starts again
        // from now, or a device opened after a stall would inherit the old one's silence.
        lastCallbackSeen = nowMs();
        lastCallbackCount = timing->callbacks.load (std::memory_order_relaxed);

        if (error.isEmpty() && dm.getCurrentAudioDevice() == nullptr)
            error = choice.device.isEmpty() ? "There is no audio output device"
                                            : describe (choice.type, choice.device) + " did not open";

        return error;
    }

    AudioStatus EngineHost::choose (const AudioChoice& wanted)
    {
        JUCE_ASSERT_MESSAGE_THREAD

        AudioChoice next = wanted;
        next.sampleRate = std::isfinite (next.sampleRate) ? juce::jmax (0.0, next.sampleRate) : 0.0;
        next.bufferSize = juce::jmax (0, next.bufferSize);
        next.audioThreads = juce::jmax (0, next.audioThreads);

        const auto previous = chosen;
        auto deviceOf = [] (AudioChoice c)
        {
            c.audioThreads = 0;
            return c;
        };
        const bool sameDevice = deviceOf (next) == deviceOf (previous);

        // Open the device if the choice of it changed, or it has stopped, or it is not open but
        // could be. The same device chosen again while it is unplugged has nothing to open: a
        // change of the rest (the audio threads, say) is taken, and the fallback goes on playing.
        // Trying to open it would refuse the whole change.
        // A device that is listed but known not to open (an ASIO interface pulled out) is left to
        // the retry in reopenChosenIfBack, which tries it without cutting off the fallback.
        const bool knownNotToOpen = sameDevice && chosenWontOpen && ! stalled;
        const bool reopen =
            ! sameDevice || stalled || (status().state != AudioState::open && isConnected (next) && ! knownNotToOpen);

        if (reopen)
        {
            const auto target = effectiveChoice (next);
            log ("Opening audio output "
                 + describe (target.type.isEmpty() ? "default type" : target.type,
                             target.device.isEmpty() ? "default device" : target.device)
                 + (target.sampleRate > 0.0 ? ", " + juce::String (target.sampleRate) + " Hz" : juce::String())
                 + (target.bufferSize > 0 ? ", " + juce::String (target.bufferSize) + " samples" : juce::String()));

            const auto error = open (target);

            if (error.isNotEmpty())
            {
                log ("Could not open it: " + error);
                lastMessage = error;

                if (! sameDevice)
                {
                    // Back to what was open before, so a bad choice does not leave the person in silence.
                    if (getDeviceManager().getCurrentAudioDevice() == nullptr)
                        open (effectiveChoice (previous));
                    openSomethingIfNone();
                    deviceChanged();
                    return status();
                }

                // The same device would not open: the rest of the change still stands, and the
                // device is tried again later as one that will not open now.
                chosenWontOpen = true;
                openSomethingIfNone();
            }
        }

        chosen = next;
        // Unless the chosen device is still missing, in which case its retry must go on.
        if (! sameDevice || status().state == AudioState::open)
        {
            lastMessage = {};
            lastReconnectAttempt = {};
            chosenWontOpen = false;
        }
        settings.setAudioChoice (chosen);

        const auto threads = threadsFor (chosen);
        if (threads != audioThreads.load())
        {
            audioThreads.store (threads);
            engine->getDeviceManager().updateNumCPUs();
            log ("Audio threads: " + juce::String (threads));
        }

        useSafeExclusiveBlockSize();
        deviceChanged();
        return status();
    }

    AudioStatus EngineHost::status() const
    {
        auto& dm = engine->getDeviceManager().deviceManager;
        AudioStatus s;
        s.chosen = chosen;
        s.audioThreads = audioThreads.load();
        s.cpus = juce::jmax (1, juce::SystemStats::getNumCpus());
        s.settled = isSettled();
        s.lateCallbacks = lateCallbacks();
        s.deviceDropouts =
            dropoutsNow < 0 && dropoutsBefore == 0 ? -1 : dropoutsBefore + juce::jmax ((juce::int64) 0, dropoutsNow);

        auto* device = dm.getCurrentAudioDevice();

        if (device == nullptr)
        {
            s.state = AudioState::none;
            s.message = lastMessage.isNotEmpty() ? lastMessage : juce::String ("No audio output is open");
            return s;
        }

        s.type = device->getTypeName();
        s.device = device->getName();
        s.sampleRate = device->getCurrentSampleRate();
        s.bufferSize = device->getCurrentBufferSizeSamples();
        s.outputLatencyMs = s.sampleRate > 0.0 ? 1000.0 * device->getOutputLatencyInSamples() / s.sampleRate : 0.0;
        s.sampleRates = device->getAvailableSampleRates();
        s.bufferSizes = device->getAvailableBufferSizes();

        const auto want = effectiveChoice (chosen);
        const bool isChosen =
            (want.type.isEmpty() || s.type == want.type) && (want.device.isEmpty() || s.device == want.device);
        s.state = isChosen ? AudioState::open : AudioState::fallback;

        if (s.state == AudioState::fallback)
            s.message = (want.device.isEmpty() ? "No " + want.type + " device is connected"
                                               : describe (want.type, want.device) + " is not available")
                        + "; playing through " + describe (s.type, s.device) + " until it is back";
        else if (stalled)
            s.message = describe (s.type, s.device) + " has stopped playing; opening it again";
        else
            s.message = lastMessage;

        return s;
    }

    double EngineHost::msSinceLastCallback() const noexcept
    {
        const auto last = timing->lastEndTicks.load (std::memory_order_relaxed);
        if (last == 0)
            return -1.0;
        return 1000.0 * static_cast<double> (juce::Time::getHighResolutionTicks() - last)
               / static_cast<double> (juce::Time::getHighResolutionTicksPerSecond());
    }

    juce::int64 EngineHost::lateCallbacks() const noexcept
    {
        return timing->late.load (std::memory_order_relaxed);
    }

    //==============================================================================
    void EngineHost::changeListenerCallback (juce::ChangeBroadcaster* source)
    {
        if (source == &engine->getDeviceManager())
        {
            // Tracktion's device lists (MIDI and wave devices): a MIDI list that changed
            // something, and every rescan that found a change, rebuild devices and can stop a
            // playing transport (#101). Its first MIDI list is seen in poll() (#192).
            ++deviceListChanges;
            lastDeviceChange = nowMs();
            return;
        }

        deviceChanged();
    }

    void EngineHost::playbackContextChanged()
    {
        ++contextChanges;
        lastContextChange = nowMs();
    }

    juce::String EngineHost::deviceListKey()
    {
        juce::String key;
        for (auto* type : getDeviceManager().getAvailableDeviceTypes())
            key << type->getTypeName() << ':' << type->getDeviceNames (false).joinIntoString ("|") << ';';
        return key;
    }

    void EngineHost::deviceChanged()
    {
        auto* device = getDeviceManager().getCurrentAudioDevice();
        const auto name = device != nullptr ? device->getName() : juce::String();
        const auto typeName = device != nullptr ? device->getTypeName() : juce::String();
        const auto rate = device != nullptr ? device->getCurrentSampleRate() : 0.0;
        const auto block = device != nullptr ? device->getCurrentBufferSizeSamples() : 0;

        if (! isLastSeen (device))
        {
            // Another device, or this one reopened after going away: exclusive mode may try again.
            if (device == nullptr
                || ! exclusiveRefused.startsWith (device->getTypeName() + "|" + device->getName() + "|"))
                exclusiveRefused = {};

            deviceKnown = true;
            lastDevice = device;
            lastDeviceName = name;
            lastTypeName = typeName;
            lastRate = rate;
            lastBlock = block;

            if (device != nullptr)
                log ("Audio output: " + describe (device->getTypeName(), name) + ", " + juce::String (rate) + " Hz, "
                     + juce::String (block) + " samples per block, outputs only");
            else
                log ("No audio output is open" + (lastMessage.isNotEmpty() ? ": " + lastMessage : juce::String()));

            startSettling();
        }

        updateDropouts();

        if (! reopening)
        {
            reopenChosenIfBack();
            openSomethingIfNone();
        }

        useSafeExclusiveBlockSize();
        notifyIfChanged();
    }

    void EngineHost::reopenChosenIfBack()
    {
        if (chosen.device.isEmpty() && chosen.type.isEmpty())
            return; // nothing chosen: whatever JUCE opens by default is right

        if (status().state == AudioState::open && ! stalled)
        {
            lastReconnectAttempt = {};
            chosenWontOpen = false;
            return;
        }

        // A device that has gone is usually seen leaving the list and coming back. An ASIO
        // driver keeps listing a pulled-out interface and says nothing when it is back: the
        // device only stops calling back, and then will not open. So a stalled device, or a
        // listed one that would not open, is tried again now and then whatever the list says.
        const auto key = deviceListKey();
        const bool listChanged = key != lastReconnectAttempt;
        const bool retryDue = (stalled || chosenWontOpen) && nowMs() - lastListedRetry >= retryListedMs;
        if (! listChanged && ! retryDue)
            return;
        lastReconnectAttempt = key;

        const auto want = effectiveChoice (chosen);
        for (auto* type : getDeviceManager().getAvailableDeviceTypes())
        {
            if (type->getTypeName() != want.type)
                continue;

            if (! type->getDeviceNames (false).contains (want.device))
                return;

            const bool retrying = ! listChanged;
            if (retrying)
            {
                lastListedRetry = nowMs();
                // Another device is playing: find out whether the chosen one opens before
                // closing that, so the fallback is not cut off every few seconds.
                if (! stalled && getDeviceManager().getCurrentAudioDevice() != nullptr && ! opensOnItsOwn (want))
                    return;
            }

            const bool quiet = retrying && chosenWontOpen && ! stalled; // said once already
            if (! quiet)
                log (stalled ? describe (want.type, want.device) + " has stopped playing; opening it again"
                             : "The chosen output " + describe (want.type, want.device) + " is back; opening it");

            const auto error = open (want);
            if (error.isNotEmpty())
            {
                if (! chosenWontOpen)
                    log ("Could not open it: " + error + ". Trying again every "
                         + juce::String (juce::roundToInt (retryListedMs / 1000.0)) + " s");
                chosenWontOpen = true;
                lastMessage = error;
            }
            else
            {
                if (chosenWontOpen)
                    log ("The chosen output " + describe (want.type, want.device) + " opens again");
                chosenWontOpen = false;
                lastMessage = {};
            }
            return;
        }
    }

    bool EngineHost::opensOnItsOwn (const AudioChoice& want)
    {
        for (auto* type : getDeviceManager().getAvailableDeviceTypes())
        {
            if (type->getTypeName() != want.type)
                continue;

            std::unique_ptr<juce::AudioIODevice> device (type->createDevice (want.device, {}));
            if (device == nullptr || device->getLastError().isNotEmpty())
                return false;

            const auto rates = device->getAvailableSampleRates();
            if (rates.isEmpty())
                return false;

            juce::BigInteger outputs;
            outputs.setRange (0, 2, true);
            const auto rate = rates.contains (want.sampleRate) ? want.sampleRate : rates[0];
            const auto size = want.bufferSize > 0 ? want.bufferSize : device->getDefaultBufferSize();
            const auto error = device->open ({}, outputs, rate, size);
            device->close();
            return error.isEmpty();
        }

        return false;
    }

    void EngineHost::openSomethingIfNone()
    {
        if (getDeviceManager().getCurrentAudioDevice() != nullptr)
        {
            lastFallbackAttempt = {};
            return;
        }

        const auto key = deviceListKey();
        if (key == lastFallbackAttempt)
            return;
        lastFallbackAttempt = key;

        // The default device of the first driver type whose default opens, outputs only. Not
        // JUCE's default alone: that is the current type's, and when an ASIO interface is pulled
        // out the current type is ASIO, whose default may be a driver with nothing behind it.
        juce::StringArray typeNames;
        for (auto* type : getDeviceManager().getAvailableDeviceTypes())
            typeNames.add (type->getTypeName());

        const auto want = effectiveChoice (chosen);
        for (const auto& typeName : typeNames)
        {
            // The chosen device is the one that would not open; reopenChosenIfBack tries it.
            const auto candidate = effectiveChoice ({ typeName, {}, 0.0, 0, 0 });
            if (candidate.device.isEmpty() || (candidate.type == want.type && candidate.device == want.device))
                continue;

            if (open (candidate).isEmpty() && getDeviceManager().getCurrentAudioDevice() != nullptr)
            {
                auto* device = getDeviceManager().getCurrentAudioDevice();
                log ("Falling back to " + describe (device->getTypeName(), device->getName()));
                return;
            }
        }
    }

    void EngineHost::useSafeExclusiveBlockSize()
    {
        auto& dm = getDeviceManager();
        auto* device = dm.getCurrentAudioDevice();

        if (device == nullptr || ! isExclusiveModeType (device->getTypeName()))
            return;

        // A block size the person chose for this device is theirs to keep.
        const bool chosenHere = status().state == AudioState::open && chosen.bufferSize > 0;
        if (chosenHere)
            return;

        const auto current = device->getCurrentBufferSizeSamples();
        const auto safe =
            safeExclusiveBlockSize (device->getAvailableBufferSizes(), device->getCurrentSampleRate(), current);

        if (safe <= current)
            return;

        // A device that lists the safe size but opens smaller anyway would be reopened on every
        // change message, each reopen sending another. So a refusal is remembered, per device and
        // rate, until another device opens or the app opens one on purpose. A size the device took
        // is not: if it reopens at its small default later, the safe size is asked for again.
        const auto key =
            device->getTypeName() + "|" + device->getName() + "|" + juce::String (device->getCurrentSampleRate());
        if (key == exclusiveRefused)
            return;

        auto setup = dm.getAudioDeviceSetup();
        setup.bufferSize = safe;
        log ("Exclusive mode: " + juce::String (current) + " samples per block dropped out on Windows; using "
             + juce::String (safe) + " (engine-projection finding 12)");
        reopening = true;
        const auto error = dm.setAudioDeviceSetup (setup, false);
        reopening = false;

        auto* reopened = dm.getCurrentAudioDevice();
        const bool refused =
            error.isNotEmpty() || reopened == nullptr || reopened->getCurrentBufferSizeSamples() < safe;
        exclusiveRefused = refused ? key : juce::String();
        if (refused)
            log ("The device did not take " + juce::String (safe) + " samples ("
                 + (error.isNotEmpty()
                        ? error
                        : "it opened at "
                              + juce::String (reopened != nullptr ? reopened->getCurrentBufferSizeSamples() : 0))
                 + "); leaving it as it is. Choose a block size in the audio settings");
    }

    void EngineHost::updateDropouts()
    {
        auto* device = getDeviceManager().getCurrentAudioDevice();

        const auto key = device == nullptr ? juce::String()
                                           : juce::String::toHexString ((juce::pointer_sized_int) device) + "|"
                                                 + device->getTypeName() + "|" + device->getName();
        const juce::int64 reading = device != nullptr ? device->getXRunCount() : -1;

        // Another device, or a driver that started counting again: the same device reopened,
        // perhaps where the old one was, so the address alone cannot tell. A count never goes
        // down while it is the same count.
        if (key != dropoutDevice || reading < dropoutsNow)
        {
            dropoutsBefore += juce::jmax ((juce::int64) 0, dropoutsNow);
            dropoutDevice = key;
        }

        dropoutsNow = reading;
    }

    //==============================================================================
    void EngineHost::startSettling()
    {
        if (settled)
            log ("The audio device restarted; waiting for the engine to settle again");

        settled = false;
        settleStart = nowMs();
        quietMs = -1.0;
        watchedMs = 0.0;
        lastPollMs = -1.0;
    }

    void EngineHost::watchDevice (double now)
    {
        // A driver type that does not announce a device coming back (ASIO, DirectSound) is
        // scanned now and then while the chosen device is missing.
        const bool nothingChosen = chosen.type.isEmpty() && chosen.device.isEmpty();
        if (now - lastRescan >= rescanWhileMissingMs
            && (stalled || (! nothingChosen && status().state != AudioState::open)))
        {
            lastRescan = now;
            for (auto* type : getDeviceManager().getAvailableDeviceTypes())
                if (type->getTypeName() == chosen.type)
                    type->scanForDevices();

            if (! nothingChosen)
            {
                reopenChosenIfBack();
            }
            else if (now - lastListedRetry >= retryListedMs)
            {
                // Stalled with nothing chosen: whatever opens by default is right.
                lastListedRetry = now;
                if (auto* device = getDeviceManager().getCurrentAudioDevice())
                    log (describe (device->getTypeName(), device->getName())
                         + " has stopped playing; opening the default output again");
                open ({});
            }

            openSomethingIfNone();
        }

        auto* device = getDeviceManager().getCurrentAudioDevice();
        const auto count = timing->callbacks.load (std::memory_order_relaxed);

        if (device == nullptr || count != lastCallbackCount)
        {
            lastCallbackCount = count;
            lastCallbackSeen = now;
            if (stalled)
            {
                stalled = false;
                if (device != nullptr)
                    log ("The audio device is calling back again");
            }
            return;
        }

        if (watchForStalls && ! stalled && now - lastCallbackSeen >= stallMs)
        {
            stalled = true;
            log (describe (device->getTypeName(), device->getName()) + " has stopped calling back for "
                 + juce::String (juce::roundToInt (now - lastCallbackSeen)) + " ms");
        }
    }

    void EngineHost::poll()
    {
        updateDropouts();
        reportAudioThread (nowMs());

        // The device may have changed since the last change message: JUCE replaces it at once
        // when a driver says its list changed, and the message comes later. Settling must not
        // finish, and run what waits on it, on a device it was not watching.
        if (! isLastSeen (getDeviceManager().getCurrentAudioDevice()))
            deviceChanged();

        const double now = nowMs();
        watchDevice (now);
        seeFirstMidiList (now);

        if (! settled)
        {
            // Quiet means quiet across polls that actually ran: a stalled message thread counts
            // for at most one short poll, so a change message still queued behind the stall is
            // not mistaken for quiet (webview-ui finding 8).
            const double previousPoll = lastPollMs < 0.0 ? settleStart : lastPollMs;
            const double counted = lastPollMs < 0.0 ? 0.0 : juce::jlimit (0.0, maxCountedPollMs, now - lastPollMs);
            lastPollMs = now;

            // Tracktion's first MIDI device list stops a playing transport (#101), so settling
            // waits for it, unless it is never seen (#192).
            const bool hasDevice = getDeviceManager().getCurrentAudioDevice() != nullptr;
            const bool midiListIn = firstScanDone || now - engineStart >= midiListWaitMs;
            const bool ready = hasDevice && edit->getTransport().isPlayContextActive() && midiListIn;
            const bool changed = juce::jmax (lastContextChange, lastDeviceChange) > previousPoll;

            if (! ready || changed)
                quietMs = ready ? 0.0 : -1.0;
            else
                quietMs = quietMs < 0.0 ? 0.0 : quietMs + counted;

            watchedMs += counted;

            const bool quiet = ready && quietMs >= settleQuietMs;
            const bool tooLong =
                hasDevice && midiListIn && now - settleStart >= settleMaxMs && watchedMs >= settleObserveMs;

            if (quiet || tooLong)
            {
                settled = true;
                log ("Engine settled after " + juce::String (juce::roundToInt (now - settleStart)) + " ms, "
                     + juce::String (contextChanges) + " playback context changes and "
                     + juce::String (deviceListChanges) + " device list changes so far"
                     + (quiet ? "" : " (timed out waiting for quiet)"));

                auto toRun = std::move (waiting);
                waiting.clear();
                for (auto& fn : toRun)
                    fn();
            }
        }

        notifyIfChanged();
    }

    void EngineHost::seeFirstMidiList (double now)
    {
        if (firstScanDone || storage->midiDeviceListsBuilt() == 0)
            return;

        // Applied on the message thread, so it is over by now; the change message it sent, and
        // the playback context it rebuilt, come after this and count as changes as usual.
        firstScanDone = true;
        lastDeviceChange = now;
        log ("Tracktion applied its first MIDI device list " + juce::String (juce::roundToInt (now - engineStart))
             + " ms after the engine started");

        if (settled)
        {
            // Settling gave up waiting for it, and it may have stopped what was playing. What
            // whenSettled already ran is not run again, and a stopped transport stays stopped:
            // a MIDI device list that stops playback is #125's.
            log ("That was after the engine settled; waiting for it to settle again");
            settled = false;
        }

        // Settling starts over from here, so that only quiet settles it: on a slow machine the
        // limit on settling has run out by now, and would settle in this poll, before what
        // Tracktion does after the list.
        startSettling();
    }

    void EngineHost::reportAudioThread (double now)
    {
        // Late callbacks, with how late: at most one line every lateLogIntervalMs.
        timing->lateBlocks.popAll (
            [this] (const CallbackTimer::LateBlock& b)
            {
                ++lateSinceLog;
                if (b.tookMs - b.blockMs > worstLate.tookMs - worstLate.blockMs)
                    worstLate = { b.tookMs, b.blockMs };
            });
        lateSinceLog += timing->lateUnreported.exchange (0, std::memory_order_relaxed);

        if (lateSinceLog > 0 && now - lastLateLog >= lateLogIntervalMs)
        {
            log (juce::String (lateSinceLog) + " late audio " + (lateSinceLog == 1 ? "callback" : "callbacks")
                 + " since the last report; the worst took " + juce::String (worstLate.tookMs, 1) + " ms of a "
                 + juce::String (worstLate.blockMs, 1) + " ms block");
            lastLateLog = now;
            lateSinceLog = 0;
            worstLate = {};
        }

        // The audio thread breaking the real-time rules (docs/realtime.md). The engine breaks
        // some every block where the check sees locks (Linux), so a line every few seconds would
        // bury everything else: a rule broken for the first time is logged at once, and after
        // that a summary at most every few minutes.
        const auto broken = realtime::counts();
        const auto since = broken - realtimeLogged;
        bool firstTime = false;
        for (std::size_t i = 0; i < since.byRule.size(); ++i)
            if (since.byRule[i] > 0 && ! realtimeRuleLogged[i])
                firstTime = true;

        if (firstTime || (since.total() > 0 && now - lastRealtimeLog >= realtimeSummaryIntervalMs))
        {
            log (juce::String (firstTime ? "The audio thread broke a real-time rule for the first time"
                                         : "The audio thread broke the real-time rules")
                 + " (docs/realtime.md); since the last report: " + juce::String (since.describe()));
            for (std::size_t i = 0; i < since.byRule.size(); ++i)
                realtimeRuleLogged[i] = realtimeRuleLogged[i] || since.byRule[i] > 0;
            realtimeLogged = broken;
            lastRealtimeLog = now;
        }

        // With --realtime-stacks, each new place as it is found.
        if (realtime::capturesStacks() && now - lastStacksCheck >= realtimeStacksIntervalMs)
        {
            lastStacksCheck = now;
            const auto reports = realtime::reports();
            for (auto i = realtimeStacksLogged; i < reports.size(); ++i)
                log (juce::String (reports[i].describe()));
            realtimeStacksLogged = reports.size();
        }
    }

    bool EngineHost::isLastSeen (juce::AudioIODevice* device) const
    {
        if (! deviceKnown || device != lastDevice)
            return false;
        if (device == nullptr)
            return true;
        // The pointer alone is not enough: a new device can be made where the old one was.
        return device->getName() == lastDeviceName && device->getTypeName() == lastTypeName
               && juce::exactlyEqual (device->getCurrentSampleRate(), lastRate)
               && device->getCurrentBufferSizeSamples() == lastBlock;
    }

    bool EngineHost::isSettled() const
    {
        auto* device = engine->getDeviceManager().deviceManager.getCurrentAudioDevice();
        return settled && device != nullptr && isLastSeen (device);
    }

    void EngineHost::whenSettled (std::function<void()> fn)
    {
        JUCE_ASSERT_MESSAGE_THREAD

        if (isSettled())
            fn();
        else
            waiting.push_back (std::move (fn));
    }

    void EngineHost::notifyIfChanged()
    {
        const auto s = status();

        if (lastNotified.has_value() && s.sameExceptCounters (*lastNotified))
            return;

        // Whoever moved the output (the app, or JUCE on its own when CoreAudio drops a device),
        // the log says the chosen device is missing, as the panel does.
        const bool fallbackIsNew = s.state == AudioState::fallback
                                   && (! lastNotified.has_value() || lastNotified->state != AudioState::fallback
                                       || lastNotified->type != s.type || lastNotified->device != s.device);
        if (fallbackIsNew)
            log (s.message);

        lastNotified = s;
        if (onStatusChanged != nullptr)
            onStatusChanged (s);
    }
}
