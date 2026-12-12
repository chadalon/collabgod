// CollabGod. Copyright (C) 2026 chadalon and contributors.
// SPDX-License-Identifier: GPL-3.0-or-later

#include "EngineProjection.h"
#include "EngineHost.h"
#include "Log.h"

#include <algorithm>
#include <cmath>
#include <limits>

namespace te = tracktion;

namespace collabgod
{
    const juce::Identifier EngineProjection::modelIdProperty ("collabgodId");
    const juce::Identifier EngineProjection::sampleHashProperty ("collabgodSampleHash");
    const juce::Identifier EngineProjection::fileProperty ("collabgodFile");
    const juce::Identifier EngineProjection::beatScaleProperty ("collabgodBeatScale");
    // The names cmake/TracktionPatches.cmake's patch to createFadeNodeForClip reads.
    const juce::Identifier EngineProjection::fadeInPowerProperty ("collabgodFadeInPower");
    const juce::Identifier EngineProjection::fadeOutPowerProperty ("collabgodFadeOutPower");

    namespace
    {
        constexpr double minGainDb = -96.0, maxGainDb = 24.0;
        /** The shortest part of a clip that fades in after an edit; with less left, it is silent. */
        constexpr double shortestEntry = 0.002;
        /** How many recent batches the timings and the look-ahead come from. */
        constexpr std::size_t recentBatches = 64;
        /** How often fades are checked while there are some. */
        constexpr int fadeTimerMs = 20;

        double nowMs()
        {
            return juce::Time::getMillisecondCounterHiRes();
        }

        bool finite (double v)
        {
            return std::isfinite (v);
        }

        EngineProjection::Timing summarise (std::vector<double> values)
        {
            EngineProjection::Timing t;
            if (values.empty())
                return t;
            std::sort (values.begin(), values.end());
            const auto at = [&] (double q)
            {
                return values[std::min (values.size() - 1,
                                        static_cast<std::size_t> (q * static_cast<double> (values.size())))];
            };
            t.samples = static_cast<int> (values.size());
            t.medianMs = at (0.5);
            t.p95Ms = at (0.95);
            t.maxMs = values.back();
            return t;
        }

        void keepRecent (std::vector<double>& values, double v)
        {
            values.push_back (v);
            if (values.size() > recentBatches)
                values.erase (values.begin());
        }

        te::ClipPosition positionOf (double start, double length, double offset)
        {
            return { { te::TimePosition::fromSeconds (start), te::TimeDuration::fromSeconds (length) },
                     te::TimeDuration::fromSeconds (offset) };
        }
    }

    EngineProjection::EngineProjection (EngineHost& h) : host (h), edit (h.getEdit())
    {
        // Through the automatable parameter, which is what plays and what Tracktion smooths;
        // not by assigning a cached value (engine-toolchain finding 5).
        if (auto master = edit.getMasterVolumePlugin())
            master->setVolumeDb (headroomDb);

        lastDeviceRate = deviceRate();
        host.getDeviceManager().addChangeListener (this);
    }

    EngineProjection::~EngineProjection()
    {
        host.getDeviceManager().removeChangeListener (this);
        stopTimer();
    }

    double EngineProjection::deviceRate() const
    {
        auto* device = host.getDeviceManager().getCurrentAudioDevice();
        return device != nullptr ? device->getCurrentSampleRate() : 0.0;
    }

    te::ResamplingQuality EngineProjection::resamplingFor (const juce::File& file) const
    {
        const auto fileRate = te::AudioFile (edit.engine, file).getSampleRate();
        const auto rate = deviceRate();
        const auto resampled = fileRate > 0.0 && rate > 0.0 && std::abs (fileRate - rate) > 0.5;
        return resampled ? te::ResamplingQuality::sincFast : te::ResamplingQuality::lagrange;
    }

    void EngineProjection::changeListenerCallback (juce::ChangeBroadcaster*)
    {
        const auto rate = deviceRate();
        if (rate <= 0.0 || std::abs (rate - lastDeviceRate) < 0.5)
            return;
        lastDeviceRate = rate;

        // Every clip of the model's, fading or not, gets the resampler for the new rate. The
        // device has just restarted, so nothing is playing through the change.
        bool changed = false;
        for (auto* track : te::getAudioTracks (edit))
            for (auto* clip : track->getClips())
                if (auto* wave = dynamic_cast<te::WaveAudioClip*> (clip))
                    if (const auto q = resamplingFor (wave->getOriginalFile()); q != wave->getResamplingQuality())
                    {
                        wave->setResamplingQuality (q);
                        changed = true;
                    }
        if (changed)
            rebuildGraph();
    }

    //==============================================================================
    void EngineProjection::refuse (const juce::String& why)
    {
        ++counts.refused;
        counts.lastRefusal = why;
        throw Refusal (why.toStdString());
    }

    void EngineProjection::checkValues (const ClipValues& v) const
    {
        // The same checks, in the same order, as the reference in packages/interface/src/engine/reference.ts.
        auto* self = const_cast<EngineProjection*> (this);
        if (v.id.isEmpty())
            self->refuse ("a clip needs an id");
        if (! finite (v.start) || v.start < 0.0)
            self->refuse ("clip " + v.id + ": start must be 0 or more");
        if (! finite (v.length) || v.length <= 0.0)
            self->refuse ("clip " + v.id + ": length must be more than 0");
        if (! finite (v.offset) || v.offset < 0.0)
            self->refuse ("clip " + v.id + ": offset must be 0 or more");
        if (! finite (v.gainDb) || v.gainDb < minGainDb || v.gainDb > maxGainDb)
            self->refuse ("clip " + v.id + ": gain must be -96 to 24 dB");
        if (! finite (v.fadeIn) || ! finite (v.fadeOut) || v.fadeIn < 0.0 || v.fadeOut < 0.0)
            self->refuse ("clip " + v.id + ": fades must be 0 or more");
        if (v.fadeIn + v.fadeOut > v.length + 1e-9)
            self->refuse ("clip " + v.id + ": fades are longer than the clip");
        if (! finite (v.fadeInCurve) || ! finite (v.fadeOutCurve) || v.fadeInCurve < -1.0 || v.fadeInCurve > 1.0
            || v.fadeOutCurve < -1.0 || v.fadeOutCurve > 1.0)
            self->refuse ("clip " + v.id + ": fade curves must be -1 to 1");
    }

    te::AudioTrack* EngineProjection::findTrack (const juce::String& id) const
    {
        const auto it = tracks.find (id);
        return it == tracks.end() ? nullptr : dynamic_cast<te::AudioTrack*> (te::findTrackForID (edit, it->second));
    }

    te::WaveAudioClip* EngineProjection::findClip (const juce::String& id) const
    {
        const auto it = clips.find (id);
        return it == clips.end() ? nullptr : dynamic_cast<te::WaveAudioClip*> (te::findClipForID (edit, it->second));
    }

    te::Track* EngineProjection::trackAfter (const juce::String& after, const juce::String& self) const
    {
        auto* me = const_cast<EngineProjection*> (this);
        if (after.isEmpty())
            return nullptr; // first
        if (after == self)
            me->refuse ("track " + after + " cannot go after itself");
        auto* track = findTrack (after);
        if (track == nullptr)
            me->refuse ("no track " + after + " to go after");
        return track;
    }

    //==============================================================================
    void EngineProjection::trackAdd (const juce::String& id, const juce::String& after)
    {
        ++commandsThisBatch;
        if (id.isEmpty())
            refuse ("a track needs an id");
        if (tracks.contains (id))
            refuse ("track " + id + " already exists");
        auto* preceding = trackAfter (after, {});

        auto track = edit.insertNewAudioTrack (te::TrackInsertPoint (nullptr, preceding), nullptr);
        if (track == nullptr)
            refuse ("Tracktion did not make track " + id);

        track->state.setProperty (modelIdProperty, id, nullptr);
        track->setName (id);
        tracks[id] = track->itemID;
        changedThisBatch = true;
    }

    void EngineProjection::trackMove (const juce::String& id, const juce::String& after)
    {
        ++commandsThisBatch;
        auto* track = findTrack (id);
        if (track == nullptr)
            refuse ("no track " + id);
        auto* preceding = trackAfter (after, id);
        if (preceding != nullptr)
        {
            edit.moveTrack (track, te::TrackInsertPoint (nullptr, preceding));
        }
        else
        {
            // First, where trackAdd puts a track with nothing before it. Edit::moveTrack cannot:
            // with no preceding track it moves to just after the edit's first child.
            auto parent = track->state.getParent();
            parent.moveChild (parent.indexOf (track->state), 0, nullptr);
        }
        changedThisBatch = true;
    }

    void EngineProjection::trackRemove (const juce::String& id)
    {
        ++commandsThisBatch;
        auto* track = findTrack (id);
        if (track == nullptr)
            refuse ("no track " + id);
        removeOrRetireTrack (*track, now());
        changedThisBatch = true;
    }

    void EngineProjection::removeOrRetireTrack (te::AudioTrack& track, const Now& n)
    {
        // A copy: removing a clip changes the track's own list.
        const juce::Array<te::Clip*> onTrack (track.getClips());
        for (auto* clip : onTrack)
        {
            const auto id = clip->state[modelIdProperty].toString();
            if (id.isEmpty())
                continue; // fading out already

            clips.erase (id);
            auto* wave = dynamic_cast<te::WaveAudioClip*> (clip);
            if (wave != nullptr && sounds (*clip, n))
                retire (*wave, n);
            else
            {
                entries.erase (clip->itemID);
                clip->removeFromParent();
            }
        }

        tracks.erase (track.state[modelIdProperty].toString());

        if (track.getClips().isEmpty())
        {
            edit.deleteTrack (&track);
            return;
        }

        // A clip on it is fading out: the track stays, no longer the model's, until it has.
        track.state.removeProperty (modelIdProperty, nullptr);
        retiredTracks.insert (track.itemID);
    }

    void EngineProjection::clipAdd (const ClipValues& v, const juce::String& sampleHash, const juce::String& file)
    {
        ++commandsThisBatch;
        checkValues (v);
        if (sampleHash.isEmpty() || file.isEmpty())
            refuse ("clip " + v.id + ": needs a sample and a file");
        if (clips.contains (v.id))
            refuse ("clip " + v.id + " already exists");
        auto* track = findTrack (v.trackId);
        if (track == nullptr)
            refuse ("no track " + v.trackId);
        if (! juce::File::isAbsolutePath (file))
            refuse ("clip " + v.id + ": the file must be an absolute path");

        auto* clip = makeClip (*track, v, sampleHash, file);
        changedThisBatch = true;
        const auto n = now();
        if (sounds (v.start, v.start + v.length, n))
            enter (*clip, v, n, n.position + n.lookahead);
    }

    void EngineProjection::clipSet (const ClipValues& v)
    {
        ++commandsThisBatch;
        // In the reference's order (packages/interface/src/engine/reference.ts): the clip, its
        // values, then the track. Nothing changes until nothing more can be refused.
        auto* clip = findClip (v.id);
        if (clip == nullptr)
            refuse ("no clip " + v.id);
        checkValues (v);
        auto* destination = findTrack (v.trackId);
        if (destination == nullptr)
            refuse ("no track " + v.trackId);

        const auto n = now();

        if (sounds (*clip, n))
        {
            // What sounds now plays on and fades out; the new values fade in where it hands over.
            // The new copy is made first, since making it can be refused.
            auto* replacement = makeClip (*destination, v, clip->state[sampleHashProperty].toString(),
                                          clip->state[fileProperty].toString());
            changedThisBatch = true;
            const auto handoff = retire (*clip, n);
            if (n.playing && v.start + v.length > n.position)
                enter (*replacement, v, n, handoff);
        }
        else
        {
            if (clip->getTrack() != destination && ! clip->moveTo (*destination))
                refuse ("Tracktion would not move clip " + v.id + " to track " + v.trackId);
            changedThisBatch = true;

            // A copy waiting for the one it replaced to hand over (an edit inside a long fade)
            // still waits: started sooner, both would play at once. Once the playhead has passed
            // where it hands over, even by looping back to before it, the old copy has gone, and
            // waiting again would leave it silent for most of each pass (Chad, on Windows: a
            // whole-clip fade out wiggled in a loop went silent).
            auto from = n.position + n.lookahead;
            if (const auto entry = entries.find (clip->itemID);
                entry != entries.end() && n.unlooped + n.lookahead < entry->second.fromAtUnlooped)
                from = std::max (from, entry->second.from);
            entries.erase (clip->itemID);
            write (*clip, v);
            if (n.playing && v.start < from && v.start + v.length > n.position)
                enter (*clip, v, n, from);
        }
    }

    void EngineProjection::clipRemove (const juce::String& id)
    {
        ++commandsThisBatch;
        auto* clip = findClip (id);
        if (clip == nullptr)
            refuse ("no clip " + id);

        clips.erase (id);
        const auto n = now();
        if (sounds (*clip, n))
            retire (*clip, n);
        else
        {
            entries.erase (clip->itemID);
            clip->removeFromParent();
        }
        changedThisBatch = true;
    }

    void EngineProjection::reset (const juce::String& reason)
    {
        ++commandsThisBatch;
        log ("Engine reset: " + reason);
        const auto n = now();
        for (auto* track : te::getAudioTracks (edit))
            if (track->state[modelIdProperty].toString().isNotEmpty())
                removeOrRetireTrack (*track, n);
        tracks.clear();
        clips.clear();
        writeTimeline (Timeline {});
        changedThisBatch = true;
    }

    void EngineProjection::timelineSet (const Timeline& t)
    {
        ++commandsThisBatch;
        writeTimeline (t);
    }

    void EngineProjection::writeTimeline (const Timeline& t)
    {
        // The same checks, in the same order, as the reference in packages/interface/src/engine/reference.ts.
        if (! finite (t.tempo) || t.tempo < 20.0 || t.tempo > 999.0)
            refuse ("the tempo must be 20 to 999 quarter notes a minute");
        if (t.numerator < 1 || t.numerator > 32)
            refuse ("a time signature needs 1 to 32 beats in a bar");
        if (t.denominator < 1 || t.denominator > 32 || (t.denominator & (t.denominator - 1)) != 0)
            refuse ("a time signature's beat must be a 1, 2, 4, 8, 16 or 32 note");

        if (timeline() == t)
            return;

        // Above Tracktion's fastest tempo: a fraction of the tempo with the same multiple of the
        // denominator is the same length of beat and of bar (tracktionMaxTempo).
        int scale = 1;
        while (t.tempo / scale > tracktionMaxTempo)
            scale *= 2;

        auto& sequence = edit.tempoSequence;
        auto* tempo = sequence.getTempo (0);
        auto* sig = sequence.getTimeSig (0);
        if (tempo == nullptr || sig == nullptr)
            refuse ("Tracktion's tempo sequence is empty");
        // Without remapping: setBpm would move every clip to keep its beat, but the page places
        // clips in seconds and sends each one's new place in the same batch.
        tempo->set (tempo->startBeatNumber.get(), t.tempo / scale, tempo->curve.get(), false);
        sig->numerator = t.numerator;
        sig->denominator = t.denominator * scale;
        auto state = sequence.getState(); // the same tree: a ValueTree is a handle to it
        state.setProperty (beatScaleProperty, scale, nullptr);
        // Now, not on Tracktion's next async update: the click plays the new tempo with the batch.
        sequence.updateTempoData();
        changedThisBatch = true;
    }

    EngineProjection::Timeline EngineProjection::timeline() const
    {
        const auto& sequence = edit.tempoSequence;
        const auto* tempo = sequence.getTempo (0);
        const auto* sig = sequence.getTimeSig (0);
        if (tempo == nullptr || sig == nullptr)
            return {};
        const int scale = juce::jmax (1, static_cast<int> (sequence.getState()[beatScaleProperty]));
        return { tempo->getBpm() * scale, sig->numerator.get(), sig->denominator.get() / scale };
    }

    //==============================================================================
    te::WaveAudioClip* EngineProjection::makeClip (te::AudioTrack& track, const ClipValues& v, const juce::String& hash,
                                                   const juce::String& file)
    {
        auto clip = track.insertWaveClip (v.id, juce::File (file), positionOf (v.start, v.length, v.offset), false);
        if (clip == nullptr)
            refuse ("Tracktion did not make clip " + v.id);

        // WaveNodeRealTime, which never waits on the file cache (engine-projection finding 4).
        clip->setUsesProxy (false);
        // Sinc where the file is resampled, Lagrange where it is not (resamplingFor).
        clip->setResamplingQuality (resamplingFor (juce::File (file)));
        clip->state.setProperty (modelIdProperty, v.id, nullptr);
        clip->state.setProperty (sampleHashProperty, hash, nullptr);
        // As the page gave it, so the readback compares exactly (juce::File writes paths its own way).
        clip->state.setProperty (fileProperty, file, nullptr);
        write (*clip, v);
        clips[v.id] = clip->itemID;
        return clip.get();
    }

    void EngineProjection::write (te::WaveAudioClip& clip, const ClipValues& v)
    {
        // Whole, with setPosition: setStart and setLength move the offset (finding 3).
        clip.setPosition (positionOf (v.start, v.length, v.offset));
        clip.setGainDB (static_cast<float> (v.gainDb));
        // Tracktion scales both fades when the two together are longer than the clip, so they
        // are cleared first and the new ones never meet the old ones.
        clip.setFadeIn (te::TimeDuration());
        clip.setFadeOut (te::TimeDuration());
        clip.setFadeIn (te::TimeDuration::fromSeconds (v.fadeIn));
        clip.setFadeOut (te::TimeDuration::fromSeconds (v.fadeOut));
        setFadePower (clip, fadeInPowerProperty, v.fadeInCurve);
        setFadePower (clip, fadeOutPowerProperty, v.fadeOutCurve);
    }

    void EngineProjection::setFadePower (te::WaveAudioClip& clip, const juce::Identifier& property, double curve)
    {
        // Tracktion rebuilds its graph for a change to a property it knows; this one is the
        // patch's, so the graph is rebuilt here, at the end of the batch (rebuildGraph).
        const auto power = fadePower (curve);
        if (juce::exactlyEqual (static_cast<double> (clip.state.getProperty (property, 1.0)), power))
            return;
        clip.state.setProperty (property, power, nullptr);
        clip.edit.restartPlayback();
    }

    //==============================================================================
    // Fades on edits (engine-projection finding 8). The page's commands land on the message
    // thread; Tracktion then builds a new playback graph, and the audio thread starts playing
    // it at the start of a later block. Nothing on this side knows which block. So a change to
    // a clip that sounds, or is about to, is made from a little ahead of the playhead: the
    // look-ahead, longer than a graph rebuild and a block or two. Up to there the clip as it
    // was plays on, and fades out over fadeSeconds; from there its new state fades in. Both
    // play the same audio at the same time where they overlap, so a clip that only changed
    // gain crosses over smoothly too. Once the playhead is past, the clip that faded out is
    // removed and the one that faded in is given its values whole.

    EngineProjection::Now EngineProjection::now() const
    {
        Now n;
        auto* context = edit.getCurrentPlaybackContext();
        n.playing = context != nullptr && context->isPlaying();
        if (! n.playing)
            return n;

        n.position = context->getPosition().inSeconds();
        n.unlooped = context->getUnloopedPosition().inSeconds();
        if (const auto* playhead = context->getNodePlayHead(); playhead != nullptr && playhead->isLooping())
        {
            const auto end =
                te::TimePosition::fromSamples (playhead->getLoopRange().getEnd(), context->getSampleRate()).inSeconds();
            if (n.position < end)
                n.loopEnd = end;
        }

        double blockMs = 10.0;
        if (auto* device = host.getDeviceManager().getCurrentAudioDevice())
            if (device->getCurrentSampleRate() > 0.0)
                blockMs = 1000.0 * device->getCurrentBufferSizeSamples() / device->getCurrentSampleRate();

        n.blockSeconds = blockMs / 1000.0;
        const auto rebuild = rebuildMs.empty() ? 20.0 : *std::max_element (rebuildMs.begin(), rebuildMs.end());
        const auto late = lateMs.empty() ? 0.0 : *std::max_element (lateMs.begin(), lateMs.end());
        n.lookahead = juce::jlimit (0.03, 0.5, (2.0 * rebuild + 2.0 * blockMs + 20.0 + 2.0 * late) / 1000.0);

        // An audio thread that has not called back for a while is behind, and will catch up on
        // what its buffer allows once it runs: the playhead read here is that far out of date.
        if (host.callsBackOnItsOwn())
            if (const auto since = host.msSinceLastCallback(); since > blockMs)
                n.lookahead += std::min (since - blockMs, 500.0) / 1000.0;
        return n;
    }

    bool EngineProjection::sounds (double start, double end, const Now& n)
    {
        return n.playing && end > n.position && start < n.position + n.lookahead + fadeSeconds;
    }

    bool EngineProjection::sounds (te::Clip& clip, const Now& n)
    {
        const auto p = clip.getPosition();
        return sounds (p.getStart().inSeconds(), p.getEnd().inSeconds(), n);
    }

    double EngineProjection::retire (te::WaveAudioClip& clip, const Now& n)
    {
        // Its model id may already belong to the copy that replaces it.
        if (const auto it = clips.find (clip.state[modelIdProperty].toString());
            it != clips.end() && it->second == clip.itemID)
            clips.erase (it);
        entries.erase (clip.itemID);
        clip.state.removeProperty (modelIdProperty, nullptr);

        const auto p = clip.getPosition();
        const auto start = p.getStart().inSeconds();
        const auto end = p.getEnd().inSeconds();
        const auto ownFadeIn = clip.getFadeIn().inSeconds();
        const auto ownFadeOut = clip.getFadeOut().inSeconds();
        const auto lookaheadEnd = n.position + n.lookahead;

        // One that starts after the new graph will be playing never sounds in the old one: it goes now.
        if (start >= lookaheadEnd)
        {
            clip.removeFromParent();
            return lookaheadEnd;
        }

        // Up to where it is cut, the new graph must play it exactly as the old one would: so not
        // before the look-ahead, nor before its own fade in is over. A fade in shortened to fit
        // jumps in level when the new graph takes over (found by --edit-check, and in Chad's
        // review with fades longer than the look-ahead).
        const auto cut = std::max (lookaheadEnd + fadeSeconds, start + ownFadeIn + fadeSeconds);
        earliestFade = std::min (earliestFade, lookaheadEnd);

        double handoff = 0.0, silentFrom = 0.0;
        if (end - ownFadeOut < cut && n.loopEnd && end >= *n.loopEnd - 0.001)
        {
            // Fading out by then, in a loop that goes back before it ends: it plays to the loop's
            // end with its own fade out, and the copy that replaces it plays from the next pass.
            // Waiting for its end, which this pass never reaches, left it silent for as long as a
            // person kept editing it (Chad, on Windows, wiggling a whole-clip fade out's curve).
            handoff = silentFrom = *n.loopEnd;
        }
        else if (end - ownFadeOut < cut)
        {
            // Fading out by then, or ended: it plays to its own end with its own fade out. Cut
            // with a new fade out, it would go back up to full level.
            handoff = std::max (lookaheadEnd, end - std::min (fadeSeconds, ownFadeOut));
            silentFrom = end;
        }
        else
        {
            const auto length = cut - start;
            clip.setPosition (positionOf (start, length, p.getOffset().inSeconds()));
            clip.setFadeIn (te::TimeDuration());
            clip.setFadeOut (te::TimeDuration());
            clip.setFadeIn (te::TimeDuration::fromSeconds (ownFadeIn));
            clip.setFadeOut (te::TimeDuration::fromSeconds (fadeSeconds));
            // Its fade in keeps its curve; the edit's fade out is a straight line, as the new
            // copy's fade in is, so the two add up to the same level all the way through.
            setFadePower (clip, fadeOutPowerProperty, 0.0);
            handoff = cut - fadeSeconds;
            silentFrom = cut;
        }

        tails.push_back ({ clip.itemID, n.unlooped, n.unlooped + (silentFrom - n.position) + 0.005 });
        ++counts.fades;
        return handoff;
    }

    void EngineProjection::enter (te::WaveAudioClip& clip, const ClipValues& v, const Now& n, double from)
    {
        const auto end = v.start + v.length;

        // One that starts after the new graph will be playing, and after the old copy has handed
        // over, starts at its own start.
        if (v.start >= from)
            return;

        // The rest starts at `from` and fades in there, never wherever the new graph happens to
        // begin, which came in mid-waveform (found by --edit-check). Its own fades still hold:
        // inside its fade in, it fades in over what is left of that, along its own curve; inside
        // its fade out, it is turned down to where its fade out has got to and fades out along
        // the same curve, which is exact: any part of a fade's curve is the same curve, scaled
        // (fadeGain). The edit's own fade in is a straight line. With almost nothing left, it
        // stays silent until the playhead is past.
        ClipValues entering = v;
        entering.fadeInCurve = 0.0;
        entering.start = from;
        entering.offset = v.offset + (from - v.start);
        const auto left = end - from;
        entering.length = std::max (left, shortestEntry);

        if (left < shortestEntry)
        {
            entering.fadeIn = entering.fadeOut = entering.length / 2.0;
            entering.gainDb = minGainDb;
        }
        else if (v.fadeOut > 0.0 && from + std::min (fadeSeconds, left / 2.0) > end - v.fadeOut)
        {
            // In its fade out: in over fadeIn, then out along its own line from `from` to its end.
            entering.fadeIn = std::min (fadeSeconds, left / 2.0);
            entering.fadeOut = left - entering.fadeIn;
            const auto level = fadeGain (v.fadeOutCurve, entering.fadeOut / v.fadeOut);
            entering.gainDb = level > 0.0 ? std::max (minGainDb, v.gainDb + 20.0 * std::log10 (level)) : minGainDb;
        }
        else if (left < 2.0 * fadeSeconds)
        {
            entering.fadeIn = entering.fadeOut = left / 2.0;
            entering.fadeOutCurve = 0.0;
        }
        else
        {
            entering.fadeIn = std::max (fadeSeconds, v.start + v.fadeIn - from);
            if (entering.fadeIn > fadeSeconds)
                entering.fadeInCurve = v.fadeInCurve;
            entering.fadeOut = std::min (v.fadeOut, left - entering.fadeIn);
        }
        write (clip, entering);

        entries[clip.itemID] = { v, n.unlooped, n.unlooped + (from - n.position) + entering.fadeIn + 0.005, from,
                                 n.unlooped + (from - n.position) };
        earliestFade = std::min (earliestFade, from);
        ++counts.fades;
    }

    bool EngineProjection::endFades (bool all)
    {
        const auto n = now();
        all = all || ! n.playing;
        bool changed = false;

        // Over once the playhead is past it, or has gone back to before it began: a seek or a
        // new start leaves every fade behind.
        const auto done = [&] (double from, double until)
        { return all || n.unlooped >= until || n.unlooped < from - 0.05; };

        for (auto it = tails.begin(); it != tails.end();)
        {
            if (! done (it->fromUnlooped, it->untilUnlooped))
            {
                ++it;
                continue;
            }
            if (auto* clip = te::findClipForID (edit, it->clip))
                clip->removeFromParent();
            it = tails.erase (it);
            changed = true;
        }

        // A clip that faded in keeps the values it faded in with until it no longer sounds: writing
        // its own values while it plays changes where it starts, and Tracktion then reads it from
        // a new reader, whose resampler starts a little off (docs/realtime.md, "Fades on edits").
        // Both play the same audio from where it faded in, so nothing is heard until then.
        for (auto it = entries.begin(); it != entries.end();)
        {
            auto* clip = dynamic_cast<te::WaveAudioClip*> (te::findClipForID (edit, it->first));
            const auto& v = it->second.values;
            const auto stillSounds = clip != nullptr && (sounds (*clip, n) || sounds (v.start, v.start + v.length, n));
            const auto seekBack = n.unlooped < it->second.fromUnlooped - 0.05;
            // A loop that went back to before where it now starts: written whole, its start plays
            // on the next pass instead of staying silent on every one. Looping is otherwise not
            // handled yet (docs/realtime.md, "Fades on edits").
            const auto loopedBack = clip != nullptr && n.unlooped >= it->second.fromAtUnlooped
                                    && n.position < clip->getPosition().getStart().inSeconds() - 0.05;
            const auto over =
                all || seekBack || loopedBack || (n.unlooped >= it->second.untilUnlooped && ! stillSounds);
            if (! over)
            {
                ++it;
                continue;
            }
            if (clip != nullptr)
                write (*clip, v);
            it = entries.erase (it);
            changed = true;
        }

        for (auto it = retiredTracks.begin(); it != retiredTracks.end();)
        {
            auto* track = dynamic_cast<te::AudioTrack*> (te::findTrackForID (edit, *it));
            if (track != nullptr && ! track->getClips().isEmpty())
            {
                ++it;
                continue;
            }
            if (track != nullptr)
                edit.deleteTrack (track);
            it = retiredTracks.erase (it);
            changed = true;
        }

        return changed;
    }

    int EngineProjection::fading() const
    {
        // Entries stay until their clip stops sounding; only those still fading in count.
        const auto n = now();
        auto count = static_cast<int> (tails.size());
        for (const auto& [id, entry] : entries)
            if (! n.playing || n.unlooped < entry.untilUnlooped)
                ++count;
        return count;
    }

    void EngineProjection::finishFades()
    {
        if (endFades (true))
            rebuildGraph();
        stopTimer();
    }

    void EngineProjection::timerCallback()
    {
        if (endFades (false))
            rebuildGraph();
        if (tails.empty() && entries.empty() && retiredTracks.empty())
            stopTimer();
    }

    void EngineProjection::rebuildGraph()
    {
        edit.dispatchPendingUpdatesSynchronously();
        // The page's model keeps the history; Tracktion's own would only grow.
        edit.getUndoManager().clearUndoHistory();
    }

    //==============================================================================
    void EngineProjection::beginBatch()
    {
        batchStartMs = nowMs();
        commandsThisBatch = 0;
        changedThisBatch = false;
    }

    void EngineProjection::endBatch()
    {
        const auto applied = nowMs();
        if (changedThisBatch)
            rebuildGraph();
        const auto rebuilt = nowMs();

        if (commandsThisBatch > 0)
        {
            ++counts.batches;
            counts.commands += commandsThisBatch;
            keepRecent (applyMs, applied - batchStartMs);
            if (changedThisBatch)
                keepRecent (rebuildMs, rebuilt - applied);
        }

        // The new graph plays from the next block on. If that is already past where a fade made in
        // this batch begins, the look-ahead was too short and the fade may be heard as a cut: count
        // it, and make the look-ahead longer by as much from now on.
        if (std::isfinite (earliestFade))
        {
            const auto n = now();
            const auto audio = n.position + n.blockSeconds;
            if (n.playing && audio > earliestFade)
            {
                ++counts.lateFades;
                keepRecent (lateMs, 1000.0 * (audio - earliestFade));
            }
        }
        earliestFade = std::numeric_limits<double>::infinity();
        commandsThisBatch = 0;
        changedThisBatch = false;

        // Not restarted while it runs: restarting it after every batch, with an edit every frame,
        // kept it from ever firing (Chad's review), and faded clips and tracks piled up.
        if ((! tails.empty() || ! entries.empty() || ! retiredTracks.empty()) && ! isTimerRunning())
            startTimer (fadeTimerMs);
    }

    //==============================================================================
    std::vector<EngineProjection::TrackState> EngineProjection::readback() const
    {
        std::vector<TrackState> out;

        for (auto* track : te::getAudioTracks (edit))
        {
            const auto trackId = track->state[modelIdProperty].toString();
            if (trackId.isEmpty())
                continue; // not the model's: fading out, or not made by the page

            TrackState t;
            t.id = trackId;

            for (auto* clip : track->getClips())
            {
                const auto id = clip->state[modelIdProperty].toString();
                auto* wave = dynamic_cast<te::WaveAudioClip*> (clip);
                if (id.isEmpty() || wave == nullptr)
                    continue;

                ClipState c;
                if (const auto entry = entries.find (clip->itemID); entry != entries.end())
                {
                    c.values = entry->second.values;
                }
                else
                {
                    const auto p = clip->getPosition();
                    c.values.id = id;
                    c.values.start = p.getStart().inSeconds();
                    c.values.length = p.getLength().inSeconds();
                    c.values.offset = p.getOffset().inSeconds();
                    c.values.gainDb = wave->getGainDB();
                    c.values.fadeIn = wave->getFadeIn().inSeconds();
                    c.values.fadeOut = wave->getFadeOut().inSeconds();
                    c.values.fadeInCurve =
                        fadeCurveOf (static_cast<double> (wave->state.getProperty (fadeInPowerProperty, 1.0)));
                    c.values.fadeOutCurve =
                        fadeCurveOf (static_cast<double> (wave->state.getProperty (fadeOutPowerProperty, 1.0)));
                }
                c.values.trackId = trackId;
                c.sampleHash = clip->state[sampleHashProperty].toString();
                const auto file = wave->getOriginalFile();
                c.file = clip->state.getProperty (fileProperty, file.getFullPathName()).toString();
                c.playable = te::AudioFile (edit.engine, file).isValid();
                t.clips.push_back (std::move (c));
            }

            std::sort (t.clips.begin(), t.clips.end(),
                       [] (const ClipState& a, const ClipState& b) { return a.values.id < b.values.id; });
            out.push_back (std::move (t));
        }

        return out;
    }

    EngineProjection::Stats EngineProjection::stats() const
    {
        auto s = counts;
        s.fading = fading();
        s.apply = summarise (applyMs);
        s.rebuild = summarise (rebuildMs);
        return s;
    }
}
