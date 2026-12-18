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
collabgod_patch_source("${_te}/playback/graph/tracktion_FadeInOutNode.cpp"
"    if (! renderingNeeded (editTimeRange))
    {"
"    // CollabGod patch (cmake/TracktionPatches.cmake): an edit's hand-over needs the block too (#224).
    const bool handover = getPlayHead().isPlaying() && ! editTimeRange.isEmpty()
                       && fade_utils::handoverNeeded (getReferenceSampleRange(), enterRange, leaveRange);

    if (! renderingNeeded (editTimeRange) && ! handover)
    {"
    "hand-over: process the block (#224)")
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
