# The CollabGod desktop app: a window holding the interface in a web view, the
# bridge between them (#26), and the engine, which plays a projection of the page's
# session (#29).
#
# It needs two things the TypeScript build makes, which `npm run build` at the
# repository root makes first:
#   packages/bridge/dist/cpp       the bridge contract, generated as C++ (BridgeContract.h)
#   packages/interface/dist        the interface's page, copied beside the app

set(COLLABGOD_BRIDGE_CPP_DIR "${PROJECT_SOURCE_DIR}/packages/bridge/dist/cpp")
set(COLLABGOD_UI_DIST_DIR "${PROJECT_SOURCE_DIR}/packages/interface/dist")

foreach(_needed "${COLLABGOD_BRIDGE_CPP_DIR}/BridgeContract.h" "${COLLABGOD_UI_DIST_DIR}/index.html")
    if(NOT EXISTS "${_needed}")
        message(FATAL_ERROR "${_needed} is missing. The TypeScript build makes it: run `npm run build` "
                            "(or `npm run build:ts`) at the repository root first.")
    endif()
endforeach()

juce_add_gui_app(collabgod
    PRODUCT_NAME "CollabGod"
    COMPANY_NAME "CollabGod"
    BUNDLE_ID "dev.collabgod.app"
    VERSION ${PROJECT_VERSION}
    NEEDS_CURL FALSE
    NEEDS_WEB_BROWSER TRUE
    # Windows: use WebView2 (Edge), never JUCE's Internet Explorer default (ADR-0002).
    NEEDS_WEBVIEW2 TRUE
    # The app opens outputs only (#27), so macOS should never ask. The text stays because an
    # app that touches an input without it is ended by macOS rather than asked about.
    MICROPHONE_PERMISSION_ENABLED TRUE
    MICROPHONE_PERMISSION_TEXT "CollabGod does not record yet and should not need the microphone. If you see this, please report it.")

juce_generate_juce_header(collabgod)

# What clang-tidy needs besides a configured build: the header JUCE generates, which only
# juceaide (built while configuring) makes. `npm run lint:tidy` builds this first, so CI's
# clang-tidy job compiles none of the app, JUCE or Tracktion Engine (#21).
get_target_property(collabgod_juce_library_code collabgod JUCE_GENERATED_SOURCES_DIRECTORY)
add_custom_target(collabgod_tidy_inputs DEPENDS "${collabgod_juce_library_code}/JuceHeader.h")

target_sources(collabgod PRIVATE
    src/AudioSettings.cpp
    src/AudioSettings.h
    src/AudioTests.cpp
    src/AudioTests.h
    src/BridgeCodec.h
    src/BridgeHost.cpp
    src/BridgeHost.h
    src/BridgeTests.cpp
    src/BridgeTests.h
    src/EditCheck.cpp
    src/EditCheck.h
    src/EngineHost.cpp
    src/EngineHost.h
    src/EngineProjection.cpp
    src/EngineProjection.h
    src/EngineProjectionTests.cpp
    src/EngineProjectionTests.h
    src/EngineTransport.cpp
    src/EngineTransport.h
    src/EngineTransportTests.cpp
    src/EngineTransportTests.h
    src/Log.cpp
    src/Log.h
    src/Main.cpp
    src/Memberships.cpp
    src/Memberships.h
    src/ProjectFile.cpp
    src/ProjectFile.h
    src/ProjectFileTests.cpp
    src/ProjectFileTests.h
    src/ProjectHost.cpp
    src/ProjectHost.h
    src/RealtimeCheck.cpp
    src/RealtimeCheck.h
    src/RealtimeHooks.cpp
    src/RealtimeQueue.h
    src/RealtimeTests.cpp
    src/RealtimeTests.h
    src/SampleTests.cpp
    src/Samples.cpp
    src/Samples.h
    src/SimulatedAudio.cpp
    src/SimulatedAudio.h
    src/SmokeTest.cpp
    src/SmokeTest.h
    src/UiFiles.cpp
    src/UiFiles.h
    src/WebUi.cpp
    src/WebUi.h
    src/WebViewBackground.h
    src/WebViewDrop.h
    src/WebViewFocus.h)

if(APPLE)
    target_sources(collabgod PRIVATE src/WebViewBackground_mac.mm src/WebViewDrop_mac.mm src/WebViewFocus_mac.mm)
else()
    target_sources(collabgod PRIVATE src/WebViewBackground.cpp src/WebViewDrop.cpp src/WebViewFocus.cpp)
endif()

# BridgeContract.h includes BridgeCodec.h from src/.
target_include_directories(collabgod PRIVATE src "${COLLABGOD_BRIDGE_CPP_DIR}")

target_compile_definitions(collabgod PRIVATE
    JUCE_USE_CURL=0
    JUCE_WEB_BROWSER=1
    # Link the WebView2 loader statically, so there is no DLL to ship (ADR-0002, #8).
    JUCE_USE_WIN_WEBVIEW2_WITH_STATIC_LINKING=1
    JUCE_STRICT_REFCOUNTEDPOINTER=1
    JUCE_MODAL_LOOPS_PERMITTED=1
    JUCE_PLUGINHOST_VST3=1
    JUCE_APPLICATION_NAME_STRING="$<TARGET_PROPERTY:collabgod,JUCE_PRODUCT_NAME>"
    JUCE_APPLICATION_VERSION_STRING="$<TARGET_PROPERTY:collabgod,JUCE_VERSION>"
    COLLABGOD_TRACKTION_COMMIT="${COLLABGOD_TRACKTION_COMMIT}"
    COLLABGOD_JUCE_COMMIT="${COLLABGOD_JUCE_COMMIT}"
    # --dev serves the page from here; Debug builds do by default and reload it when it changes.
    COLLABGOD_SOURCE_UI_DIR="${COLLABGOD_UI_DIST_DIR}"
    # The engine projection's examples, which the page's tests run through the reference (#29).
    COLLABGOD_PROJECTION_EXAMPLES_DIR="${CMAKE_CURRENT_SOURCE_DIR}/test/projection"
    # Small audio files and the hashes the sample-index spike gives them (#32, ADR-0008).
    COLLABGOD_SAMPLE_EXAMPLES_DIR="${CMAKE_CURRENT_SOURCE_DIR}/test/samples"
    COLLABGOD_DEVELOPMENT=$<IF:$<CONFIG:Debug>,1,0>
    TRACKTION_ENABLE_TIMESTRETCH_SOUNDTOUCH=1
    TRACKTION_LOG_DEVICES=0)

target_link_libraries(collabgod
    PRIVATE
        tracktion::tracktion_core
        tracktion::tracktion_engine
        tracktion::tracktion_graph
        juce::juce_audio_devices
        juce::juce_audio_processors
        juce::juce_audio_utils
        juce::juce_cryptography
        juce::juce_gui_extra
    PUBLIC
        juce::juce_recommended_config_flags
        juce::juce_recommended_warning_flags)

if(COLLABGOD_LTO)
    target_link_libraries(collabgod PUBLIC juce::juce_recommended_lto_flags)
endif()

if(CMAKE_SYSTEM_NAME STREQUAL "Linux")
    target_link_libraries(collabgod PRIVATE atomic)
endif()

# The audio thread's rule check (#28, docs/realtime.md): the app replaces the functions that
# allocate, lock, wait and open files with ones that count it when the audio thread calls them
# (src/RealtimeHooks.cpp). On by default, in every build type, so the tests CI runs on the
# Release build use it and the app's log reports a broken rule on a real machine. Turn it off
# for a build with AddressSanitizer or anything else that replaces malloc itself.
option(COLLABGOD_REALTIME_CHECKS "Count allocation, locking and waiting on the audio thread (docs/realtime.md)" ON)
target_compile_definitions(collabgod PRIVATE COLLABGOD_REALTIME_CHECKS=$<BOOL:${COLLABGOD_REALTIME_CHECKS}>)

if(CMAKE_SYSTEM_NAME STREQUAL "Linux")
    # dlsym, for the replaced functions to call the C library's; and the app's own function
    # names in the dynamic symbol table (-rdynamic), so a reported stack says who broke a rule.
    target_link_libraries(collabgod PRIVATE ${CMAKE_DL_LIBS})
    set_target_properties(collabgod PROPERTIES ENABLE_EXPORTS ON)
endif()

if(WIN32)
    # ASIO, from the ASIO SDK headers JUCE bundles under the GPLv3 (THIRD_PARTY.md), so there is
    # nothing to download. WASAPI is on by default.
    target_compile_definitions(collabgod PRIVATE JUCE_ASIO=1)

    # SetWindowSubclass, for the window's background while it resizes (WebViewBackground.cpp).
    target_link_libraries(collabgod PRIVATE comctl32)

    # BCryptGenRandom, for project ids and member secrets (Memberships.cpp).
    target_link_libraries(collabgod PRIVATE bcrypt)
endif()

if(APPLE)
    # Tracktion Engine needs this with Apple clang, as its own examples do.
    target_compile_options(collabgod PRIVATE -fno-aligned-allocation)
endif()

# ---------------------------------------------------------------------------
# The interface, copied beside the app on every build, so the app runs without the
# source tree: Contents/Resources/ui in the macOS bundle, a `ui` folder next to the
# executable elsewhere. A target of its own, because a change to the page alone does
# not relink the app.
# ---------------------------------------------------------------------------

if(APPLE)
    set(_ui_destination "$<TARGET_BUNDLE_CONTENT_DIR:collabgod>/Resources/ui")
else()
    set(_ui_destination "$<TARGET_FILE_DIR:collabgod>/ui")
endif()

add_custom_target(collabgod_ui ALL
    COMMAND ${CMAKE_COMMAND} -E rm -rf "${_ui_destination}"
    COMMAND ${CMAKE_COMMAND} -E copy_directory "${COLLABGOD_UI_DIST_DIR}" "${_ui_destination}"
    COMMENT "Copying the interface beside the app"
    VERBATIM)
add_dependencies(collabgod_ui collabgod)

# ---------------------------------------------------------------------------
# Tests. They need no audio device and no GPU, so they run on CI runners, which
# have neither (#20). On Linux, JUCE's GUI app still wants a display: run ctest
# under xvfb-run.
#
# - A test that needs a sound card uses a simulated one, as the spikes do:
#   Tracktion's HostedAudioDeviceInterface, with the test calling the audio
#   callback block by block (`engine_spike live-check` in
#   spikes/engine-toolchain, and spikes/engine-projection). Never the machine's
#   default device. The app's own is SimulatedAudioDeviceType (src/SimulatedAudio.h),
#   a driver type whose devices can also be unplugged (`--audio-test`).
# - A test that measures frame rate or drawing speed is informational in CI,
#   never a pass or fail: the runners draw in software and failed a benchmark
#   that both real machines passed (webview-ui findings). Give it a ctest label
#   of its own and keep it out of the default run, or run it in CI with
#   continue-on-error.
# - The bridge check builds every shader the interface ships in the real web
#   view: WKWebView on macOS, WebView2 on Windows (packages/interface/src/shaders.ts).
# ---------------------------------------------------------------------------

add_test(NAME app_version COMMAND collabgod --version)
set_tests_properties(app_version PROPERTIES
    TIMEOUT 60
    PASS_REGULAR_EXPRESSION "CollabGod ${PROJECT_VERSION}")

add_test(NAME app_smoke_test COMMAND collabgod --smoke-test)
set_tests_properties(app_smoke_test PROPERTIES TIMEOUT 120)

# The bridge contract on the app's side: every message's example through the
# generated codec and dispatch, and the real BridgeHost. No window.
add_test(NAME app_bridge_contract COMMAND collabgod --bridge-test)
set_tests_properties(app_bridge_contract PROPERTIES TIMEOUT 60)

# Audio output (#27) on simulated sound cards, never the machine's own: outputs only, choosing
# and remembering a device, sound once the engine settles, late callbacks, exclusive mode's
# block size, audio threads, and devices unplugged and plugged in again, also while playing.
add_test(NAME app_audio COMMAND collabgod --audio-test)
set_tests_properties(app_audio PROPERTIES TIMEOUT 180)

# The audio thread's rules (#28, docs/realtime.md): the lock-free queue, the rule check seeing
# each kind of break, every audio callback marked, late callbacks reported, live volume and pan
# smoothed, and the engine playing at rest and through a storm of edits without breaking a rule.
add_test(NAME app_realtime COMMAND collabgod --realtime-test)
set_tests_properties(app_realtime PROPERTIES TIMEOUT 180)

# The engine projection (#29): the examples shared with the page's tests, carried out on
# Tracktion's edit; random edits sent batch by batch and the same session rebuilt from
# nothing, which must read back the same; edits while playing heard where they now are;
# fades on edits to sounding clips; headroom; files that cannot be read; and clips from files
# not read before, which come in from silence with no hard edge (#185). Simulated sound cards,
# no window. `--engine-bench` measures, and is not run here, but for a short run of
# `--cold-files`.
add_test(NAME app_projection COMMAND collabgod --projection-test)
# About 30 s here and 3 minutes on CI's Mac runner, mostly the sweeps of edits through the
# look-ahead.
set_tests_properties(app_projection PROPERTIES TIMEOUT 480)

# The transport (#30): play held until the engine settles and stop forgetting it, seek and play
# heard within a block or two, the loop, the metronome on the beat and following the tempo,
# a tempo change moving no clip, and play coming back after the transport stops by itself.
# Simulated sound cards, no window.
add_test(NAME app_transport COMMAND collabgod --transport-test)
set_tests_properties(app_transport PROPERTIES TIMEOUT 300)

# The edit check (#29) that people run on their own machines, kept working: short phases on a
# simulated sound card whose audio thread is held up now and then, as on a busy machine (CI's
# Mac found clicks that way), no load, no bench. It fails on clicks or refused batches; timing on a
# simulated card is informational. Its report goes into the build folder.
add_test(NAME app_edit_check
         COMMAND collabgod --edit-check --simulated-audio --simulated-stalls --seconds 3 --clips 300 --no-load --no-bench
                 --out ${CMAKE_CURRENT_BINARY_DIR}/edit-check)
set_tests_properties(app_edit_check PROPERTIES TIMEOUT 180)

# Atomic saves (#25): writing, replacing, failing without touching the old file, and a
# second copy of the app killed again and again while it saves. No window.
add_test(NAME app_project_file COMMAND collabgod --project-file-test)
set_tests_properties(app_project_file PROPERTIES TIMEOUT 300)

# Samples (#32): the file and audio hashes of the files in test/samples, which must be the
# sample-index spike's (ADR-0008), their formats and peaks, and the sample functions through
# the bridge. No window.
add_test(NAME app_samples COMMAND collabgod --sample-test)
set_tests_properties(app_samples PROPERTIES TIMEOUT 60)

# The whole bridge through the real web view: opens the window, the page calls every
# function, receives every event and sends every command, then the window is closed
# as its close button closes it, and the process must end. Start-up took up to 13 s
# on CI runners in the spike, the first time WebView2 makes its profile.
add_test(NAME app_bridge_check COMMAND collabgod --bridge-check)
# It passes on its exit code alone: 0 only if the check passed and the app then quit.
set_tests_properties(app_bridge_check PROPERTIES TIMEOUT 180)

if(APPLE)
    # The deployment target set once in the root CMakeLists.txt reaches the binary.
    add_test(NAME app_macos_minimum
        COMMAND ${CMAKE_COMMAND}
            -DBINARY=$<TARGET_FILE:collabgod>
            -DEXPECTED=${CMAKE_OSX_DEPLOYMENT_TARGET}
            -P ${PROJECT_SOURCE_DIR}/cmake/CheckMacosMinimum.cmake)
endif()
