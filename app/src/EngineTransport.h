// CollabGod. Copyright (C) 2026 chadalon and contributors.
// SPDX-License-Identifier: GPL-3.0-or-later

#pragma once

#include <JuceHeader.h>

#include <memory>
#include <stdexcept>

namespace collabgod
{
    class EngineHost;

    /**
        This person's transport on Tracktion's edit (#30): play, stop, seek, the loop range and
        the metronome. The page keeps them and sends them as commands; this carries them out and
        says where the playhead is for each frame.

        All of it is personal (ADR-0005, ADR-0013). None of it is an operation or part of the
        session, and nothing here changes the session or the projection.

        - Play goes through EngineHost::whenSettled: one asked for before the engine has settled,
          at start or after the output changes, waits and then plays (engine-toolchain and
          webview-ui finding 8). Stop forgets a play still waiting.
        - The transport never stops by itself. When Tracktion stops it without being asked (a
          MIDI device scan, #101, or the output restarting) this plays again from where it was,
          once the engine has settled, and counts it. Doing so with no gap is #125.
        - The position in a frame is what is heard at the moment the frame is built: the
          playhead at the latest audio block, less the graph's and the output's latency, and
          never before where play or a seek started. The page moves it on by the clock
          (webview-ui finding 6).
        - The loop is on or off as the person set it, and the playhead follows it as a DAW's
          does: from before the loop it plays into the loop and then loops, inside it loops,
          and from the loop's end or later it plays on. A seek or play goes where it was asked
          wherever the loop is. Tracktion's own loop clamps a seek into the loop and starts
          play at the loop's start, so this sets Tracktion's loop only once the playhead is
          placed, and only while the playhead is before the loop's end.

        Message thread only.
    */
    class EngineTransport final : private juce::Timer
    {
    public:
        struct State
        {
            bool playing = false;
            /** Play was asked for and waits for the engine to settle. */
            bool waiting = false;
            double position = 0.0;
            bool looping = false;
            double loopStart = 0.0, loopEnd = 0.0;
            bool metronome = false;
            juce::int64 resumes = 0;
        };

        /** A command that cannot be carried out. It ends its batch, as the projection's do. */
        struct Refusal final : std::runtime_error
        {
            using std::runtime_error::runtime_error;
        };

        explicit EngineTransport (EngineHost&);
        ~EngineTransport() override;

        void play();
        void stop();
        void seek (double seconds);
        void setLoop (bool looping, double start, double end);
        void setMetronome (bool on);

        State state() const;

        /** Whether the person wants it playing: play was asked for and stop has not been since. */
        bool wantsToPlay() const { return wantPlaying; }

        /** The watch for stops nobody asked for; the timer calls it. Tests call it themselves. */
        void poll();

        /** How long the transport must have been stopped, while it should play, before it is
            played again: Tracktion takes a moment to report playing after play(). */
        static constexpr double stoppedForMs = 100.0;
        /** Longest a seek while playing is taken as what is heard before the audio picks it up. */
        static constexpr double seekHoldMs = 1000.0;
        /** The loop range when none was given: the first four bars at 120 BPM in 4/4. */
        static constexpr double defaultLoopEnd = 8.0;

    private:
        void timerCallback() override { poll(); }
        /** Plays once the engine has settled, unless stop or another play comes first. */
        void playWhenSettled();
        void startNow();
        /** Places the playing playhead at `seconds` and sets Tracktion's loop for it. */
        void placePlaying (double seconds);
        /** Whether the playhead at `seconds` loops: the loop is on and it is before the loop's end. */
        bool loopsFrom (double seconds) const;
        /** Sets the node playhead's loop for a playhead at `samples`, rolling into the loop from before it. */
        void loopPlayhead (bool loops, int64_t samples);
        /** What is heard now, in seconds on the edit's timeline: a seek the audio has not yet
            picked up counts as heard. */
        double audiblePosition() const;
        /** The playhead the audio has reached, less the latency, or nothing while a seek is on its way. */
        double playedPosition() const;
        /** The graph's and the output's latency, in seconds. */
        double latencySeconds() const;
        /** Where the audio had got to when Tracktion stopped by itself, as heard: its playhead
            stays where it stopped. Negative if there is no playback context to ask. */
        double stoppedAt() const;
        /** Whether a seek made while playing is still on its way to the audio thread. */
        bool seekPending() const;
        /** Whether the context's rate is not the one its playhead was counted at (knownRate). */
        bool rateChanged() const;
        [[noreturn]] static void refuse (const juce::String&);

        EngineHost& host;
        tracktion::Edit& edit;

        bool wantPlaying = false;
        /** Where play starts, and where the playhead is while stopped. Kept here, not read back
            from Tracktion's transport: its timer puts its position back to an audible time that
            only the audio updates, 200 ms after the position last changed, so while the output is
            not running, as while it changes or a MIDI rescan settles, it goes back to where the
            graph was last built or heard (#187). */
        double startFrom = 0.0;
        /** The playback context's sample rate as of the last poll or play. Tracktion keeps its
            playhead's count of samples when the output's rate changes, so read at the new rate
            it is somewhere else: play would go on from there, out of the loop (#187). */
        double knownRate = 0.0;
        /** The loop as the person set it; Tracktion's own loop follows the playhead (loopsFrom). */
        bool loopOn = false;
        double loopStart = 0.0, loopEnd = defaultLoopEnd;
        /** Where play or a seek while playing started: what is heard is never before it until the
            audio has played past it. Negative when there is none. */
        double heardFrom = -1.0;
        /** Whether what is heard has been inside the loop since play, the last seek or the loop
            last changed. Only then can the playhead's being past the loop's start while what is
            heard is before it mean the loop went back; before, it is playing into the loop from
            before it, and what is heard is before the start (#187). Kept by `playedPosition`. */
        mutable bool heardInLoop = false;
        bool waiting = false;
        /** Counts play requests, so one that waited is dropped if stop or another play came since. */
        juce::uint32 request = 0;
        /** Where it was last heard playing, to play again from there after a stop nobody asked for.
            Kept by the poll timer, so it is late when the message thread was held up, as a MIDI
            device scan does; `stoppedAt` corrects it. */
        double lastPlaying = 0.0;
        /** A seek made while playing, and when, until the audio's playhead has reached it:
            until then the context still reports where it was before. Negative when none. Only
            the seek's own position pending counts, and play or stop ends it: a position posted
            later, by play or by playing again after Tracktion stopped, is not the seek (#223). */
        double seekTarget = 0.0;
        double seekedAt = -1.0;
        /** When it was first seen stopped while it should play; negative while it plays. */
        double stoppedSince = -1.0;
        juce::int64 resumes = 0;
        /** Outlived by nothing that waits on the engine: a wait still queued when this goes does nothing. */
        std::shared_ptr<EngineTransport*> alive;

        JUCE_DECLARE_NON_COPYABLE_WITH_LEAK_DETECTOR (EngineTransport)
    };
}
