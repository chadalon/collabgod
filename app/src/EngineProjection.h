// CollabGod. Copyright (C) 2026 chadalon and contributors.
// SPDX-License-Identifier: GPL-3.0-or-later

#pragma once

#include <JuceHeader.h>
#include <optional>

#include <cmath>
#include <map>
#include <set>
#include <stdexcept>
#include <utility>
#include <vector>

namespace collabgod
{
    class EngineHost;

    /**
        The engine side of the projection (#29, ADR-0023): carries out the page's engine
        commands on Tracktion's edit and reads back what the edit holds.

        It decides nothing about the session. The page projects the session onto an engine
        document, works out the difference, and sends it as commands; this carries each one
        out or refuses it, and the readback reports what Tracktion's own objects hold. The
        commands and what they mean are in packages/bridge/src/contract.ts, and both sides
        run the examples in app/test/projection.

        How it plays what it holds, from the Phase 0 spikes:

        - Every clip plays with proxies off, so Tracktion plays it with WaveNodeRealTime,
          which never waits on its file cache on the audio thread (engine-projection finding 4).
        - A clip's position is written whole with setPosition, never through setStart or
          setLength, whose flags move the clip's offset into its file (finding 3).
        - Tracktion rebuilds its whole playback graph for each change to the edit, so this
          rebuilds it once, at the end of each batch, and measures it (finding 6).
        - A clip that a command moves, changes or removes while it sounds is not cut: it
          plays on for a moment and fades out over fadeSeconds, while its new state, whole,
          fades in over the same time (finding 8, #224). See "Fades on edits" in docs/realtime.md.
        - The master bus has headroomDb of headroom, set through its automatable volume
          parameter, which Tracktion smooths (finding 11, engine-toolchain finding 5).

        Message thread only.
    */
    class EngineProjection final : private juce::Timer,
                                   private juce::ChangeListener
    {
    public:
        /** A command the engine cannot carry out. It ends its batch; the commands before it stay done. */
        struct Refusal final : std::runtime_error
        {
            using std::runtime_error::runtime_error;
        };

        /** What `clipSet` writes, and `clipAdd` with a file. Seconds and decibels. */
        struct ClipValues
        {
            juce::String id, trackId;
            double start = 0.0, length = 0.0, offset = 0.0, gainDb = 0.0, fadeIn = 0.0, fadeOut = 0.0;
            /** Each fade's curve, -1 to 1, 0 a straight line (fadePower). */
            double fadeInCurve = 0.0, fadeOutCurve = 0.0;
        };

        struct ClipState
        {
            ClipValues values;
            juce::String sampleHash, file;
            bool playable = false;
        };

        struct TrackState
        {
            juce::String id;
            std::vector<ClipState> clips; ///< sorted by id
        };

        /** The project's tempo and time signature (timelineSet). The tempo is quarter notes per
            minute, whatever the time signature, as in the session. */
        struct Timeline
        {
            double tempo = 120.0;
            int numerator = 4, denominator = 4;
            bool operator== (const Timeline&) const = default;
        };

        struct Timing
        {
            int samples = 0;
            double medianMs = 0.0, p95Ms = 0.0, maxMs = 0.0;
        };

        struct Stats
        {
            juce::int64 batches = 0, commands = 0, refused = 0, fades = 0;
            /** Fades whose start the audio had already passed when the new graph was ready: the
                look-ahead was too short, and each may have been heard as a cut. */
            juce::int64 lateFades = 0;
            int fading = 0;
            juce::String lastRefusal;
            Timing apply, rebuild;
        };

        explicit EngineProjection (EngineHost&);
        ~EngineProjection() override;

        //==============================================================================
        // The commands. Each throws Refusal when it cannot be carried out, and then has
        // changed nothing.
        void trackAdd (const juce::String& id, const juce::String& after);
        void trackMove (const juce::String& id, const juce::String& after);
        void trackRemove (const juce::String& id);
        void clipAdd (const ClipValues&, const juce::String& sampleHash, const juce::String& file);
        void clipSet (const ClipValues&);
        void clipRemove (const juce::String& id);
        void reset (const juce::String& reason);
        /** Sets the tempo sequence, which only the metronome follows: clips are placed in seconds
            by the page, so this moves none of them. */
        void timelineSet (const Timeline&);

        /** Around every batch: the end rebuilds Tracktion's playback graph, once. */
        void beginBatch();
        void endBatch();

        //==============================================================================
        /** What the edit holds, read from Tracktion's objects: the model's tracks in the edit's
            order, each with its clips sorted by id. A clip fading in after an edit reports the
            values it is fading to. */
        std::vector<TrackState> readback() const;

        Stats stats() const;

        /** The tempo and time signature, read from Tracktion's tempo sequence. */
        Timeline timeline() const;

        /** The fastest tempo Tracktion's tempo sequence takes. Above it, the sequence is given a
            fraction of the tempo and the same multiple of the denominator, which is the same
            length of beat: Tracktion's beat is a 1/denominator note (its default,
            lengthOfOneBeatDependsOnTimeSignature), at a tempo counted in quarter notes. */
        static constexpr double tracktionMaxTempo = 300.0;

        /** The last batch's times, in milliseconds: changing the edit, then rebuilding the graph. */
        std::pair<double, double> lastBatchMs() const
        {
            return { applyMs.empty() ? 0.0 : applyMs.back(), rebuildMs.empty() ? 0.0 : rebuildMs.back() };
        }

        /** Ends every fade now, as if the playhead had passed them. Tests call it. */
        void finishFades();

        /** Clips fading now, out or in. */
        int fading() const;

        /** How far ahead of the playhead an edit made now hands over, in seconds: longer than a
            graph rebuild takes, by the recent ones. 0 when stopped. */
        double lookahead() const { return now().lookahead; }

        /** How long an edit's fade out and in lasts. */
        static constexpr double fadeSeconds = 0.01;
        /** Gain on the master bus, so overlapping clips do not go over full scale (finding 11). */
        static constexpr float headroomDb = -6.0f;
        /** The property on Tracktion's tracks and clips that holds the model's id. */
        static const juce::Identifier modelIdProperty, sampleHashProperty, fileProperty, beatScaleProperty;
        /** The properties on Tracktion's clips that hold each fade's power, which Tracktion's
            FadeInOutNode raises the fade's position to (cmake/TracktionPatches.cmake, ADR-0027). */
        static const juce::Identifier fadeInPowerProperty, fadeOutPowerProperty;
        /** The properties on Tracktion's clips that hold an edit's hand-over, in the device's
            reference samples: the clip rises from silence over enter, and falls to silence over
            leave (cmake/TracktionPatches.cmake, patch 5, #224). */
        static const juce::Identifier enterFromProperty, enterToProperty, leaveFromProperty, leaveToProperty;

        /** How many times a curve of 1 halves a fade's power, and -1 doubles it. */
        static constexpr double fadeCurveOctaves = 3.0;

        /** The power of a fade whose curve is `curve`: 2^(-3 × curve), 1 for a straight line, 1/8
            at +1 and 8 at -1. The same formula as fadeExponent in packages/session/src/values.ts;
            the examples in app/test/projection/09-fade-curves.json hold both to it. */
        static double fadePower (double curve) { return std::exp2 (-fadeCurveOctaves * curve); }

        /** The curve whose power is `power`. */
        static double fadeCurveOf (double power) { return -std::log2 (power) / fadeCurveOctaves; }

        /** The level of a fade with curve `curve` at `t`, from 0 at its silent end to 1 at its
            full one: t^fadePower (curve). As fadeGain in packages/session/src/values.ts. */
        static double fadeGain (double curve, double t)
        {
            if (! (t > 0.0))
                return 0.0;
            if (t >= 1.0)
                return 1.0;
            return std::pow (t, fadePower (curve));
        }

    private:
        void timerCallback() override;
        /** The audio device changed: a new sample rate changes which clips are resampled. */
        void changeListenerCallback (juce::ChangeBroadcaster*) override;

        /** How a clip's file is resampled to the device's rate: Tracktion's sinc resampler
            (libsamplerate) where the two rates differ, its Lagrange one where they are the same.
            The Lagrange resampler reads a whole number of frames each block and starts each block
            a fraction of a frame from where the last one ended, which is heard as a tick on every
            block wherever it actually resamples. The sinc one keeps its read position across
            blocks, but its filter starts from silence when a clip is read afresh, which an edit
            does: where nothing is resampled, Lagrange passes samples through untouched. */
        tracktion::ResamplingQuality resamplingFor (const juce::File&) const;
        double deviceRate() const;

        [[noreturn]] void refuse (const juce::String&);
        void checkValues (const ClipValues&) const;
        void writeTimeline (const Timeline&);

        tracktion::AudioTrack* findTrack (const juce::String& id) const;
        tracktion::WaveAudioClip* findClip (const juce::String& id) const;
        tracktion::Track* trackAfter (const juce::String& after, const juce::String& self) const;

        tracktion::WaveAudioClip* makeClip (tracktion::AudioTrack&, const ClipValues&, const juce::String& hash,
                                            const juce::String& file);
        static void write (tracktion::WaveAudioClip&, const ClipValues&);
        /** Sets one fade's power from its curve, and has the graph rebuilt if it changed. */
        static void setFadePower (tracktion::WaveAudioClip&, const juce::Identifier&, double curve);
        double lastDeviceRate = 0.0;

        // Fades on edits.
        struct Now
        {
            bool playing = false;
            double position = 0.0, lookahead = 0.0, sampleRate = 44100.0;
            /** The device's reference samples the playhead has reached: the block being played. They
                only go forward, through seeks and loops, until the device starts again. */
            juce::Range<juce::int64> reference;
            /** Where the playhead goes back to loopStart, if it will: looping, or playing into the
                loop from before it. */
            std::optional<double> loopEnd;
            double loopStart = 0.0;
        };
        Now now() const;
        /** Whether a clip may be heard before an edit made now can be: from the playhead to the
            look-ahead and an edit's fade past it, and on past the loop's end at its start. */
        static bool sounds (tracktion::Clip&, const Now&);
        static bool sounds (double start, double end, const Now&);
        /** The reference sample where an edit made now hands over: the look-ahead from the playhead,
            and never before the clip it replaces has finished coming in. */
        juce::int64 handoverAt (const Now&, tracktion::EditItemID replaced) const;
        /** The clip stops being the model's, plays on as it is, and fades out over fadeSeconds
            from `at`; removed once it has. */
        void leave (tracktion::WaveAudioClip&, const Now&, juce::int64 at);
        /** The clip, as it is, fades in over fadeSeconds from `at`. */
        void enter (tracktion::WaveAudioClip&, const Now&, juce::int64 at);
        void removeOrRetireTrack (tracktion::AudioTrack&, const Now&);
        /** Ends the fades the playhead has passed, or all of them. Returns whether anything changed. */
        bool endFades (bool all);
        void rebuildGraph();

        EngineHost& host;
        tracktion::Edit& edit;

        // The model's ids to Tracktion's. The readback never uses these: it walks the edit.
        std::map<juce::String, tracktion::EditItemID> tracks, clips;

        // A fade made by an edit, in the device's reference samples: when it was made, and where
        // it is over.
        struct Fade
        {
            juce::int64 made = 0, until = 0;
        };
        // Clips fading out: no longer the model's, removed once they have.
        std::map<tracktion::EditItemID, Fade> tails;
        // Clips fading in: the model's, whole; their hand-over is cleared once they have.
        std::map<tracktion::EditItemID, Fade> entries;

        // Tracks removed while a clip on them sounded: kept, without a model id, until their
        // last clip has faded out.
        std::set<tracktion::EditItemID> retiredTracks;

        // Recent apply and rebuild times, for the stats and for how far ahead a fade starts.
        std::vector<double> applyMs, rebuildMs;
        // How late recent late fades were, in milliseconds; the look-ahead grows by twice the most.
        std::vector<double> lateMs;
        // Where the earliest fade made in this batch begins, in reference samples; none if none.
        std::optional<juce::int64> earliestFade;
        double batchStartMs = 0.0;
        juce::int64 commandsThisBatch = 0;
        bool changedThisBatch = false;
        Stats counts;

        JUCE_DECLARE_NON_COPYABLE_WITH_LEAK_DETECTOR (EngineProjection)
    };
}
