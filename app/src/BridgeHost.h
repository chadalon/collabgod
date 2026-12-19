// CollabGod. Copyright (C) 2026 chadalon and contributors.
// SPDX-License-Identifier: GPL-3.0-or-later

#pragma once

#include "BridgeContract.h"

#include <functional>
#include <map>
#include <optional>

namespace collabgod
{
    class EngineHost;
    class EngineProjection;
    class EngineTransport;
    class ProjectHost;
    class SampleHost;
    struct AudioStatus;

    struct HostSettings
    {
        /** The page comes from a folder on disk and reloads when it changes. */
        bool development = false;
        /** ADR-0016: pull, chosen from the comparison on both real machines. */
        bridge::FrameDelivery frameDelivery = bridge::FrameDelivery::pull;
        bool showDiagnostics = false;
        bool selfCheck = false;
    };

    /**
        The app's side of the bridge contract: what it answers when the page calls, the
        frames it sends, and what it does with commands. It knows nothing of the window or
        the web view, so the contract tests drive it directly.

        Everything here runs on the message thread.
    */
    class BridgeHost final : public bridge::Handlers
    {
    public:
        explicit BridgeHost (HostSettings);
        ~BridgeHost() override;

        // bridge::Handlers
        bridge::HostInfo hello() override;
        bridge::PingResult ping (const bridge::PingParams&) override;
        bridge::Frame pullFrame() override;
        bridge::FrameDeliverySetting setFrameDelivery (const bridge::FrameDeliverySetting&) override;
        bridge::AudioDevices audioDevices() override;
        bridge::AudioStatus chooseAudioOutput (const bridge::AudioChoice&) override;
        void log (const bridge::LogParams&) override;
        void reportDiagnostics (const bridge::Diagnostics&) override;
        void selfCheckDone (const bridge::SelfCheckReport&) override;
        bridge::EngineReadback engineReadback() override;
        void chooseProjectFile (const bridge::FileDialog&, bridge::Reply<bridge::ChosenFile>) override;
        void readProjectFile (const bridge::FilePath&, bridge::Reply<bridge::ProjectText>) override;
        void writeProjectFile (const bridge::ProjectSave&, bridge::Reply<bridge::SavedProject>) override;
        void readAppData (const bridge::AppDataRead&, bridge::Reply<bridge::AppDataText>) override;
        void writeAppData (const bridge::AppDataWrite&, bridge::Reply<void>) override;
        void statFiles (const bridge::FileStatsRequest&, bridge::Reply<bridge::FileStats>) override;
        bridge::NewProjectId newProjectId() override;
        bridge::Membership findMembership (const bridge::MembershipQuery&) override;
        void newMember (const bridge::NewMemberRequest&, bridge::Reply<bridge::NewMember>) override;
        void shareMembership (const bridge::MembershipShare&, bridge::Reply<void>) override;
        void analyseSample (const bridge::SamplePath&, bridge::Reply<bridge::SampleInfo>) override;
        void sampleLength (const bridge::SamplePath&, bridge::Reply<bridge::SampleLength>) override;
        void samplePeaks (const bridge::PeaksRequest&, bridge::Reply<bridge::SamplePeaks>) override;
        void chooseAudioFiles (const bridge::AudioFilesDialog&, bridge::Reply<bridge::AudioFiles>) override;
        bridge::AudioFiles droppedFiles (const bridge::DroppedFiles&) override;
        void setProjectState (const bridge::ProjectState&) override;
        void quit (const bridge::QuitRequest&) override;
        void probe (const bridge::ProbeCommand&) override;
        void trackAdd (const bridge::TrackAddCommand&) override;
        void trackMove (const bridge::TrackMoveCommand&) override;
        void trackRemove (const bridge::TrackRemoveCommand&) override;
        void clipAdd (const bridge::ClipAddCommand&) override;
        void clipSet (const bridge::ClipSetCommand&) override;
        void clipRemove (const bridge::ClipRemoveCommand&) override;
        void engineReset (const bridge::EngineResetCommand&) override;
        void timelineSet (const bridge::TimelineSetCommand&) override;
        void transportPlay (const bridge::TransportPlayCommand&) override;
        void transportStop (const bridge::TransportStopCommand&) override;
        void transportSeek (const bridge::TransportSeekCommand&) override;
        void transportLoop (const bridge::TransportLoopCommand&) override;
        void metronome (const bridge::MetronomeCommand&) override;
        void beginCommandBatch() override;
        void endCommandBatch() override;

        /** The audio engine whose output the page lists and chooses, or nullptr: without one
            (the contract tests) the page is told there is no audio output. It must outlive
            this host, or be set back to nullptr first. */
        void setEngine (EngineHost*);

        /** Where the engine commands go, or nullptr: without one (the contract tests) they are
            counted and do nothing, and the readback is empty. It must outlive this host, or be
            set back to nullptr first. */
        void setProjection (EngineProjection* p) { projection = p; }
        /** Where the transport commands go, or nullptr: without one (the contract tests) they are
            counted and do nothing, and frames say the transport is stopped at 0. It must outlive
            this host, or be set back to nullptr first. */
        void setTransport (EngineTransport* t) { transport = t; }
        /** Where projects are saved and opened, and what this install keeps in its data folder, or
            nullptr: without it (some contract tests) every project function is refused. It must
            outlive this host, or be set back to nullptr first. */
        void setProjects (ProjectHost*);
        /** Where audio files are read, or nullptr: without it (some contract tests) every sample function
            is refused. It must outlive this host, or be set back to nullptr first. */
        void setSamples (SampleHost* s) { samples = s; }

        /** Called when the page's project changes title or saved state. */
        std::function<void (const bridge::ProjectState&)> onProjectState;

        /** Called when the page asks to quit: with true to ask first as the close button does, with
            false to quit now. */
        std::function<void (bool ask)> onQuit;

        /** Called to send closeRequested to the page. */
        std::function<void()> onCloseRequested;

        /** Called to send filesDropped to the page. In the bridge self-check, droppedFiles sends it too,
            with the same paths, so the page's side of a drop in WKWebView is exercised everywhere. */
        std::function<void (const bridge::FilesDropped&)> onFilesDropped;

        /** Whether closing must ask the page first: it is loaded and says its project has unsaved changes. */
        bool mustAskBeforeClosing() const { return pageReady && projectState.unsaved; }

        /** The window was closed, or the app asked to quit, with unsaved changes: the page is told and
            asks the person. It calls quit if it should go ahead. */
        void requestClose() const;

        const bridge::ProjectState& currentProjectState() const { return projectState; }

        /** Called with the audio status whenever it changes, once the page has said hello. */
        std::function<void (const bridge::AudioStatus&)> onAudioChanged;

        /** The next frame, numbered. */
        bridge::Frame buildFrame();

        /** Whether frames should be pushed now: the page has said hello and asked for push. */
        bool shouldPush() const { return pageReady && delivery == bridge::FrameDelivery::push; }

        /** The page is being reloaded; nothing is pushed until it says hello again. */
        void pageUnloaded()
        {
            pageReady = false;
            projectState.unsaved = false;
        }

        bridge::FrameDelivery frameDelivery() const { return delivery; }

        /** The page's latest diagnostics, once it has sent some. */
        const std::optional<bridge::Diagnostics>& latestDiagnostics() const { return diagnostics; }

        /** Functions and commands in the contract that the page has not used since the app started. */
        juce::StringArray unused() const;

        /** Called when the page reports its self-check, with whether it passed on both sides. */
        std::function<void (bool passed)> onSelfCheckDone;

        /** Milliseconds since this host was made. */
        double hostTimeMs() const;

        /** One line summarising diagnostics, for the log. */
        static juce::String summarise (const bridge::Diagnostics&);

    private:
        void count (const char* name) { ++calls[name]; }

        const HostSettings settings;
        const double startMs;
        bridge::FrameDelivery delivery;
        bool pageReady = false;
        juce::int64 seq = 0;
        juce::int64 lastProbe = -1;
        std::optional<bridge::Diagnostics> diagnostics;
        std::map<juce::String, int> calls;
        EngineHost* engine = nullptr;
        EngineProjection* projection = nullptr;
        EngineTransport* transport = nullptr;
        ProjectHost* projects = nullptr;
        SampleHost* samples = nullptr;
        bridge::ProjectState projectState;

        JUCE_DECLARE_NON_COPYABLE (BridgeHost)
    };

    /** The audio status and choice as the bridge carries them. */
    bridge::AudioStatus toBridge (const AudioStatus&);

    /** The web view this platform uses. */
    bridge::WebView platformWebView();
}
