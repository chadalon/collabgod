// CollabGod. Copyright (C) 2026 chadalon and contributors.
// SPDX-License-Identifier: GPL-3.0-or-later

#include "BridgeHost.h"
#include "EngineHost.h"
#include "EngineProjection.h"
#include "EngineTransport.h"
#include "Log.h"
#include "ProjectHost.h"
#include "Samples.h"

#include <limits>
#include <stdexcept>

namespace collabgod
{
    bridge::WebView platformWebView()
    {
#if JUCE_WINDOWS
        return bridge::WebView::WebView2;
#elif JUCE_MAC
        return bridge::WebView::WKWebView;
#else
        return bridge::WebView::WebKitGTK;
#endif
    }

    namespace
    {
        bridge::AudioChoice choiceToBridge (const AudioChoice& c)
        {
            return { c.type, c.device, c.sampleRate, c.bufferSize, c.audioThreads };
        }

        AudioChoice fromBridge (const bridge::AudioChoice& c)
        {
            // Outside int's range is outside any device's, and is read as "the default".
            const auto toInt = [] (juce::int64 v)
            { return v > 0 && v <= std::numeric_limits<int>::max() ? static_cast<int> (v) : 0; };
            return { c.type, c.device, c.sampleRate, toInt (c.bufferSize), toInt (c.audioThreads) };
        }

        bridge::AudioState stateToBridge (AudioState state)
        {
            switch (state)
            {
                case AudioState::open:     return bridge::AudioState::open;
                case AudioState::fallback: return bridge::AudioState::fallback;
                case AudioState::none:     return bridge::AudioState::none;
            }
            return bridge::AudioState::none;
        }
    }

    bridge::AudioStatus toBridge (const AudioStatus& s)
    {
        bridge::AudioStatus out;
        out.state = stateToBridge (s.state);
        out.type = s.type;
        out.device = s.device;
        out.sampleRate = s.sampleRate;
        out.bufferSize = s.bufferSize;
        out.outputLatencyMs = s.outputLatencyMs;
        for (const auto rate : s.sampleRates)
            out.sampleRates.push_back (rate);
        for (const auto size : s.bufferSizes)
            out.bufferSizes.push_back (size);
        out.chosen = choiceToBridge (s.chosen);
        out.audioThreads = s.audioThreads;
        out.cpus = s.cpus;
        out.settled = s.settled;
        out.lateCallbacks = s.lateCallbacks;
        out.deviceDropouts = s.deviceDropouts;
        out.message = s.message;
        return out;
    }

    namespace
    {
        /** What the page is told when the app has no audio engine (the contract tests). */
        bridge::AudioStatus noEngine()
        {
            AudioStatus s;
            s.message = "The app was started without an audio engine";
            return collabgod::toBridge (s);
        }
    }

    BridgeHost::BridgeHost (HostSettings s)
        : settings (s),
          startMs (juce::Time::getMillisecondCounterHiRes()),
          delivery (s.frameDelivery)
    {
    }

    double BridgeHost::hostTimeMs() const
    {
        return juce::Time::getMillisecondCounterHiRes() - startMs;
    }

    bridge::HostInfo BridgeHost::hello()
    {
        count ("hello");

        if (! pageReady)
            collabgod::log ("Page connected over the bridge (" + bridge::toString (platformWebView()) + ", frames "
                            + bridge::toString (delivery) + ")");

        pageReady = true;

        bridge::HostInfo info;
        info.contractVersion = bridge::contractVersion;
        info.appVersion = JUCE_APPLICATION_VERSION_STRING;
        info.platform = juce::SystemStats::getOperatingSystemName();
        info.webView = platformWebView();
        info.juceVersion = juce::SystemStats::getJUCEVersion();
        info.engineVersion = juce::String (COLLABGOD_TRACKTION_COMMIT).substring (0, 12);
        info.development = settings.development;
        info.frameDelivery = delivery;
        info.showDiagnostics = settings.showDiagnostics;
        info.selfCheck = settings.selfCheck;
        return info;
    }

    bridge::PingResult BridgeHost::ping (const bridge::PingParams& params)
    {
        count ("ping");
        return { params.sentAtMs, hostTimeMs() };
    }

    BridgeHost::~BridgeHost()
    {
        setEngine (nullptr);
    }

    void BridgeHost::setEngine (EngineHost* e)
    {
        if (engine != nullptr)
            engine->onStatusChanged = nullptr;

        engine = e;

        if (engine != nullptr)
        {
            engine->onStatusChanged = [this] (const AudioStatus& status)
            {
                if (pageReady && onAudioChanged != nullptr)
                    onAudioChanged (toBridge (status));
            };
        }
    }

    bridge::Frame BridgeHost::buildFrame()
    {
        bridge::Frame frame;
        frame.seq = seq++;
        frame.hostTimeMs = hostTimeMs();
        frame.lastProbe = lastProbe;
        frame.lateCallbacks = engine != nullptr ? engine->lateCallbacks() : 0;
        if (transport != nullptr)
        {
            const auto t = transport->state();
            frame.transport = { t.playing,   t.waiting, t.position,  t.looping,
                                t.loopStart, t.loopEnd, t.metronome, t.resumes };
        }
        else
        {
            frame.transport.loopEnd = EngineTransport::defaultLoopEnd;
        }
        return frame;
    }

    bridge::AudioDevices BridgeHost::audioDevices()
    {
        count ("audioDevices");
        bridge::AudioDevices devices;

        if (engine == nullptr)
        {
            devices.status = noEngine();
            return devices;
        }

        for (const auto& type : engine->deviceTypes (true))
        {
            bridge::AudioDeviceType t;
            t.name = type.name;
            for (const auto& name : type.devices)
                t.devices.push_back (name);
            devices.types.push_back (std::move (t));
        }

        devices.status = toBridge (engine->status());
        return devices;
    }

    bridge::AudioStatus BridgeHost::chooseAudioOutput (const bridge::AudioChoice& choice)
    {
        count ("chooseAudioOutput");

        if (engine == nullptr)
            return noEngine();

        return toBridge (engine->choose (fromBridge (choice)));
    }

    bridge::Frame BridgeHost::pullFrame()
    {
        count ("pullFrame");
        return buildFrame();
    }

    bridge::FrameDeliverySetting BridgeHost::setFrameDelivery (const bridge::FrameDeliverySetting& setting)
    {
        count ("setFrameDelivery");

        if (setting.frameDelivery != delivery)
            collabgod::log ("Frames are now " + bridge::toString (setting.frameDelivery));

        delivery = setting.frameDelivery;
        return { delivery };
    }

    void BridgeHost::log (const bridge::LogParams& params)
    {
        count ("log");
        collabgod::log ("page " + bridge::toString (params.level) + ": " + params.message);
    }

    juce::String BridgeHost::summarise (const bridge::Diagnostics& d)
    {
        const auto timings = [] (const bridge::Timings& t)
        {
            return t.samples == 0
                       ? juce::String ("no samples")
                       : "median " + juce::String (t.medianMs, 2) + " ms, p95 " + juce::String (t.p95Ms, 2)
                             + " ms, max " + juce::String (t.maxMs, 2) + " ms (" + juce::String (t.samples) + ")";
        };

        return "frames " + bridge::toString (d.frameDelivery) + ", " + juce::String (d.framesPerSecond, 1) + " fps, "
               + juce::String (d.staleFrames) + " of " + juce::String (d.drawnFrames)
               + " drawn frames without new data; " + "bridge round trip " + timings (d.roundTrip) + "; probe "
               + timings (d.probe) + "; " + juce::String (d.commands) + " commands in "
               + juce::String (d.commandBatches) + " batches";
    }

    void BridgeHost::reportDiagnostics (const bridge::Diagnostics& d)
    {
        count ("reportDiagnostics");
        diagnostics = d;
        collabgod::log ("Diagnostics: " + summarise (d));
    }

    juce::StringArray BridgeHost::unused() const
    {
        juce::StringArray names;

        const auto check = [&] (const char* name)
        {
            const auto it = calls.find (name);
            if (it == calls.end() || it->second == 0)
                names.add (name);
        };

        for (const auto* name : bridge::functionNames)
            check (name);
        for (const auto* name : bridge::commandNames)
            check (name);

        return names;
    }

    void BridgeHost::selfCheckDone (const bridge::SelfCheckReport& report)
    {
        count ("selfCheckDone");

        bool passed = report.passed;
        collabgod::log ("Self-check from the page: " + juce::String (report.checks) + " checks, "
                        + (report.passed ? "passed" : "FAILED"));

        for (const auto& failure : report.failures)
            collabgod::log ("  FAIL " + failure);

        collabgod::log ("  " + summarise (report.diagnostics));

        // The app's half: every function and command crossed the real bridge into here.
        for (const auto& name : unused())
        {
            collabgod::log ("  FAIL the app never received " + name);
            passed = false;
        }

        if (onSelfCheckDone != nullptr)
            onSelfCheckDone (passed);
    }

    // ------------------------------------------------------------------ projects

    void BridgeHost::setProjects (ProjectHost* p)
    {
        projects = p;
    }

    namespace
    {
        constexpr const char* noProjects = "the app was started without a place for projects";
    }

    void BridgeHost::chooseProjectFile (const bridge::FileDialog& params, bridge::Reply<bridge::ChosenFile> reply)
    {
        count ("chooseProjectFile");
        if (projects == nullptr)
        {
            reply.fail (noProjects);
            return;
        }
        projects->chooseProjectFile (params, reply);
    }

    void BridgeHost::readProjectFile (const bridge::FilePath& params, bridge::Reply<bridge::ProjectText> reply)
    {
        count ("readProjectFile");
        if (projects == nullptr)
        {
            reply.fail (noProjects);
            return;
        }
        projects->readProjectFile (params, reply);
    }

    void BridgeHost::writeProjectFile (const bridge::ProjectSave& params, bridge::Reply<bridge::SavedProject> reply)
    {
        count ("writeProjectFile");
        if (projects == nullptr)
        {
            reply.fail (noProjects);
            return;
        }
        projects->writeProjectFile (params, reply);
    }

    void BridgeHost::readAppData (const bridge::AppDataRead& params, bridge::Reply<bridge::AppDataText> reply)
    {
        count ("readAppData");
        if (projects == nullptr)
        {
            reply.fail (noProjects);
            return;
        }
        projects->readAppData (params, reply);
    }

    void BridgeHost::writeAppData (const bridge::AppDataWrite& params, bridge::Reply<void> reply)
    {
        count ("writeAppData");
        if (projects == nullptr)
        {
            reply.fail (noProjects);
            return;
        }
        projects->writeAppData (params, reply);
    }

    void BridgeHost::statFiles (const bridge::FileStatsRequest& params, bridge::Reply<bridge::FileStats> reply)
    {
        count ("statFiles");
        if (projects == nullptr)
        {
            reply.fail (noProjects);
            return;
        }
        projects->statFiles (params, reply);
    }

    namespace
    {
        constexpr const char* noSamples = "the app was started without a way to read samples";
    }

    void BridgeHost::analyseSample (const bridge::SamplePath& params, bridge::Reply<bridge::SampleInfo> reply)
    {
        count ("analyseSample");
        if (samples == nullptr)
        {
            reply.fail (noSamples);
            return;
        }
        samples->analyseSample (params, reply);
    }

    void BridgeHost::sampleLength (const bridge::SamplePath& params, bridge::Reply<bridge::SampleLength> reply)
    {
        count ("sampleLength");
        if (samples == nullptr)
        {
            reply.fail (noSamples);
            return;
        }
        samples->sampleLength (params, reply);
    }

    void BridgeHost::samplePeaks (const bridge::PeaksRequest& params, bridge::Reply<bridge::SamplePeaks> reply)
    {
        count ("samplePeaks");
        if (samples == nullptr)
        {
            reply.fail (noSamples);
            return;
        }
        samples->samplePeaks (params, reply);
    }

    void BridgeHost::chooseAudioFiles (const bridge::AudioFilesDialog& params, bridge::Reply<bridge::AudioFiles> reply)
    {
        count ("chooseAudioFiles");
        if (samples == nullptr)
        {
            reply.fail (noSamples);
            return;
        }
        samples->chooseAudioFiles (params, reply);
    }

    bridge::AudioFiles BridgeHost::droppedFiles (const bridge::DroppedFiles& params)
    {
        count ("droppedFiles");
        // WebView2 filled these in from the File objects the page posted (cmake/JucePatches.cmake). Only
        // full paths: anything else did not come from the web view.
        bridge::AudioFiles files;
        for (const auto& path : params.files)
            if (juce::File::isAbsolutePath (path))
                files.paths.push_back (path);
        if (settings.selfCheck && onFilesDropped != nullptr && ! files.paths.empty())
        {
            bridge::FilesDropped dropped;
            dropped.paths = files.paths;
            onFilesDropped (dropped);
        }
        return files;
    }

    bridge::NewProjectId BridgeHost::newProjectId()
    {
        count ("newProjectId");
        if (projects == nullptr)
            throw std::runtime_error (noProjects);
        return ProjectHost::newProjectId();
    }

    bridge::Membership BridgeHost::findMembership (const bridge::MembershipQuery& params)
    {
        count ("findMembership");
        if (projects == nullptr)
            throw std::runtime_error (noProjects);
        return projects->findMembership (params);
    }

    void BridgeHost::newMember (const bridge::NewMemberRequest& params, bridge::Reply<bridge::NewMember> reply)
    {
        count ("newMember");
        if (projects == nullptr)
        {
            reply.fail (noProjects);
            return;
        }
        projects->newMember (params, reply);
    }

    void BridgeHost::shareMembership (const bridge::MembershipShare& params, bridge::Reply<void> reply)
    {
        count ("shareMembership");
        if (projects == nullptr)
        {
            reply.fail (noProjects);
            return;
        }
        projects->shareMembership (params, reply);
    }

    void BridgeHost::setProjectState (const bridge::ProjectState& state)
    {
        count ("setProjectState");
        if (state.unsaved != projectState.unsaved)
            collabgod::log (state.unsaved ? "The project has unsaved changes" : "The project is saved");
        projectState = state;
        if (onProjectState != nullptr)
            onProjectState (projectState);
    }

    void BridgeHost::quit (const bridge::QuitRequest& request)
    {
        count ("quit");
        // After this call has been answered, so the page hears back before the app goes.
        juce::MessageManager::callAsync (
            [cb = onQuit, ask = request.ask]
            {
                if (cb != nullptr)
                    cb (ask);
            });
    }

    void BridgeHost::requestClose() const
    {
        collabgod::log ("Asking the page before closing: the project has unsaved changes");
        if (onCloseRequested != nullptr)
            onCloseRequested();
    }

    void BridgeHost::probe (const bridge::ProbeCommand& command)
    {
        count ("probe");
        lastProbe = command.id;
    }

    //==============================================================================
    // The engine projection (#29). The page works out every command; the projection carries
    // each out or refuses it, which throws and ends the batch (bridge::dispatch).

    namespace
    {
        template<typename Command>
        EngineProjection::ClipValues valuesOf (const Command& c)
        {
            return { c.id,     c.trackId, c.start,   c.length,      c.offset,
                     c.gainDb, c.fadeIn,  c.fadeOut, c.fadeInCurve, c.fadeOutCurve };
        }

        bridge::Timings toBridge (const EngineProjection::Timing& t)
        {
            return { t.samples, t.medianMs, t.p95Ms, t.maxMs };
        }
    }

    void BridgeHost::beginCommandBatch()
    {
        if (projection != nullptr)
            projection->beginBatch();
    }

    void BridgeHost::endCommandBatch()
    {
        if (projection != nullptr)
            projection->endBatch();
    }

    void BridgeHost::trackAdd (const bridge::TrackAddCommand& c)
    {
        count ("trackAdd");
        if (projection != nullptr)
            projection->trackAdd (c.id, c.after);
    }

    void BridgeHost::trackMove (const bridge::TrackMoveCommand& c)
    {
        count ("trackMove");
        if (projection != nullptr)
            projection->trackMove (c.id, c.after);
    }

    void BridgeHost::trackRemove (const bridge::TrackRemoveCommand& c)
    {
        count ("trackRemove");
        if (projection != nullptr)
            projection->trackRemove (c.id);
    }

    void BridgeHost::clipAdd (const bridge::ClipAddCommand& c)
    {
        count ("clipAdd");
        if (projection != nullptr)
            projection->clipAdd (valuesOf (c), c.sampleHash, c.file);
    }

    void BridgeHost::clipSet (const bridge::ClipSetCommand& c)
    {
        count ("clipSet");
        if (projection != nullptr)
            projection->clipSet (valuesOf (c));
    }

    void BridgeHost::clipRemove (const bridge::ClipRemoveCommand& c)
    {
        count ("clipRemove");
        if (projection != nullptr)
            projection->clipRemove (c.id);
    }

    void BridgeHost::engineReset (const bridge::EngineResetCommand& c)
    {
        count ("engineReset");
        if (projection != nullptr)
            projection->reset (c.reason);
    }

    void BridgeHost::timelineSet (const bridge::TimelineSetCommand& c)
    {
        count ("timelineSet");
        // Outside int's range is outside what the engine takes, and it says so.
        const auto toInt = [] (juce::int64 v) { return static_cast<int> (juce::jlimit<juce::int64> (-1, 1 << 20, v)); };
        if (projection != nullptr)
            projection->timelineSet ({ c.tempo, toInt (c.numerator), toInt (c.denominator) });
    }

    void BridgeHost::transportPlay (const bridge::TransportPlayCommand&)
    {
        count ("transportPlay");
        if (transport != nullptr)
            transport->play();
    }

    void BridgeHost::transportStop (const bridge::TransportStopCommand&)
    {
        count ("transportStop");
        if (transport != nullptr)
            transport->stop();
    }

    void BridgeHost::transportSeek (const bridge::TransportSeekCommand& c)
    {
        count ("transportSeek");
        if (transport != nullptr)
            transport->seek (c.position);
    }

    void BridgeHost::transportLoop (const bridge::TransportLoopCommand& c)
    {
        count ("transportLoop");
        if (transport != nullptr)
            transport->setLoop (c.looping, c.start, c.end);
    }

    void BridgeHost::metronome (const bridge::MetronomeCommand& c)
    {
        count ("metronome");
        if (transport != nullptr)
            transport->setMetronome (c.on);
    }

    bridge::EngineReadback BridgeHost::engineReadback()
    {
        count ("engineReadback");
        bridge::EngineReadback out;
        out.timeline = { 120.0, 4, 4 };
        if (projection == nullptr)
            return out;

        for (const auto& track : projection->readback())
        {
            bridge::EngineTrackState t;
            t.id = track.id;
            for (const auto& clip : track.clips)
            {
                bridge::EngineClipState c;
                const auto& v = clip.values;
                c.id = v.id;
                c.trackId = v.trackId;
                c.start = v.start;
                c.length = v.length;
                c.offset = v.offset;
                c.gainDb = v.gainDb;
                c.fadeIn = v.fadeIn;
                c.fadeOut = v.fadeOut;
                c.fadeInCurve = v.fadeInCurve;
                c.fadeOutCurve = v.fadeOutCurve;
                c.sampleHash = clip.sampleHash;
                c.file = clip.file;
                c.playable = clip.playable;
                t.clips.push_back (std::move (c));
            }
            out.tracks.push_back (std::move (t));
        }

        const auto timeline = projection->timeline();
        out.timeline = { timeline.tempo, timeline.numerator, timeline.denominator };

        const auto s = projection->stats();
        out.stats.batches = s.batches;
        out.stats.commands = s.commands;
        out.stats.refused = s.refused;
        out.stats.lastRefusal = s.lastRefusal;
        out.stats.apply = toBridge (s.apply);
        out.stats.rebuild = toBridge (s.rebuild);
        out.stats.fades = s.fades;
        out.stats.fading = s.fading;
        return out;
    }
}
