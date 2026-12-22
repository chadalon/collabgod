# Patches to the downloaded Tracktion Engine source, applied at configure time.
# Included by Dependencies.cmake after the fetch.
#
# Each one is reported upstream and goes once Tracktion fixes it: then the patch stops
# matching, configure prints a warning, and it can be deleted with this file's entry.
# They are applied on every system, so Windows, macOS and Linux build the same source.
#
# A file is written only when its text changes, so configuring again does not touch its
# timestamp and trigger a rebuild. A local checkout given with
# FETCHCONTENT_SOURCE_DIR_TRACKTION is never patched: it is the developer's own tree.

include_guard(GLOBAL)

# A fifth argument, if given, is the earlier version of `new`: a source tree patched with it,
# such as a build folder or CI's cached sources, is brought up to `new` without a fresh
# download. (ARGV4, not ARGN: CMake would split a list of them at every semicolon of the C++.)
function(collabgod_patch_source file old new why)
    file(READ "${file}" text)
    # A checkout on Windows may have Windows line endings: match a patch of several lines either way.
    string(FIND "${text}" "\r\n" crlf)
    if(NOT crlf EQUAL -1)
        string(REPLACE "\n" "\r\n" old "${old}")
        string(REPLACE "\n" "\r\n" new "${new}")
    endif()
    string(FIND "${text}" "${new}" already)
    if(NOT already EQUAL -1)
        return()
    endif()
    if(ARGC GREATER 4)
        set(previous "${ARGV4}")
        if(NOT crlf EQUAL -1)
            string(REPLACE "\n" "\r\n" previous "${previous}")
        endif()
        string(FIND "${text}" "${previous}" found)
        string(FIND "${text}" "${previous}" last REVERSE)
        if(NOT found EQUAL -1 AND found EQUAL last)
            string(REPLACE "${previous}" "${new}" text "${text}")
            file(WRITE "${file}" "${text}")
            message(STATUS "Updated the patch to ${file}: ${why}")
            return()
        endif()
    endif()
    string(FIND "${text}" "${old}" found)
    string(FIND "${text}" "${old}" last REVERSE)
    if(found EQUAL -1 OR NOT found EQUAL last)
        message(WARNING "A patch no longer matches ${file} exactly once. Check whether upstream fixed it, and "
                        "remove the patch from cmake/TracktionPatches.cmake or cmake/JucePatches.cmake if so.")
        return()
    endif()
    string(REPLACE "${old}" "${new}" text "${text}")
    file(WRITE "${file}" "${text}")
    message(STATUS "Patched ${file}: ${why}")
endfunction()

if(FETCHCONTENT_SOURCE_DIR_TRACKTION)
    message(STATUS "Using a local Tracktion Engine checkout; not applying cmake/TracktionPatches.cmake")
    return()
endif()

set(_te "${tracktion_SOURCE_DIR}/modules/tracktion_engine")
set(_tg "${tracktion_SOURCE_DIR}/modules/tracktion_graph")

# 1. Prime the sinc resampler when a clip is read afresh (#29).
#
#    HighQualityResamplerReader (libsamplerate, used for a clip whose file is at another rate
#    than the device, docs/realtime.md "Resampling") resets its converter on a jump and starts
#    reading exactly at the new position, so its filter has only silence behind it and the
#    first frames ramp in. An edit to a sounding clip has Tracktion read it afresh, so every
#    such edit left a small tick, heard as crackle while edits came every frame on the
#    MacBook. The patch starts reading 128 frames earlier and discards them. At 48 kHz in
#    --edit-check's storm, ticks at block starts went from -63 to -78 dB and the clicks from
#    2 to 7 a run to none. Since patch 3 an edit that only changes a clip's end keeps
#    the reader, so --projection-test's edits to a resampled clip, which are all of that kind,
#    pass without this. An edit that adds a clip, moves its start or offset or changes its file
#    still starts the filter afresh, and so does a jump. So the test seeks in a resampled clip
#    of a steady level while it plays, and fails without the patch, where the level strays by
#    0.3 % for a moment.
#
#    A clip that starts partway through a block is read from before its file's start (t below
#    0), where the reader gives silence already. The first version of this patch moved that
#    read to the file's start, so the file's first frames landed in the part of the block
#    before the clip, which Tracktion clears: a clip lost up to a block of its start, its
#    transient, by where in the block it began (#187, heard on the MacBook as a kick drum on
#    every beat that sounded clicky on some beats and dull on others). The preroll is now
#    never below 0; --projection-test plays a click on every beat across the block and fails
#    without it.
#    Upstream: to be reported (#182).
set(_te_preroll_fixed "        // before t, so the first frames read do not ramp in from silence. Never before a
        // t below 0, a clip starting inside the block, which is silence there already (#187).
        const auto preroll = std::max<SampleCount> (0, std::min<SampleCount> (t, static_cast<SampleCount> (primeFrames)));")
set(_te_preroll_first "        // before t, so the first frames read do not ramp in from silence.
        const auto preroll = std::min<SampleCount> (t, static_cast<SampleCount> (primeFrames));")
set(_te_resampler_patch "    void setPosition (SampleCount t) override
    {
        if (std::abs (t - getReadPosition()) <= 1)
            return;

        // CollabGod patch (cmake/TracktionPatches.cmake): prime the filter from the frames
${_te_preroll_fixed}
        source->setPosition (TimePosition::fromSamples (t - preroll, destSampleRate));
        src_reset (src_state);
        failedToRead = false;

        if (preroll > 0)
        {
            auto view = primeScratch.getView().getStart (static_cast<choc::buffer::FrameCount> (preroll));
            readChunk (view);
        }

        readPosition = (double) t;
    }

    static constexpr choc::buffer::FrameCount primeFrames = 128;
    choc::buffer::ChannelArrayBuffer<float> primeScratch { choc::buffer::createChannelArrayBuffer ((choc::buffer::ChannelCount) source->getNumChannels(), primeFrames, [] { return 0.0f; }) };")
string(REPLACE "${_te_preroll_fixed}" "${_te_preroll_first}" _te_resampler_patch_first "${_te_resampler_patch}")
collabgod_patch_source("${_te}/playback/graph/tracktion_WaveNode.cpp"
"    void setPosition (SampleCount t) override
    {
        if (std::abs (t - getReadPosition()) <= 1)
            return;

        readPosition = (double) t;

        source->setPosition (TimePosition::fromSamples (t, destSampleRate));

        src_reset (src_state);
    }"
"${_te_resampler_patch}"
    "prime the sinc resampler on a jump (#29), never from after a clip's start (#187)"
    "${_te_resampler_patch_first}")

# 2. A new playback graph never costs a block of silence (#29).
#
#    Every graph rebuild posts a new graph to LockFreeMultiThreadedNodePlayer, and every post
#    called createThreads(), which takes the player's process lock to check the worker threads
#    are there. The audio thread only tries that lock, and plays nothing for the block when it
#    cannot have it at once. So a callback that came while a rebuild held the lock, or while the
#    system had paused the thread holding it, was a whole block of silence: about once in 3,000
#    rebuilds in --edit-check's storm, which failed CI. The patch remembers how many threads it
#    made and takes the lock only to change them. Every caller of createThreads() and
#    clearThreads() is a thread that may not run alongside another (setNode, setNumThreads,
#    clearNode, prepareToPlay), so the count needs no lock of its own. --projection-test posts
#    graphs while it plays and fails without it.
#    Upstream: to be reported (#182).
collabgod_patch_source("${_tg}/tracktion_graph/tracktion_LockFreeMultiThreadedNodePlayer.h"
"    RealTimeSpinLock processMutex;
    std::unique_ptr<ThreadPool> threadPool;"
"    RealTimeSpinLock processMutex;
    // CollabGod patch (cmake/TracktionPatches.cmake): how many threads createThreads() made,
    // or none, so a new graph takes processMutex only to change them.
    static constexpr size_t noThreadsCreated = static_cast<size_t> (-1);
    size_t threadsCreated = noThreadsCreated;
    std::unique_ptr<ThreadPool> threadPool;"
    "a new graph does not take the process lock (#29)")
collabgod_patch_source("${_tg}/tracktion_graph/tracktion_LockFreeMultiThreadedNodePlayer.cpp"
"void LockFreeMultiThreadedNodePlayer::clearThreads()
{
    const std::scoped_lock<RealTimeSpinLock> sl (processMutex);
    threadPool->clearThreads();
}

void LockFreeMultiThreadedNodePlayer::createThreads()
{
    const std::scoped_lock<RealTimeSpinLock> sl (processMutex);
    threadPool->createThreads (numThreadsToUse.load(), audioWorkgroup);
}"
"void LockFreeMultiThreadedNodePlayer::clearThreads()
{
    const std::scoped_lock<RealTimeSpinLock> sl (processMutex);
    threadPool->clearThreads();
    threadsCreated = noThreadsCreated;
}

void LockFreeMultiThreadedNodePlayer::createThreads()
{
    // CollabGod patch (cmake/TracktionPatches.cmake): every new graph calls this, and the audio
    // thread plays a block of silence if it finds processMutex taken, so take it only to
    // change the threads.
    const auto numThreads = numThreadsToUse.load();
    if (threadsCreated == numThreads)
        return;

    const std::scoped_lock<RealTimeSpinLock> sl (processMutex);
    threadPool->createThreads (numThreads, audioWorkgroup);
    threadsCreated = numThreads;
}"
    "a new graph does not take the process lock (#29)")

# 3. Keep a clip's reader when only its end changes (#29).
#
#    A new graph keeps a clip's file reader only if the clip's state hash is unchanged, and the
#    hash held its end. Otherwise WaveNodeRealTime starts a new reader and blends it in over 10
#    samples from the old one's last sample, held still: a bend at the start of the block, and
#    another where the blend ends. A fade on an edit cuts the old copy at the look-ahead, which
#    changes its end while it sounds, so every edit to a sounding clip bent a block: about 24
#    a second in --edit-check's storm, heard as crackle on the MacBook. The reader used the end
#    only to clear what comes after it, so the patch leaves the end out of the hash, gives the
#    reader no end, and clears after the end in the node, with the node's own. Nothing the old
#    graph shares with the new one changes. --projection-test shortens a clip while it plays
#    and fails without it.
#    Upstream: to be reported (#182).
collabgod_patch_source("${_te}/playback/graph/tracktion_WaveNode.cpp"
"    hash_combine (stateHash, removeRoundingError (editPositionTime.getStart()));
    hash_combine (stateHash, removeRoundingError (editPositionTime.getEnd()));
"
"    hash_combine (stateHash, removeRoundingError (editPositionTime.getStart()));
    // CollabGod patch (cmake/TracktionPatches.cmake): not the end, so a new graph keeps the reader
    // when only the end changed; processSection clears after it.
"
    "keep a clip's reader when only its end changes (#29)")
collabgod_patch_source("${_te}/playback/graph/tracktion_WaveNode.cpp"
"        auto editToClipTimeReader = std::make_unique<EditToClipTimeReader> (std::move (timeRangeReader), editPositionTime, offsetTime, speedRatio);"
"        // CollabGod patch (cmake/TracktionPatches.cmake): the reader does not stop at the clip's end, which
        // processSection clears, so a new graph keeps it when only the end changed.
        const TimeRange openEnded (editPositionTime.getStart(), TimePosition::fromSeconds (1.0e12));
        auto editToClipTimeReader = std::make_unique<EditToClipTimeReader> (std::move (timeRangeReader), openEnded, offsetTime, speedRatio);"
    "give a clip's reader no end (#29)")
collabgod_patch_source("${_te}/playback/graph/tracktion_WaveNode.cpp"
"        lastSampleFadeLength = std::min (numFrames, 40u);
        isFirstBlock = true; // Fade in the next block to avoid clicks
    }
"
"        lastSampleFadeLength = std::min (numFrames, 40u);
        isFirstBlock = true; // Fade in the next block to avoid clicks
    }

    // CollabGod patch (cmake/TracktionPatches.cmake): clear after the clip's end here, as the reader did
    // when the end was its own.
    if (editReader->isTimeBased() && sectionEditTime.contains (editPositionTime.getEnd()))
    {
        const auto timeToClearAtEnd = sectionEditTime.getEnd() - editPositionTime.getEnd();

        if (timeToClearAtEnd > 0_td)
        {
            const auto numSamplesToClearAtEnd = static_cast<choc::buffer::FrameCount> (numFrames * (timeToClearAtEnd / sectionEditTime.getLength()) + 0.5);
            pc.buffers.audio.getEnd (numSamplesToClearAtEnd).clear();
        }
    }
"
    "clear after a clip's end in its node (#29)")

# 4. A clip's fades follow a curve the session gives them (#198, ADR-0027).
#
#    Tracktion has four fixed fade shapes; the session's fades have a continuous curve, gain =
#    t^k with k = 2^(-3 * curve) (EngineProjection::fadePower in app/src/EngineProjection.h). A
#    clip's state may hold the power k of each fade, as collabgodFadeInPower and
#    collabgodFadeOutPower, which the patch hands to the clip's FadeInOutNode; it raises the
#    fade's position to that power for each sample, where the linear fade used it as it was. A power of 1, or none, is Tracktion's own fade, so other
#    clips and Tracktion's other fades are unchanged. The node allocates nothing and takes no
#    lock: std::pow on each sample of a fade, for each channel. --projection-test renders each
#    extreme of each fade and fails without it.
#    Upstream: a feature, not a bug: to be asked for, tracked on #182
#    (https://github.com/chadalon/collabgod/issues/182#issuecomment-7755720106).
collabgod_patch_source("${_te}/playback/graph/tracktion_FadeInOutNode.h"
"                   AudioFadeCurve::Type fadeInType, AudioFadeCurve::Type fadeOutType,
                   bool clearSamplesOutsideFade);"
"                   AudioFadeCurve::Type fadeInType, AudioFadeCurve::Type fadeOutType,
                   bool clearSamplesOutsideFade,
                   // CollabGod patch (cmake/TracktionPatches.cmake): gain = alpha^power, where 1 is the type's own.
                   double fadeInPower = 1.0, double fadeOutPower = 1.0);"
    "fade curves: the node's powers (#198)")
collabgod_patch_source("${_te}/playback/graph/tracktion_FadeInOutNode.h"
"    AudioFadeCurve::Type fadeInType, fadeOutType;
    bool clearExtraSamples = true;"
"    AudioFadeCurve::Type fadeInType, fadeOutType;
    // CollabGod patch (cmake/TracktionPatches.cmake): each fade's power, 1 for the type's own curve.
    double fadeInPower = 1.0, fadeOutPower = 1.0;
    bool clearExtraSamples = true;"
    "fade curves: the node's powers (#198)")
collabgod_patch_source("${_te}/playback/graph/tracktion_FadeInOutNode.cpp"
"    inline void processSection (choc::buffer::ChannelArrayView<float> audio, TimeRange editTime,
                                TimeRange fadeIn, AudioFadeCurve::Type fadeInType,
                                TimeRange fadeOut, AudioFadeCurve::Type fadeOutType,
                                bool clearExtraSamples)
    {"
"    // CollabGod patch (cmake/TracktionPatches.cmake): a fade section whose gain is alpha^power, or the
    // type's own curve when the power is 1. Allocates nothing.
    inline void applyFadeSection (juce::AudioBuffer<float>& buffer, int startSample, int numSamples,
                                  AudioFadeCurve::Type type, double power, double startAlpha, double endAlpha)
    {
        if (power == 1.0)
        {
            AudioFadeCurve::applyCrossfadeSection (buffer, startSample, numSamples, type, (float) startAlpha, (float) endAlpha);
            return;
        }

        const auto delta = (endAlpha - startAlpha) / numSamples;
        auto channels = buffer.getArrayOfWritePointers();

        for (int i = 0; i < numSamples; ++i)
        {
            const auto alpha = juce::jlimit (0.0, 1.0, startAlpha + delta * i);
            const auto gain = alpha > 0.0 ? (float) std::pow (alpha, power) : 0.0f;

            for (int channel = 0; channel < buffer.getNumChannels(); ++channel)
                channels[channel][startSample + i] *= gain;
        }
    }

    inline void processSection (choc::buffer::ChannelArrayView<float> audio, TimeRange editTime,
                                TimeRange fadeIn, AudioFadeCurve::Type fadeInType,
                                TimeRange fadeOut, AudioFadeCurve::Type fadeOutType,
                                bool clearExtraSamples, double fadeInPower, double fadeOutPower)
    {"
    "fade curves: apply a power (#198)")
collabgod_patch_source("${_te}/playback/graph/tracktion_FadeInOutNode.cpp"
"                AudioFadeCurve::applyCrossfadeSection (buffer,
                                                       startSamp, endSamp - startSamp,
                                                       fadeInType,
                                                       (float) alpha1,
                                                       (float) alpha2);"
"                applyFadeSection (buffer, startSamp, endSamp - startSamp, fadeInType, fadeInPower, alpha1, alpha2);"
    "fade curves: apply a power (#198)")
collabgod_patch_source("${_te}/playback/graph/tracktion_FadeInOutNode.cpp"
"                AudioFadeCurve::applyCrossfadeSection (buffer,
                                                       startSamp, endSamp - startSamp,
                                                       fadeOutType,
                                                       juce::jlimit (0.0f, 1.0f, (float) (1.0 - alpha1)),
                                                       juce::jlimit (0.0f, 1.0f, (float) (1.0 - alpha2)));"
"                applyFadeSection (buffer, startSamp, endSamp - startSamp, fadeOutType, fadeOutPower,
                                  juce::jlimit (0.0, 1.0, 1.0 - alpha1), juce::jlimit (0.0, 1.0, 1.0 - alpha2));"
    "fade curves: apply a power (#198)")
collabgod_patch_source("${_te}/playback/graph/tracktion_FadeInOutNode.cpp"
"                              bool clearSamplesOutsideFade)
    : TracktionEngineNode (ps),
      input (std::move (inputNode)),
      fadeIn (in),
      fadeOut (out),
      fadeInType (fadeInType_),
      fadeOutType (fadeOutType_),
      clearExtraSamples (clearSamplesOutsideFade)"
"                              bool clearSamplesOutsideFade,
                              double fadeInPower_, double fadeOutPower_)
    : TracktionEngineNode (ps),
      input (std::move (inputNode)),
      fadeIn (in),
      fadeOut (out),
      fadeInType (fadeInType_),
      fadeOutType (fadeOutType_),
      fadeInPower (fadeInPower_),
      fadeOutPower (fadeOutPower_),
      clearExtraSamples (clearSamplesOutsideFade)"
    "fade curves: the node's powers (#198)")
collabgod_patch_source("${_te}/playback/graph/tracktion_FadeInOutNode.cpp"
"                                fadeOut + dynamicOffset, fadeOutType,
                                clearExtraSamples);"
"                                fadeOut + dynamicOffset, fadeOutType,
                                clearExtraSamples, fadeInPower, fadeOutPower);"
    "fade curves: apply a power (#198)")
collabgod_patch_source("${_te}/playback/graph/tracktion_EditNodeBuilder.cpp"
"                                        clip.getFadeInType(), clip.getFadeOutType(),
                                        true);"
"                                        clip.getFadeInType(), clip.getFadeOutType(),
                                        true,
                                        // CollabGod patch (cmake/TracktionPatches.cmake): each fade's power, if the clip has one.
                                        static_cast<double> (clip.state.getProperty (juce::Identifier (\"collabgodFadeInPower\"), 1.0)),
                                        static_cast<double> (clip.state.getProperty (juce::Identifier (\"collabgodFadeOutPower\"), 1.0)));"
    "fade curves: a clip's powers (#198)")

# 5. An edit's hand-over from a clip as it was to the clip as it is, in the device's own time (#224).
#
#    When a sounding clip is edited, EngineProjection keeps the clip as it was and adds the clip
#    as it is, whole, and the two cross over a little ahead of the playhead. The crossing used
#    to be made of each clip's own fades, cut to fit, which can't keep a fade's curve through
#    the crossing, so an edit inside a fade waited for the fade to end; and it was placed on the
#    timeline, which a loop plays again. Now a clip's state may hold a hand-over range of the
#    device's reference samples, which only go forward: collabgodEnterFrom and collabgodEnterTo,
#    over which the clip rises from silence to its full level, and collabgodLeaveFrom and
#    collabgodLeaveTo, over which it falls to silence and stays there. The patch gives them to
#    the clip's FadeInOutNode, made for a clip that has either even if it has no fade, which
#    multiplies each sample by a straight line between them, on top of the clip's own fades.
#    Since both clips keep their own fades whole, the two add up to the clip as it was turned
#    into the clip as it is over the crossing, inside a fade or not, wherever the playhead is
#    and however often a loop goes round. The node allocates nothing and takes no lock.
#    --projection-test fails without it, with a cut at every edit made while a clip plays.
#    Upstream: a feature, not a bug: to be asked for, tracked on #182
#    (https://github.com/chadalon/collabgod/issues/182#issuecomment-7755720106).
collabgod_patch_source("${_te}/playback/graph/tracktion_FadeInOutNode.h"
"    void setDynamicOffsetTime (TimeDuration) override;"
"    void setDynamicOffsetTime (TimeDuration) override;

    // CollabGod patch (cmake/TracktionPatches.cmake): an edit's hand-over, in reference samples;
    // an empty range is none. Rises from silence over `enter`, falls to silence over `leave`.
    void setHandover (juce::Range<int64_t> enter, juce::Range<int64_t> leave);"
    "hand-over: the node's ranges (#224)")
collabgod_patch_source("${_te}/playback/graph/tracktion_FadeInOutNode.h"
"    bool clearExtraSamples = true;
    TimeDuration dynamicOffset;"
"    bool clearExtraSamples = true;
    // CollabGod patch (cmake/TracktionPatches.cmake): an edit's hand-over, in reference samples.
    juce::Range<int64_t> enterRange, leaveRange;
    TimeDuration dynamicOffset;"
    "hand-over: the node's ranges (#224)")
collabgod_patch_source("${_te}/playback/graph/tracktion_FadeInOutNode.cpp"
"            if (endSamp < numSamples)
                audio.fromFrame ((choc::buffer::FrameCount) endSamp).clear();
        }
    }
}"
"            if (endSamp < numSamples)
                audio.fromFrame ((choc::buffer::FrameCount) endSamp).clear();
        }
    }

    // CollabGod patch (cmake/TracktionPatches.cmake): an edit's hand-over (#224). The gain at a
    // reference sample: a straight line up over `enter`, down over `leave`, 1 outside both.
    inline double handoverGain (double reference, juce::Range<int64_t> enter, juce::Range<int64_t> leave)
    {
        double gain = 1.0;
        if (! enter.isEmpty())
            gain *= juce::jlimit (0.0, 1.0, (reference - (double) enter.getStart()) / (double) enter.getLength());
        if (! leave.isEmpty())
            gain *= juce::jlimit (0.0, 1.0, ((double) leave.getEnd() - reference) / (double) leave.getLength());
        return gain;
    }

    // Whether a block over these reference samples is anything but its own level.
    inline bool handoverNeeded (juce::Range<int64_t> block, juce::Range<int64_t> enter, juce::Range<int64_t> leave)
    {
        return (! enter.isEmpty() && block.getStart() < enter.getEnd())
            || (! leave.isEmpty() && block.getEnd() > leave.getStart());
    }

    // Multiplies the block by the hand-over's gain, sample by sample. Allocates nothing.
    inline void applyHandover (choc::buffer::ChannelArrayView<float> audio, juce::Range<int64_t> block,
                               juce::Range<int64_t> enter, juce::Range<int64_t> leave)
    {
        const auto numFrames = (int) audio.getNumFrames();
        if (numFrames == 0)
            return;

        // Silent all through: before it enters, or after it has left.
        if ((! enter.isEmpty() && block.getEnd() <= enter.getStart())
            || (! leave.isEmpty() && block.getStart() >= leave.getEnd()))
        {
            audio.clear();
            return;
        }

        auto buffer = tracktion::graph::toAudioBuffer (audio);
        auto channels = buffer.getArrayOfWritePointers();
        const auto perFrame = (double) block.getLength() / numFrames;

        for (int i = 0; i < numFrames; ++i)
        {
            const auto gain = (float) handoverGain ((double) block.getStart() + perFrame * i, enter, leave);
            for (int channel = 0; channel < buffer.getNumChannels(); ++channel)
                channels[channel][i] *= gain;
        }
    }
}"
    "hand-over: apply it (#224)")
collabgod_patch_source("${_te}/playback/graph/tracktion_FadeInOutNode.cpp"
"void FadeInOutNode::setDynamicOffsetTime (TimeDuration newOffset)
{
    dynamicOffset = newOffset;
}"
"void FadeInOutNode::setDynamicOffsetTime (TimeDuration newOffset)
{
    dynamicOffset = newOffset;
}

// CollabGod patch (cmake/TracktionPatches.cmake): an edit's hand-over (#224).
void FadeInOutNode::setHandover (juce::Range<int64_t> enter, juce::Range<int64_t> leave)
{
    enterRange = enter;
    leaveRange = leave;
}"
    "hand-over: set it (#224)")
#    The block is handed over by its range on the timeline alone, never by whether the playhead
#    plays now: a stop lands at any moment, and the block's range was taken before it (patch 6, #228).
set(_te_handover_live "    // CollabGod patch (cmake/TracktionPatches.cmake): an edit's hand-over needs the block too (#224).
    const bool handover = getPlayHead().isPlaying() && ! editTimeRange.isEmpty()
                       && fade_utils::handoverNeeded (getReferenceSampleRange(), enterRange, leaveRange);

    if (! renderingNeeded (editTimeRange) && ! handover)
    {")
collabgod_patch_source("${_te}/playback/graph/tracktion_FadeInOutNode.cpp"
"    if (! renderingNeeded (editTimeRange))
    {"
"    // CollabGod patch (cmake/TracktionPatches.cmake): an edit's hand-over needs the block too (#224).
    // By the block's range alone, empty if it was taken stopped, never by whether the playhead plays
    // now, which a stop on the message thread changes after the range was taken (#228).
    const bool handover = ! editTimeRange.isEmpty()
                       && fade_utils::handoverNeeded (getReferenceSampleRange(), enterRange, leaveRange);

    if (! renderingNeeded (editTimeRange) && ! handover)
    {"
    "hand-over: process the block (#224), by its range alone (#228)"
    "${_te_handover_live}")
collabgod_patch_source("${_te}/playback/graph/tracktion_FadeInOutNode.cpp"
"                                clearExtraSamples, fadeInPower, fadeOutPower);
}"
"                                clearExtraSamples, fadeInPower, fadeOutPower);

    // CollabGod patch (cmake/TracktionPatches.cmake): an edit's hand-over (#224).
    if (handover)
        fade_utils::applyHandover (destAudioBlock, getReferenceSampleRange(), enterRange, leaveRange);
}"
    "hand-over: apply it (#224)")
collabgod_patch_source("${_te}/playback/graph/tracktion_EditNodeBuilder.cpp"
"    auto fIn = clip.getFadeIn();
    auto fOut = clip.getFadeOut();

    if (fIn > 0_td || fOut > 0_td)
    {"
"    auto fIn = clip.getFadeIn();
    auto fOut = clip.getFadeOut();

    // CollabGod patch (cmake/TracktionPatches.cmake): an edit's hand-over, if the clip has one (#224).
    const auto collabgodRange = [&clip] (const char* from, const char* to)
    {
        const auto start = clip.state.getProperty (juce::Identifier (from));
        const auto end = clip.state.getProperty (juce::Identifier (to));
        if (start.isVoid() || end.isVoid())
            return juce::Range<int64_t>();
        return juce::Range<int64_t> ((int64_t) (juce::int64) start, (int64_t) (juce::int64) end);
    };
    const auto collabgodEnter = collabgodRange (\"collabgodEnterFrom\", \"collabgodEnterTo\");
    const auto collabgodLeave = collabgodRange (\"collabgodLeaveFrom\", \"collabgodLeaveTo\");

    if (fIn > 0_td || fOut > 0_td || ! collabgodEnter.isEmpty() || ! collabgodLeave.isEmpty())
    {"
    "hand-over: a clip's ranges (#224)")
collabgod_patch_source("${_te}/playback/graph/tracktion_EditNodeBuilder.cpp"
"                                        static_cast<double> (clip.state.getProperty (juce::Identifier (\"collabgodFadeOutPower\"), 1.0)));
    }"
"                                        static_cast<double> (clip.state.getProperty (juce::Identifier (\"collabgodFadeOutPower\"), 1.0)));
        // CollabGod patch (cmake/TracktionPatches.cmake): an edit's hand-over (#224).
        static_cast<FadeInOutNode&> (*node).setHandover (collabgodEnter, collabgodLeave);
    }"
    "hand-over: a clip's ranges (#224)")

# 6. A stop inside a fade or an edit's hand-over plays no louder than the clip was playing (#228).
#
#    Two ways a stop let a clip out at its full level, a loud click near the end of a long fade
#    out, and inside an edit's hand-over the copy that had left as well as the one coming in:
#
#    - On every stop. Stopping moves the playhead, so the first stopped block is not contiguous
#      with the last, and WaveNodeRealTime ramps down over 40 samples from the last sample it
#      read, so as not to click. That sample is from before the clip's FadeInOutNode, which
#      passed the stopped block through as it was: a ramp from the clip's full level. The node
#      now remembers the gain it gave the last sample of the last block it played (its fades,
#      and the hand-over), and holds it while stopped, so the ramp starts from what was heard.
#    - Now and then. Tracktion takes each block's place on the timeline from the playhead once,
#      at its start, and defers play to a block's start but not stop. FadeInOutNode asked the
#      playhead, live, whether it was playing, so a stop on the message thread that landed
#      after the block's range was taken and before the node ran passed the rest of the block
#      through with no fade. A block taken while stopped has an empty range already, so the
#      node goes by the range alone, as patch 5's hand-over now does.
#
#    The gain is shared with the node for the same clip in the graph a new one replaces, as
#    WaveNodeRealTime shares the last sample its ramp starts from, so a graph rebuilt as the
#    transport stops (an edit in the same frame, or the fades ended on the stop) holds it too.
#    Neither allocates or takes a lock on the audio thread: a gain worked out once a block, an
#    atomic store, and a multiply while stopped. --projection-test stops a clip inside its fade
#    out, during an edit's hand-over and in the frame of an edit, and stops the playhead from
#    inside the graph between the two, and fails without it.
#    Upstream: to be reported (#182).
collabgod_patch_source("${_te}/playback/graph/tracktion_FadeInOutNode.h"
"    bool isReadyToProcess() override;
    void process (ProcessContext&) override;"
"    bool isReadyToProcess() override;
    void process (ProcessContext&) override;

    // CollabGod patch (cmake/TracktionPatches.cmake): takes on the held gain of the node it replaces (#228).
    void prepareToPlay (const tracktion::graph::PlaybackInitialisationInfo&) override;"
    "a stop inside a fade: take on the gain held (#228)")
collabgod_patch_source("${_te}/playback/graph/tracktion_FadeInOutNode.h"
"    bool renderingNeeded (TimeRange);"
"    bool renderingNeeded (TimeRange);

    // CollabGod patch (cmake/TracktionPatches.cmake): the gain the last block played ended at, held
    // while stopped (#228). Shared with the node for the same clip in the graph this one replaces, as
    // WaveNodeRealTime shares the last sample its ramp starts from: a graph rebuilt as the transport
    // stops plays the first stopped block.
    std::shared_ptr<std::atomic<float>> lastGain = std::make_shared<std::atomic<float>> (1.0f);
    float gainAtEnd (TimeRange editTime, juce::Range<int64_t> reference, int numFrames) const;"
    "a stop inside a fade: the gain to hold (#228)")
collabgod_patch_source("${_te}/playback/graph/tracktion_FadeInOutNode.cpp"
"    destMidiBlock.copyFrom (sourceBuffers.midi);
"
"    destMidiBlock.copyFrom (sourceBuffers.midi);

    // CollabGod patch (cmake/TracktionPatches.cmake): stopped, the clip's reader ramps down from the
    // last sample it read, which is from before this node: at the gain the last block ended at, the
    // ramp starts from what was heard (#228). Playing, that gain is this block's.
    if (editTimeRange.isEmpty())
    {
        if (const auto held = lastGain->load (std::memory_order_relaxed); held != 1.0f)
        {
            graph::copyIfNotAliased (destAudioBlock, sourceBuffers.audio);

            if (held == 0.0f)
                destAudioBlock.clear();
            else
                tracktion::graph::toAudioBuffer (destAudioBlock).applyGain (held);

            return;
        }
    }
    else
    {
        lastGain->store (gainAtEnd (editTimeRange, getReferenceSampleRange(), (int) destAudioBlock.getNumFrames()),
                         std::memory_order_relaxed);
    }
"
    "a stop inside a fade: hold the gain (#228)")
collabgod_patch_source("${_te}/playback/graph/tracktion_FadeInOutNode.cpp"
"bool FadeInOutNode::renderingNeeded (const TimeRange timelineRange)
{
    if (! getPlayHead().isPlaying())
        return false;

    if (timelineRange.isEmpty())
        return false;"
"// CollabGod patch (cmake/TracktionPatches.cmake): the node for the same clip in the graph this one
// replaces held the gain a stop must start from; it goes on holding it, here (#228).
void FadeInOutNode::prepareToPlay (const tracktion::graph::PlaybackInitialisationInfo& info)
{
    if (auto old = tracktion::graph::findNodeWithIDIfNonZero<FadeInOutNode> (info.nodeGraphToReplace,
                                                                             getNodeProperties().nodeID))
        lastGain = old->lastGain;
}

// CollabGod patch (cmake/TracktionPatches.cmake): the gain this node gives the last sample of a block
// over these times, from the clip's fades, what is cleared outside them, and an edit's hand-over (#228).
float FadeInOutNode::gainAtEnd (TimeRange editTime, juce::Range<int64_t> reference, int numFrames) const
{
    const auto frames = std::max (1, numFrames);
    const auto t = editTime.getEnd().inSeconds() - editTime.getLength().inSeconds() / frames;
    const auto in = fadeIn + dynamicOffset, out = fadeOut + dynamicOffset;

    if (clearExtraSamples && (t < in.getStart().inSeconds() || t >= out.getEnd().inSeconds()))
        return 0.0f;

    const auto curve = [] (AudioFadeCurve::Type type, double power, double alpha)
    {
        alpha = juce::jlimit (0.0, 1.0, alpha);
        if (power == 1.0)
            return (double) AudioFadeCurve::alphaToGainForType (type, (float) alpha);
        return alpha > 0.0 ? std::pow (alpha, power) : 0.0;
    };

    // Only inside a fade: outside them, what is not cleared is passed through as it is.
    double gain = 1.0;
    if (in.getLength() > 0s && t >= in.getStart().inSeconds() && t < in.getEnd().inSeconds())
        gain *= curve (fadeInType, fadeInPower, (t - in.getStart().inSeconds()) / in.getLength().inSeconds());
    if (out.getLength() > 0s && t >= out.getStart().inSeconds() && t < out.getEnd().inSeconds())
        gain *= curve (fadeOutType, fadeOutPower, (out.getEnd().inSeconds() - t) / out.getLength().inSeconds());

    const auto perFrame = (double) reference.getLength() / frames;
    gain *= fade_utils::handoverGain ((double) reference.getEnd() - perFrame, enterRange, leaveRange);
    return (float) gain;
}

bool FadeInOutNode::renderingNeeded (const TimeRange timelineRange)
{
    // CollabGod patch (cmake/TracktionPatches.cmake): by the block's range alone, empty if it was taken
    // stopped, never by whether the playhead plays now, which a stop on the message thread changes
    // after the range was taken (#228).
    if (timelineRange.isEmpty())
        return false;"
    "a stop inside a fade: go by the block's range (#228)")

# 7. A clip whose read missed the file cache comes back in over 10 ms, not 10 samples (#185).
#
#    The product plays clips through WaveNodeRealTime, whose reads never wait (docs/realtime.md,
#    "The engine's own code"): a read the file cache cannot answer at once leaves the clip
#    silent for the block. That happens to a file Tracktion has not read before: it maps a WAV
#    or AIFF file on a thread that looks for new files every 20 ms, and decodes a compressed
#    file from its start on another, so a clip is silent until the map lands or the decoder has
#    reached where it plays. The first read that lands was blended in over 10 samples from the
#    silence: the waveform at its full level within a quarter of a millisecond, wherever it had
#    got to, a click. Pressing play on a clip just made, or adding a clip under the playhead
#    from a file not read before while the machine or the disk is busy, did it; so did a long
#    compressed file played from far in.
#
#    The patch plays a block whose read missed as silence, all of it (a reader that fails part
#    way through a block leaves the rest of the block as it was), and multiplies the clip by a
#    straight line from silence to its level over the 10 ms after the first read that lands.
#    How far the line has got is shared with the node for the same clip in the graph a new one
#    replaces, as the last sample is, so an edit during the 10 ms does not jump to the full
#    level. It allocates nothing and takes no lock: a counter, and a multiply per sample for
#    10 ms. --projection-test plays clips from files not read before and fails without it.
#
#    What is remembered of a missed read is for the block that follows it. A read that lands
#    where the clip starts in the block, or where play has jumped to (play pressed, a seek), is
#    a start of its own, with Tracktion's own 40 samples where it jumped: what an earlier
#    missed read left is dropped there. Without that, a read that missed, a stop, and play from
#    before the clip once its file was mapped faded the clip's first 10 ms in, and its attack
#    was gone; --projection-test plays that and fails without it.
#    Upstream: to be reported (#182).
collabgod_patch_source("${_te}/playback/graph/tracktion_WaveNode.h"
"    std::shared_ptr<std::vector<float>> channelState;
"
"    std::shared_ptr<std::vector<float>> channelState;

    // CollabGod patch (cmake/TracktionPatches.cmake): a read that missed the file cache, and how much
    // is left of the 10 ms over which the clip comes back in after it (#185). Shared with the node for
    // the same clip in the graph this one replaces, as channelState is.
    struct MissedRead
    {
        bool thisBlock = false, lastBlock = false;
        uint32_t framesLeft = 0;
    };
    std::shared_ptr<MissedRead> missedRead = std::make_shared<MissedRead>();
"
    "a clip back from a missed read: what to remember (#185)")
collabgod_patch_source("${_te}/playback/graph/tracktion_WaveNode.cpp"
"    // This will be used to fade out the last block if the state hash is different
    channelState = other.channelState;
"
"    // This will be used to fade out the last block if the state hash is different
    channelState = other.channelState;
    // CollabGod patch (cmake/TracktionPatches.cmake): and how far it has come back in from a missed read (#185).
    missedRead = other.missedRead;
"
    "a clip back from a missed read: keep it across a new graph (#185)")
collabgod_patch_source("${_te}/playback/graph/tracktion_WaveNode.cpp"
"    else
    {
        lastSampleFadeLength = std::min (numFrames, 40u);
        isFirstBlock = true; // Fade in the next block to avoid clicks"
"    else
    {
        // CollabGod patch (cmake/TracktionPatches.cmake): the read missed the file cache. The block is
        // silent, all of it: a reader that fails part way through leaves the rest as it was (#185).
        pc.buffers.audio.clear();
        missedRead->thisBlock = true;
        lastSampleFadeLength = std::min (numFrames, 40u);
        isFirstBlock = true; // Fade in the next block to avoid clicks"
    "a clip back from a missed read: the missed block is silent (#185)")
collabgod_patch_source("${_te}/playback/graph/tracktion_WaveNode.cpp"
"    if (editReader->read (sectionEditBeats, sectionEditTime, pc.buffers.audio, isContiguous, getPlaybackSpeedRatio()))
    {
        if (! isContiguous && (! getPlayHeadState().isFirstBlockOfLoop()) && (! sectionContainsStartOfClip))"
"    if (editReader->read (sectionEditBeats, sectionEditTime, pc.buffers.audio, isContiguous, getPlaybackSpeedRatio()))
    {
        // CollabGod patch (cmake/TracktionPatches.cmake): a read that lands where the clip starts in this
        // block, or where play jumped to, is a start of its own, with the 40 samples below where it
        // jumped: what a read that missed before it left is dropped, or the clip's start would be faded
        // in over 10 ms long after the miss (#185).
        if (sectionContainsStartOfClip || (! isContiguous && ! getPlayHeadState().isFirstBlockOfLoop()))
        {
            missedRead->lastBlock = false;
            missedRead->framesLeft = 0;
        }

        if (! isContiguous && (! getPlayHeadState().isFirstBlockOfLoop()) && (! sectionContainsStartOfClip))"
    "a clip back from a missed read: not at a start of its own (#185)")
collabgod_patch_source("${_te}/playback/graph/tracktion_WaveNode.cpp"
"    // Crossfade if a fade needs to be applied
    jassert (numChannels <= (choc::buffer::ChannelCount) channelState->size()); // this should always have been made big enough
"
"    // CollabGod patch (cmake/TracktionPatches.cmake): back from a read that missed the file cache, the
    // clip comes in over 10 ms from silence, not over the 10 samples below (#185). A stopped block has
    // an empty range and reads nothing: it neither starts the 10 ms nor uses them up.
    if (std::exchange (missedRead->thisBlock, false))
    {
        missedRead->lastBlock = true;
        missedRead->framesLeft = 0;
    }
    else if (! sectionEditTime.isEmpty())
    {
        const auto rampFrames = static_cast<uint32_t> (std::max (1.0, 0.01 * outputSampleRate));

        if (std::exchange (missedRead->lastBlock, false))
            missedRead->framesLeft = rampFrames;

        if (const auto left = std::min (missedRead->framesLeft, rampFrames); left > 0)
        {
            const auto framesNow = std::min (static_cast<uint32_t> (numFrames), left);

            for (choc::buffer::ChannelCount channel = 0; channel < numChannels; ++channel)
            {
                const auto dest = pc.buffers.audio.getIterator (channel).sample;

                for (uint32_t i = 0; i < framesNow; ++i)
                    dest[i] *= static_cast<float> (rampFrames - left + i) / static_cast<float> (rampFrames);
            }

            missedRead->framesLeft = left - framesNow;
        }
    }

    // Crossfade if a fade needs to be applied
    jassert (numChannels <= (choc::buffer::ChannelCount) channelState->size()); // this should always have been made big enough
"
    "a clip back from a missed read: come in over 10 ms (#185)")
