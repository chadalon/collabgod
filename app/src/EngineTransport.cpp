// CollabGod. Copyright (C) 2026 chadalon and contributors.
// SPDX-License-Identifier: GPL-3.0-or-later

#include "EngineTransport.h"
#include "EngineHost.h"
#include "Log.h"

#include <cmath>

namespace te = tracktion;

namespace collabgod
{
    namespace
    {
        constexpr int pollIntervalMs = 20;

        double nowMs()
        {
            return juce::Time::getMillisecondCounterHiRes();
        }

        bool finite (double v)
        {
            return std::isfinite (v);
        }
    }

    EngineTransport::EngineTransport (EngineHost& h)
        : host (h),
          edit (h.getEdit()),
          alive (std::make_shared<EngineTransport*> (this))
    {
        auto& transport = edit.getTransport();
        transport.looping = false;
        transport.setLoopRange ({ te::TimePosition(), te::TimePosition::fromSeconds (defaultLoopEnd) });

        // The click follows the tempo sequence the projection sets (timelineSet), and accents
        // the first beat of each bar. Off until the person turns it on.
        edit.clickTrackEnabled = false;
        edit.clickTrackEmphasiseBars = true;
        edit.clickTrackRecordingOnly = false;

        startTimer (pollIntervalMs);
    }

    EngineTransport::~EngineTransport()
    {
        stopTimer();
        *alive = nullptr;
    }

    void EngineTransport::refuse (const juce::String& why)
    {
        throw Refusal (why.toStdString());
    }

    //==============================================================================
    void EngineTransport::play()
    {
        wantPlaying = true;
        stoppedSince = -1.0;
        if (edit.getTransport().isPlaying())
            return;
        lastPlaying = edit.getTransport().getPosition().inSeconds();
        playWhenSettled();
    }

    void EngineTransport::playWhenSettled()
    {
        const auto mine = ++request;
        waiting = true;
        std::weak_ptr<EngineTransport*> self = alive;
        host.whenSettled (
            [self, mine]
            {
                const auto owner = self.lock();
                if (owner == nullptr || *owner == nullptr)
                    return;
                auto& t = **owner;
                if (t.request != mine || ! t.wantPlaying)
                    return;
                t.waiting = false;
                t.startNow();
            });
    }

    void EngineTransport::startNow()
    {
        auto& transport = edit.getTransport();
        transport.ensureContextAllocated();
        transport.play (false);
        stoppedSince = -1.0;
    }

    void EngineTransport::stop()
    {
        wantPlaying = false;
        waiting = false;
        ++request;
        stoppedSince = -1.0;
        auto& transport = edit.getTransport();
        if (transport.isPlaying())
        {
            // Stops where it is heard, so the playhead the page shows is where play goes on from.
            const auto at = audiblePosition();
            transport.stop (false, false);
            transport.setPosition (te::TimePosition::fromSeconds (at));
        }
    }

    void EngineTransport::seek (double seconds)
    {
        if (! finite (seconds) || seconds < 0.0)
            refuse ("the playhead must be at 0 seconds or more");
        auto& transport = edit.getTransport();
        transport.setPosition (te::TimePosition::fromSeconds (seconds));
        lastPlaying = seconds;
        // Playing, the audio thread takes the new position at its next block. Until then the
        // context reports where it was, which must not be taken as where to stop or play again.
        seekTarget = seconds;
        seekedAt = transport.isPlaying() ? nowMs() : -1.0;
    }

    bool EngineTransport::seekPending() const
    {
        if (seekedAt < 0.0 || nowMs() - seekedAt >= seekHoldMs)
            return false;
        auto* context = edit.getTransport().getCurrentPlaybackContext();
        if (context == nullptr)
            return false;
        // Pending until the audio's playhead is at the target or a little past it.
        const auto at = context->getPosition().inSeconds();
        return at < seekTarget - 1.0e-6 || at >= seekTarget + 0.5;
    }

    void EngineTransport::setLoop (bool looping, double start, double end)
    {
        if (! finite (start) || ! finite (end) || start < 0.0 || end <= start)
            refuse ("a loop must start at 0 seconds or more and end after it starts");
        auto& transport = edit.getTransport();
        transport.setLoopRange ({ te::TimePosition::fromSeconds (start), te::TimePosition::fromSeconds (end) });
        if (transport.looping.get() != looping)
            transport.looping = looping;

        // Tracktion passes the loop to the playing playhead only every tenth tick of its
        // transport's timer, which can be most of a second; the person expects it at once.
        // This is what that sync does, done now.
        if (auto* context = transport.getCurrentPlaybackContext())
            if (auto* playhead = context->getNodePlayHead())
            {
                const auto rate = context->getSampleRate();
                playhead->setLoopRange (looping, looping ? te::toSamples (transport.getLoopRange(), rate)
                                                         : juce::Range<int64_t>());
            }
    }

    void EngineTransport::setMetronome (bool on)
    {
        if (edit.clickTrackEnabled.get() != on)
            edit.clickTrackEnabled = on;
    }

    //==============================================================================
    double EngineTransport::audiblePosition() const
    {
        return seekPending() ? seekTarget : playedPosition();
    }

    double EngineTransport::playedPosition() const
    {
        auto& transport = edit.getTransport();
        auto* context = transport.getCurrentPlaybackContext();
        if (context == nullptr || ! transport.isPlaying())
            return transport.getPosition().inSeconds();

        // The playhead as of the latest audio block, less what has yet to come out of the
        // graph and the output. Tracktion's own getAudibleTimelineTime is not kept up to date.
        double latency = context->getLatencySamples() / juce::jmax (1.0, context->getSampleRate());
        if (auto* device = host.getDeviceManager().getCurrentAudioDevice())
            latency += device->getOutputLatencyInSamples() / juce::jmax (1.0, device->getCurrentSampleRate());

        auto position = context->getPosition().inSeconds() - latency;
        if (transport.looping.get())
        {
            const auto loop = transport.getLoopRange();
            const auto start = loop.getStart().inSeconds(), end = loop.getEnd().inSeconds();
            // Just after the loop went back, what is heard is still the end of the loop.
            if (position < start && context->getPosition().inSeconds() >= start && end > start)
                position = end - (start - position);
        }
        return juce::jmax (0.0, position);
    }

    EngineTransport::State EngineTransport::state() const
    {
        const auto& transport = edit.getTransport();
        State s;
        s.playing = transport.isPlaying();
        s.waiting = waiting;
        s.position = audiblePosition();
        s.looping = transport.looping.get();
        const auto loop = transport.getLoopRange();
        s.loopStart = loop.getStart().inSeconds();
        s.loopEnd = loop.getEnd().inSeconds();
        s.metronome = edit.clickTrackEnabled.get();
        s.resumes = resumes;
        return s;
    }

    //==============================================================================
    void EngineTransport::poll()
    {
        auto& transport = edit.getTransport();
        if (transport.isPlaying())
        {
            lastPlaying = audiblePosition();
            if (! seekPending())
                seekedAt = -1.0;
            stoppedSince = -1.0;
            return;
        }

        if (! wantPlaying || waiting)
            return;

        // Stopped while the person wants it playing, and not by them: Tracktion stops the
        // transport when a MIDI device scan finds a change (#101) and when the output restarts.
        const auto now = nowMs();
        if (stoppedSince < 0.0)
        {
            stoppedSince = now;
            return;
        }
        if (now - stoppedSince < stoppedForMs)
            return;

        ++resumes;
        log ("The transport stopped without being asked at " + juce::String (lastPlaying, 3)
             + " s; playing again from there once the engine has settled (" + juce::String (resumes)
             + " so far, #125)");
        transport.setPosition (te::TimePosition::fromSeconds (lastPlaying));
        stoppedSince = -1.0;
        playWhenSettled();
    }
}
