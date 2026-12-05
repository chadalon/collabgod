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
#    2 to 7 a run to none; --projection-test edits a resampled clip while it plays and fails
#    without it.
#    Upstream: to be reported (#182).
collabgod_patch_source("${_te}/playback/graph/tracktion_WaveNode.cpp"
"    void setPosition (SampleCount t) override
    {
        if (std::abs (t - getReadPosition()) <= 1)
            return;

        readPosition = (double) t;

        source->setPosition (TimePosition::fromSamples (t, destSampleRate));

        src_reset (src_state);
    }"
"    void setPosition (SampleCount t) override
    {
        if (std::abs (t - getReadPosition()) <= 1)
            return;

        // CollabGod patch (cmake/TracktionPatches.cmake): prime the filter from the frames
        // before t, so the first frames read do not ramp in from silence.
        const auto preroll = std::min<SampleCount> (t, static_cast<SampleCount> (primeFrames));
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
    choc::buffer::ChannelArrayBuffer<float> primeScratch { choc::buffer::createChannelArrayBuffer ((choc::buffer::ChannelCount) source->getNumChannels(), primeFrames, [] { return 0.0f; }) };"
    "prime the sinc resampler on a jump (#29)")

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

# 4. PROTOTYPE for #181, not for merging: r8brain-free-src in place of libsamplerate.
#
#    A clip given ResamplingQuality::sincBest is read through r8brain's CDSPResampler instead
#    of libsamplerate, so the app can compare the two by setting COLLABGOD_PROTO_RESAMPLER=r8brain
#    (EngineProjection::resamplingFor). COLLABGOD_PROTO_R8_TRANSBAND and COLLABGOD_PROTO_R8_ATTEN
#    set its transition band (percent) and attenuation (dB); the defaults are CDSPResampler24's.
#    Like patch 1, a jump primes the filter from the frames before it, here half the filter's
#    length. A clip's speed ratio is not supported: r8brain converts at one fixed ratio.
collabgod_patch_source("${_te}/tracktion_engine_playback.cpp"
"#include \"tracktion_engine.h\"
"
"#include \"tracktion_engine.h\"

// CollabGod prototype (cmake/TracktionPatches.cmake, #181).
#include <CDSPResampler.h>
"
    "PROTOTYPE: include r8brain (#181)")
collabgod_patch_source("${_te}/playback/graph/tracktion_WaveNode.cpp"
"class HighQualityResamplerReader final  : public ResamplerReader
{"
"// CollabGod prototype (cmake/TracktionPatches.cmake, #181): r8brain-free-src in place of libsamplerate.
class R8brainResamplerReader final : public ResamplerReader
{
public:
    R8brainResamplerReader (std::unique_ptr<AudioReader> input, double sampleRateToConvertTo)
        : ResamplerReader (std::move (input)),
          numChannels ((int) source->getNumChannels()),
          destSampleRate (sampleRateToConvertTo)
    {
        const auto envOr = [] (const char* name, double fallback)
        {
            const char* v = std::getenv (name);
            return v != nullptr ? std::atof (v) : fallback;
        };
        const double transBand = envOr (\"COLLABGOD_PROTO_R8_TRANSBAND\", 2.0);
        const double atten = envOr (\"COLLABGOD_PROTO_R8_ATTEN\", 206.91);

        for (int c = 0; c < numChannels; ++c)
            resamplers.push_back (std::make_unique<r8b::CDSPResampler> (sourceSampleRate, destSampleRate, (int) chunkSize,
                                                                       transBand, atten, r8b::fprLinearPhase));

        const int lookahead = resamplers.empty() ? 0 : resamplers[0]->getInLenBeforeOutPos (0);
        primeFrames = static_cast<SampleCount> (std::ceil (lookahead * destSampleRate / sourceSampleRate)) + 1;
        const int maxOut = resamplers.empty() ? 0 : resamplers[0]->getMaxOutLen ((int) chunkSize);
        fifoCapacity = (size_t) maxOut + chunkSize + 16;

        for (int c = 0; c < numChannels; ++c)
            fifo.emplace_back (fifoCapacity, 0.0f);

        inDouble.assign (chunkSize, 0.0);
        discard = choc::buffer::createChannelArrayBuffer ((choc::buffer::ChannelCount) numChannels, chunkSize, [] { return 0.0f; });
    }

    SampleCount getPosition() override      { return static_cast<SampleCount> (readPosition + 0.5); }
    double getSampleRate() override         { return destSampleRate; }
    void setSpeedRatio (double r) override  { assert (r == 1.0); juce::ignoreUnused (r); }
    void setGains (float l, float r) override { gains[0] = l; gains[1] = r; }
    void reset() override {}

    void setPosition (TimePosition t) override
    {
        setPosition (toSamples (t, destSampleRate));
    }

    void setPosition (SampleCount t) override
    {
        if (std::abs (t - getPosition()) <= 1)
            return;

        // Prime the filter from the frames before t, as patch 1 does for libsamplerate.
        const auto preroll = std::min<SampleCount> (t, primeFrames);
        source->setPosition (TimePosition::fromSamples (t - preroll, destSampleRate));

        for (auto& r : resamplers)
            r->clear();

        fifoFrames = 0;
        failedToRead = false;

        for (SampleCount left = preroll; left > 0;)
        {
            const auto n = static_cast<choc::buffer::FrameCount> (std::min<SampleCount> (left, chunkSize));
            readChunk (discard.getView().getStart (n));
            left -= n;
        }

        readPosition = (double) t;
    }

    bool readSamples (choc::buffer::ChannelArrayView<float>& destBuffer) override
    {
        const auto numFramesToDo = destBuffer.getNumFrames();

        for (choc::buffer::FrameCount start = 0; start < numFramesToDo;)
        {
            const auto n = std::min (numFramesToDo - start, chunkSize);

            if (! readChunk (destBuffer.getFrameRange ({ start, start + n })))
                return false;

            start += n;
        }

        if (gains[0] != 1.0f || gains[1] != 1.0f)
        {
            choc::buffer::applyGain (destBuffer.getChannel (0), gains[0]);

            if (destBuffer.getNumChannels() > 1)
                choc::buffer::applyGain (destBuffer.getChannel (1), gains[1]);
        }

        return true;
    }

private:
    static constexpr choc::buffer::FrameCount chunkSize = 256;
    const int numChannels;
    const double destSampleRate;
    const double sourceSampleRate { source->getSampleRate() };

    std::vector<std::unique_ptr<r8b::CDSPResampler>> resamplers;
    std::vector<std::vector<float>> fifo;
    size_t fifoCapacity = 0, fifoFrames = 0;
    std::vector<double> inDouble;
    SampleCount primeFrames = 0;
    choc::buffer::ChannelArrayBuffer<float> scratchBuffer { choc::buffer::createChannelArrayBuffer ((choc::buffer::ChannelCount) numChannels, chunkSize, [] { return 0.0f; }) };
    choc::buffer::ChannelArrayBuffer<float> discard;

    double readPosition = 0.0;
    float gains[2] = { 1.0f, 1.0f };
    bool failedToRead = false;

    bool readChunk (const choc::buffer::ChannelArrayView<float>& destBuffer)
    {
        const auto numFramesToDo = destBuffer.getNumFrames();

        while (fifoFrames < numFramesToDo)
        {
            auto scratchView = scratchBuffer.getView();

            if (failedToRead = ! source->readSamples (scratchView); failedToRead)
                scratchView.clear();

            int produced = 0;

            for (int c = 0; c < numChannels; ++c)
            {
                for (choc::buffer::FrameCount i = 0; i < chunkSize; ++i)
                    inDouble[i] = scratchView.getSample ((choc::buffer::ChannelCount) c, i);

                double* op = nullptr;
                produced = resamplers[(size_t) c]->process (inDouble.data(), (int) chunkSize, op);
                assert (fifoFrames + (size_t) produced <= fifoCapacity);

                for (int i = 0; i < produced; ++i)
                    fifo[(size_t) c][fifoFrames + (size_t) i] = (float) op[i];
            }

            fifoFrames += (size_t) produced;
        }

        if (failedToRead)
        {
            destBuffer.clear();
            return false;
        }

        for (int c = 0; c < numChannels; ++c)
        {
            auto& f = fifo[(size_t) c];

            for (choc::buffer::FrameCount i = 0; i < numFramesToDo; ++i)
                destBuffer.getSample ((choc::buffer::ChannelCount) c, i) = f[i];

            std::memmove (f.data(), f.data() + numFramesToDo, (fifoFrames - numFramesToDo) * sizeof (float));
        }

        fifoFrames -= numFramesToDo;
        readPosition += numFramesToDo;
        return true;
    }
};

class HighQualityResamplerReader final  : public ResamplerReader
{"
    "PROTOTYPE: r8brain resampler reader (#181)")
collabgod_patch_source("${_te}/playback/graph/tracktion_WaveNode.cpp"
"    else
        resamplerAudioReader    = std::make_unique<HighQualityResamplerReader> (std::move (loopReader), outputSampleRate, resamplingQuality);"
"    else if (resamplingQuality == ResamplingQuality::sincBest)
        resamplerAudioReader    = std::make_unique<R8brainResamplerReader> (std::move (loopReader), outputSampleRate); // CollabGod prototype (#181)
    else
        resamplerAudioReader    = std::make_unique<HighQualityResamplerReader> (std::move (loopReader), outputSampleRate, resamplingQuality);"
    "PROTOTYPE: use r8brain for sincBest (#181)")
