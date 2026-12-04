# Patches to the downloaded JUCE source, applied at configure time, as
# cmake/TracktionPatches.cmake does for Tracktion Engine (whose collabgod_patch_source it
# uses). Included by Dependencies.cmake after the fetch.
#
# Each one is reported upstream and goes once JUCE fixes it: then the patch stops matching,
# configure prints a warning, and it can be deleted with this file's entry. A local checkout
# given with FETCHCONTENT_SOURCE_DIR_JUCE is never patched: it is the developer's own tree.

include_guard(GLOBAL)

if(FETCHCONTENT_SOURCE_DIR_JUCE)
    message(STATUS "Using a local JUCE checkout; not applying cmake/JucePatches.cmake")
    return()
endif()

set(_juce_devices "${juce_SOURCE_DIR}/modules/juce_audio_devices")

# 1. Count CoreAudio's overloads (#29).
#
#    JUCE's CoreAudio device counts the driver's overloads (kAudioDeviceProcessorOverload, a
#    block the driver did not get in time, heard as a dropout) but only while its processor is
#    running, and nothing ever marks it running: getXRunCount() is always -1, so the app and
#    --edit-check said "not counted" on every Mac. The MacBook heard crackle, pops and silence
#    in --edit-check's storm while what the engine played was clean, which is what these
#    count. The patch marks the processor running when it starts, in two one-line changes,
#    since JUCE's source has Windows line endings.
#    Upstream: to be reported (#182).
collabgod_patch_source("${_juce_devices}/native/juce_CoreAudio_mac.cpp"
    "        return created"
    "        running = created // CollabGod patch (cmake/JucePatches.cmake): so overloads are counted"
    "mark CoreAudio's processor running (#29)")
collabgod_patch_source("${_juce_devices}/native/juce_CoreAudio_mac.cpp"
    "AudioDeviceStart (device.getId(), processorId)); }, 3);"
    "AudioDeviceStart (device.getId(), processorId)); }, 3); return running;"
    "count CoreAudio's overloads (#29)")
