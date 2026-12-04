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
    string(FIND "${text}" "${new}" already)
    if(NOT already EQUAL -1)
        return()
    endif()
    string(FIND "${text}" "${old}" found)
    if(found EQUAL -1)
        message(WARNING "A patch no longer matches ${file}. Check whether upstream fixed it, and remove "
                        "the patch from cmake/TracktionPatches.cmake or cmake/JucePatches.cmake if so.")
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
#    Upstream: to be reported (#29).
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
#    Upstream: to be reported (#29).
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
