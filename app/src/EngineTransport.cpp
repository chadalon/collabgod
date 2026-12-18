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

        /** Puts the node playhead's count back to where the playhead is in its loop now, which
            moves nothing under the loop it has, so that a new loop range or the loop turned off
            does not move it either. The playhead counts on past the loop's end and wraps the
            count into the loop each time it is read: once it has gone round, the count is past
            the end, a new range wrapped it somewhere else, and with the loop off it jumped on
            by the loops it had played (dragging an end of the loop dragged the playhead with it).

            The audio thread moves the playhead's reference on at the start of each block, and
            `overridePosition` reads it again to pin the position to it: a block starting between
            the reading here and the override would set the playhead back a block, and that
            block would play twice. So the playhead is read once, each try works from that one
            reading, and it tries again if the reference moved during a try. */
        void keepPlace (te::graph::PlayHead& playhead)
        {
            const auto readAt = playhead.getReferenceSampleRange().getStart();
            const auto counted = playhead.referenceSamplePositionToTimelinePositionUnlooped (readAt);
            const auto speed = playhead.isPlaying() ? 1 : 0;
            for (int tries = 0; tries < 4; ++tries)
            {
                const auto now = playhead.getReferenceSampleRange().getStart();
                auto place = counted + (now - readAt) * speed;
                // As the playhead reads it (`referenceSamplePositionToTimelinePosition`).
                if (playhead.isLooping() && ! playhead.isRollingIntoLoop())
                    place = te::graph::PlayHead::linearPositionToLoopPosition (place, playhead.getLoopRange());
                playhead.overridePosition (place);
                if (playhead.getReferenceSampleRange().getStart() == now)
                    return;
            }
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
        lastPlaying = startFrom;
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
        const auto from = startFrom;
        // Tracktion's loop would start play at the loop's start from outside it.
        if (transport.looping.get())
            transport.looping = false;
        transport.ensureContextAllocated();
        // Put there now: Tracktion plays from its own position, which may have gone back (startFrom).
        transport.setPosition (te::TimePosition::fromSeconds (from));
        transport.play (false);
        if (auto* context = transport.getCurrentPlaybackContext())
            loopPlayhead (loopsFrom (from),
                          te::toSamples (te::TimePosition::fromSeconds (from), context->getSampleRate()));
        if (loopsFrom (from))
            transport.looping = true;
        heardFrom = from;
        heardInLoop = false;
        // Play starts where it was asked to, and what is heard from there is heardFrom's: no seek
        // made before it is on its way any more (#223).
        seekedAt = -1.0;
        stoppedSince = -1.0;
        if (auto* context = transport.getCurrentPlaybackContext())
            knownRate = context->getSampleRate();
    }

    bool EngineTransport::loopsFrom (double seconds) const
    {
        return loopOn && seconds < loopEnd;
    }

    void EngineTransport::loopPlayhead (bool loops, int64_t samples)
    {
        auto* context = edit.getTransport().getCurrentPlaybackContext();
        auto* playhead = context != nullptr ? context->getNodePlayHead() : nullptr;
        if (playhead == nullptr)
            return;
        // A position on its way to the audio thread, from play or a seek, sets the count afresh
        // at the next block, and the audio thread could take it during keepPlace, which would
        // put back where the playhead was before it.
        const bool placing = context->getPendingPositionChange().has_value();
        if (! loops)
        {
            if (playhead->isLooping() && ! placing)
                keepPlace (*playhead);
            playhead->setLoopRange (false, {}, false);
            return;
        }
        // The same range Tracktion's transport gives the playhead every tenth tick of its timer,
        // so that does not change it again.
        auto range = edit.getTransport().getLoopRange();
        range = range.withEnd (std::max (range.getEnd(), range.getStart() + te::TimeDuration::fromSeconds (0.001)));
        const auto samplesRange = te::toSamples (range, context->getSampleRate());
        if (playhead->isLooping() && playhead->getLoopRange() != samplesRange && ! placing)
            keepPlace (*playhead);
        playhead->setLoopRange (true, samplesRange, false);
        // Before the loop it plays into it; the playhead clamps into the loop otherwise.
        if (samples < samplesRange.getStart())
            playhead->setRollInToLoop (samples);
    }

    void EngineTransport::placePlaying (double seconds)
    {
        auto& transport = edit.getTransport();
        // Off first, so that Tracktion does not clamp the position into the loop.
        if (transport.looping.get())
            transport.looping = false;
        const auto target = te::TimePosition::fromSeconds (seconds);
        transport.setPosition (target);
        auto* context = transport.getCurrentPlaybackContext();
        // Tracktion posts a position to the playhead only when its own position value changes,
        // and while playing that value follows the playhead only on its timer: a seek back to
        // where play started would be dropped. Posting it again costs nothing.
        if (context != nullptr)
            context->postPosition (target);
        if (context != nullptr)
            loopPlayhead (loopsFrom (seconds),
                          te::toSamples (te::TimePosition::fromSeconds (seconds), context->getSampleRate()));
        if (loopsFrom (seconds))
            transport.looping = true;
    }

    void EngineTransport::stop()
    {
        const bool wasPlaying = wantPlaying;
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
            if (transport.looping.get())
                transport.looping = false;
            transport.setPosition (te::TimePosition::fromSeconds (at));
            loopPlayhead (false, 0);
            startFrom = at;
        }
        else if (wasPlaying)
        {
            // Waiting to play, or to play again after Tracktion stopped it: it stays where it was to.
            startFrom = lastPlaying;
        }
        heardFrom = -1.0;
        // Stopped where a seek not yet heard was going, if there was one (audiblePosition above):
        // that seek is done with (#223).
        seekedAt = -1.0;
    }

    void EngineTransport::seek (double seconds)
    {
        if (! finite (seconds) || seconds < 0.0)
            refuse ("the playhead must be at 0 seconds or more");
        auto& transport = edit.getTransport();
        const bool playing = transport.isPlaying();
        if (playing)
            placePlaying (seconds);
        else
            transport.setPosition (te::TimePosition::fromSeconds (seconds));
        startFrom = seconds;
        lastPlaying = seconds;
        // Playing, the audio thread takes the new position at its next block. Until then the
        // context reports where it was, which must not be taken as where to stop or play again.
        seekTarget = seconds;
        seekedAt = playing ? nowMs() : -1.0;
        heardFrom = playing ? seconds : -1.0;
        heardInLoop = false;
    }

    bool EngineTransport::seekPending() const
    {
        if (seekedAt < 0.0 || nowMs() - seekedAt >= seekHoldMs)
            return false;
        auto* context = edit.getTransport().getCurrentPlaybackContext();
        if (context == nullptr)
            return false;
        // Pending until the audio thread has taken the position Tracktion posted it. Only the seek's
        // own: play posts where it starts too, and coming back after Tracktion stopped it posts
        // where the audio stopped, which a seek long since heard must not be taken for (#223).
        const auto pending = context->getPendingPositionChange();
        return pending.has_value()
               && std::abs (pending->inSeconds() - seekTarget) < 0.5 / juce::jmax (1.0, context->getSampleRate());
    }

    void EngineTransport::setLoop (bool looping, double start, double end)
    {
        if (! finite (start) || ! finite (end) || start < 0.0 || end <= start)
            refuse ("a loop must start at 0 seconds or more and end after it starts");
        loopOn = looping;
        loopStart = start;
        loopEnd = end;
        heardInLoop = false;
        auto& transport = edit.getTransport();
        if (transport.looping.get())
            transport.looping = false;
        transport.setLoopRange ({ te::TimePosition::fromSeconds (start), te::TimePosition::fromSeconds (end) });
        if (! transport.isPlaying())
            return;

        // Tracktion passes the loop to the playing playhead only every tenth tick of its
        // transport's timer, which can be most of a second; the person expects it at once.
        // The playhead stays where it is: at the start of the latest block, which is also where
        // the node playhead counts from, so nothing jumps.
        auto* context = transport.getCurrentPlaybackContext();
        auto* playhead = context != nullptr ? context->getNodePlayHead() : nullptr;
        if (playhead == nullptr)
            return;
        // A seek in the same batch reaches the playhead only at its next block: the loop is
        // judged from where it goes. A tempo change sends one with the loop's new range, and
        // where the playhead was could be past the new end, which turned the loop off (#187).
        const auto at = seekPending()
                            ? te::toSamples (te::TimePosition::fromSeconds (seekTarget), context->getSampleRate())
                            : playhead->getPosition();
        const auto loops = loopsFrom (te::TimePosition::fromSamples (at, context->getSampleRate()).inSeconds());
        loopPlayhead (loops, at);
        if (loops)
            transport.looping = true;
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
        // Stopped: where play starts. While it should play, where it is to play from, or again from.
        // After the output's rate changed, until the poll puts the playhead back: where it was.
        if (context == nullptr || ! transport.isPlaying() || rateChanged())
            return wantPlaying ? lastPlaying : startFrom;

        // The playhead as of the latest audio block, less what has yet to come out of the
        // graph and the output. Tracktion's own getAudibleTimelineTime is not kept up to date.
        const auto playhead = context->getPosition().inSeconds();
        auto position = playhead - latencySeconds();
        // Just after play or a seek, what is heard is where it started, not the latency before it.
        if (heardFrom >= 0.0 && playhead >= heardFrom && position < heardFrom)
            position = heardFrom;
        else if (transport.looping.get())
        {
            const auto loop = transport.getLoopRange();
            const auto start = loop.getStart().inSeconds(), end = loop.getEnd().inSeconds();
            // Just after the loop went back, what is heard is still the end of the loop. Not
            // while playing into it from before it: what is heard then is before it (#187).
            if (heardInLoop && position < start && playhead >= start && end > start)
                position = end - (start - position);
        }
        if (transport.looping.get())
        {
            const auto loop = transport.getLoopRange();
            if (position >= loop.getStart().inSeconds() && position < loop.getEnd().inSeconds())
                heardInLoop = true;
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
        s.looping = loopOn;
        s.loopStart = loopStart;
        s.loopEnd = loopEnd;
        s.metronome = edit.clickTrackEnabled.get();
        s.resumes = resumes;
        return s;
    }

    double EngineTransport::latencySeconds() const
    {
        auto* context = edit.getTransport().getCurrentPlaybackContext();
        double latency =
            context == nullptr ? 0.0 : context->getLatencySamples() / juce::jmax (1.0, context->getSampleRate());
        if (auto* device = host.getDeviceManager().getCurrentAudioDevice())
            latency += device->getOutputLatencyInSamples() / juce::jmax (1.0, device->getCurrentSampleRate());
        return latency;
    }

    double EngineTransport::stoppedAt() const
    {
        auto* context = edit.getTransport().getCurrentPlaybackContext();
        if (context == nullptr)
            return -1.0;
        return juce::jmax (0.0, context->getPosition().inSeconds() - latencySeconds());
    }

    //==============================================================================
    bool EngineTransport::rateChanged() const
    {
        auto* context = edit.getTransport().getCurrentPlaybackContext();
        if (context == nullptr || knownRate <= 0.0)
            return false;
        return std::abs (context->getSampleRate() - knownRate) > 0.5;
    }

    void EngineTransport::poll()
    {
        auto& transport = edit.getTransport();
        if (rateChanged())
        {
            // The output restarted at another rate: put the playhead back where it was last heard,
            // counted at the new rate. Stopped by the person, where play starts is in seconds already.
            knownRate = transport.getCurrentPlaybackContext()->getSampleRate();
            if (wantPlaying)
            {
                log ("The output's rate changed to " + juce::String (knownRate) + " Hz; going on from "
                     + juce::String (lastPlaying, 3) + " s");
                seek (lastPlaying);
            }
        }
        if (transport.isPlaying())
        {
            lastPlaying = audiblePosition();
            if (! seekPending())
                seekedAt = -1.0;
            // Once the audio has played past where play or a seek started, the latency is behind it.
            if (heardFrom >= 0.0 && ! seekPending())
                if (auto* context = transport.getCurrentPlaybackContext())
                    if (playedPosition() > heardFrom || context->getPosition().inSeconds() < heardFrom)
                        heardFrom = -1.0;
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
            // The audio may have played on since the timer last saw it, if the message thread
            // was held up, as a MIDI device scan holds it before Tracktion stops (#101). Its
            // playhead stopped where the audio did. Earlier than the last poll is a playhead
            // that went back, round the loop or to a new context, so the poll is kept then.
            if (const auto at = stoppedAt(); at > lastPlaying && ! seekPending())
                lastPlaying = at;
            return;
        }
        if (now - stoppedSince < stoppedForMs)
            return;

        ++resumes;
        log ("The transport stopped without being asked at " + juce::String (lastPlaying, 3)
             + " s; playing again from there once the engine has settled (" + juce::String (resumes)
             + " so far, #125)");
        startFrom = lastPlaying;
        transport.setPosition (te::TimePosition::fromSeconds (lastPlaying));
        stoppedSince = -1.0;
        playWhenSettled();
    }
}
