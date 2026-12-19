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
#    count. The patch marks the processor running when it starts, in one replacement, so it
#    applies whole or not at all.
#    Upstream: fixed on JUCE's develop on 2026-12-11 (ca7c93c7b, which sets it in start()),
#    not from a report of ours. Tracktion Engine's develop now points at a JUCE that has it
#    (f01dd340), so this patch goes when the pins next move (#182).
collabgod_patch_source("${_juce_devices}/native/juce_CoreAudio_mac.cpp"
    "        return created
            && device.isAlive()
            && tryMultiple ([&] { return checkStatus (AudioDeviceStart (device.getId(), processorId)); }, 3);
"
    "        // CollabGod patch (cmake/JucePatches.cmake): mark it running, so overloads are counted.
        running = created
            && device.isAlive()
            && tryMultiple ([&] { return checkStatus (AudioDeviceStart (device.getId(), processorId)); }, 3);
        return running;
"
    "mark CoreAudio's processor running, so overloads are counted (#29)")

set(_juce_gui_extra "${juce_SOURCE_DIR}/modules/juce_gui_extra")

# 2. Give the paths of files the page posts to WebView2 (#32).
#
#    A web view gives a page the files dropped on it as File objects, never their paths, and the
#    app needs the path to play and hash the file. WebView2's own answer is for the page to post
#    the File objects with its message (postMessageWithAdditionalObjects), and for the host to
#    read each one's path (ICoreWebView2File). JUCE reads only the message's text, so the objects
#    were lost. With this, the paths of File objects posted with a message are added to it as
#    `files`: to the first parameter of a native function call, or to an event's payload. The
#    page's droppedFiles call uses it (packages/interface/src/drop.ts, ADR-0024). One replacement,
#    so it applies whole or not at all.
#    Upstream: to be reported (#182).
collabgod_patch_source("${_juce_gui_extra}/native/juce_WebBrowserComponent_windows.cpp"
"                                                     if (const auto str = callMethodWithLpwstrResult (args, &ICoreWebView2WebMessageReceivedEventArgs::TryGetWebMessageAsString))
                                                         owner.impl->handleNativeEvent (JSON::fromString (*str));
"
"                                                     if (const auto str = callMethodWithLpwstrResult (args, &ICoreWebView2WebMessageReceivedEventArgs::TryGetWebMessageAsString))
                                                     {
                                                         // CollabGod patch (cmake/JucePatches.cmake): the paths of posted File objects.
                                                         auto event = JSON::fromString (*str);
                                                         ComSmartPtr<ICoreWebView2WebMessageReceivedEventArgs2> args2;
                                                         ComSmartPtr<ICoreWebView2ObjectCollectionView> objects;
                                                         UINT32 count = 0;
                                                         args->QueryInterface (args2.resetAndGetPointerAddress());
                                                         if (args2 != nullptr
                                                             && SUCCEEDED (args2->get_AdditionalObjects (objects.resetAndGetPointerAddress()))
                                                             && objects != nullptr && SUCCEEDED (objects->get_Count (&count)) && count > 0)
                                                         {
                                                             Array<var> paths;
                                                             for (UINT32 i = 0; i < count; ++i)
                                                             {
                                                                 ComSmartPtr<IUnknown> object;
                                                                 ComSmartPtr<ICoreWebView2File> file;
                                                                 if (SUCCEEDED (objects->GetValueAtIndex (i, object.resetAndGetPointerAddress())) && object != nullptr)
                                                                     object->QueryInterface (file.resetAndGetPointerAddress());
                                                                 if (file != nullptr)
                                                                     if (const auto path = callMethodWithLpwstrResult (file.get(), &ICoreWebView2File::get_Path))
                                                                         paths.add (*path);
                                                             }
                                                             // var's [int] needs an array with that element in it.
                                                             const auto params = event[\"payload\"][\"params\"];
                                                             const auto target = event[\"eventId\"].toString() != \"__juce__invoke\" ? event[\"payload\"]
                                                                                 : params.isArray() && params.size() > 0 ? params[0]
                                                                                                                          : var();
                                                             if (auto* object = target.getDynamicObject())
                                                                 object->setProperty (\"files\", paths);
                                                         }
                                                         owner.impl->handleNativeEvent (event);
                                                     }
"
    "add the paths of File objects the page posts to WebView2 (#32)")

set(_juce_formats "${juce_SOURCE_DIR}/modules/juce_audio_formats")

# 3. Let JUCE's AIFF format claim files named .aifc (#196).
#
#    JUCE chooses a format for a file by its extension, and its AIFF format knows only .aiff and
#    .aif, though its reader reads AIFF-C (NONE, twos, sowt and fl32) by the header. A file named
#    .aifc was refused by the app and not played by the engine, which both use this format. A
#    format of the app's own for .aifc was tried on #213 and is worse: a format manager asserts in
#    a Debug build on two formats of one name, and a format that is not a juce::AiffAudioFormat
#    is one Tracktion counts as compressed, decoding the whole file into memory instead of mapping
#    it. With this patch every manager, the app's and Tracktion's, reads .aifc with JUCE's AIFF
#    reader, ahead of Core Audio on macOS, and the file dialog offers it. --sample-test and
#    --projection-test fail without it.
#    Upstream: to be reported (#182).
collabgod_patch_source("${_juce_formats}/codecs/juce_AiffAudioFormat.cpp"
    "AiffAudioFormat::AiffAudioFormat()  : AudioFormat (aiffFormatName, \".aiff .aif\") {}"
    "AiffAudioFormat::AiffAudioFormat()  : AudioFormat (aiffFormatName, \".aiff .aif .aifc\") {} // CollabGod patch (cmake/JucePatches.cmake): .aifc"
    "let JUCE's AIFF format claim files named .aifc (#196)")
