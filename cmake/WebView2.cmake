# Microsoft's WebView2 SDK, which JUCE needs on Windows to use the Edge (Chromium)
# web view instead of Internet Explorer, still JUCE's default there (ADR-0002, #8).
# Carried over from spikes/webview-ui, where it was proven on Windows.
#
# JUCE's FindWebView2.cmake looks for the NuGet package in the user's NuGet folder and
# asks for it to be installed by hand with PowerShell. Instead this downloads the
# package at configure time, checks it against the SHA-512 that nuget.org publishes
# for it, and points JUCE at it. NuGet packages are immutable once published, so the
# hash cannot change under us. The loader is linked statically, so there is no DLL to
# ship; the WebView2 runtime itself comes with Windows 10 and 11.
#
# To use a package you already have, configure with
#   -DJUCE_WEBVIEW2_PACKAGE_LOCATION=<folder containing Microsoft.Web.WebView2.*>
# It stays in the cache; configure with -U JUCE_WEBVIEW2_PACKAGE_LOCATION to go back
# to the download. With your own location, JUCE's find result, WebView2_root_dir, can be
# set too (-DWebView2_root_dir=<the package's own folder>), for a location that holds
# several versions; it is forgotten when the location changes. With the download it is
# kept pointing at the downloaded version.

include_guard(GLOBAL)

set(COLLABGOD_WEBVIEW2_VERSION 1.0.3485.44) # the version JUCE 9's FindWebView2.cmake suggests
set(COLLABGOD_WEBVIEW2_SHA512
    d01a59afdbda1da11d640db98934ffed12c0f813551b75f97e052673d12e3238f88f29f4c24ac56a9313f5cd3f022a1e8d40e103a3798aa4d42d1322ddb342de)

# Where the download goes. CI caches this folder (the app job in ci.yml).
set(_wv2_root "${CMAKE_BINARY_DIR}/_deps/webview2")

# The location is cached, so after the first configure it is set either way. It is
# ours when it is still the value this file last set, or when it is the folder above.
# The second is for a build folder configured before #220, which has the location but
# no record of who set it. Its help string cannot tell: JUCE's option() replaces it on
# every configure, before this file runs. Compared without case, as Windows does. So
# this folder is always managed here, even if a developer points the location at it.
set(_wv2_help "Folder containing the Microsoft.Web.WebView2 NuGet package")
string(TOLOWER "${JUCE_WEBVIEW2_PACKAGE_LOCATION}" _wv2_location_lower)
string(TOLOWER "${_wv2_root}" _wv2_root_lower)
if(NOT JUCE_WEBVIEW2_PACKAGE_LOCATION
   OR JUCE_WEBVIEW2_PACKAGE_LOCATION STREQUAL "$CACHE{_COLLABGOD_WEBVIEW2_OURS}"
   OR _wv2_location_lower STREQUAL _wv2_root_lower)
    set(_wv2_name "Microsoft.Web.WebView2.${COLLABGOD_WEBVIEW2_VERSION}")
    set(_wv2_dir "${_wv2_root}/${_wv2_name}")

    # JUCE globs the location for *Microsoft.Web.WebView2*, case-insensitively on
    # Windows, and takes the first match in sorted order, which after a version bump
    # would be the old one. So the root holds this version's folder and nothing else:
    # earlier versions, and the package file that earlier configures left here, go.
    # Compared without case, as Windows does; done before the check below, so if it
    # ever removed this version's folder, the folder would be downloaded again.
    string(TOLOWER "${_wv2_dir}" _wv2_dir_lower)
    file(GLOB _wv2_entries LIST_DIRECTORIES true "${_wv2_root}/*")
    foreach(_wv2_entry IN LISTS _wv2_entries)
        string(TOLOWER "${_wv2_entry}" _wv2_entry_lower)
        if(NOT _wv2_entry_lower STREQUAL _wv2_dir_lower)
            message(STATUS "Removing ${_wv2_entry}, which is not the WebView2 SDK ${COLLABGOD_WEBVIEW2_VERSION}")
            file(REMOVE_RECURSE "${_wv2_entry}")
        endif()
    endforeach()

    # Whether to download is decided by the version's own folder, so a new version is
    # fetched into an existing build folder.
    if(NOT EXISTS "${_wv2_dir}/build/native/include/WebView2.h")
        message(STATUS "Downloading the WebView2 SDK ${COLLABGOD_WEBVIEW2_VERSION} from nuget.org")
        # Downloaded and unpacked beside the root, then moved in, so the root never
        # holds the package file or a half-unpacked folder.
        set(_wv2_download "${CMAKE_BINARY_DIR}/_deps/webview2-download")
        set(_wv2_nupkg "${_wv2_download}/microsoft.web.webview2.${COLLABGOD_WEBVIEW2_VERSION}.nupkg")
        file(REMOVE_RECURSE "${_wv2_download}")
        file(DOWNLOAD
            "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/${COLLABGOD_WEBVIEW2_VERSION}/microsoft.web.webview2.${COLLABGOD_WEBVIEW2_VERSION}.nupkg"
            "${_wv2_nupkg}"
            EXPECTED_HASH SHA512=${COLLABGOD_WEBVIEW2_SHA512}
            STATUS _wv2_status)
        list(GET _wv2_status 0 _wv2_code)
        if(NOT _wv2_code EQUAL 0)
            message(FATAL_ERROR "Could not download the WebView2 SDK: ${_wv2_status}")
        endif()
        file(ARCHIVE_EXTRACT INPUT "${_wv2_nupkg}" DESTINATION "${_wv2_download}/${_wv2_name}")
        file(REMOVE_RECURSE "${_wv2_dir}")
        file(MAKE_DIRECTORY "${_wv2_root}")
        file(RENAME "${_wv2_download}/${_wv2_name}" "${_wv2_dir}")
        file(REMOVE_RECURSE "${_wv2_download}")
    endif()

    set(JUCE_WEBVIEW2_PACKAGE_LOCATION "${_wv2_root}" CACHE PATH "${_wv2_help}" FORCE)
    set(_COLLABGOD_WEBVIEW2_OURS "${_wv2_root}" CACHE INTERNAL "The WebView2 location cmake/WebView2.cmake last set")

    # JUCE's FindWebView2.cmake finds the package with find_path, whose result is
    # cached and never looked for again, so after a version bump it would keep the old
    # folder. Forget any result but this version's folder, so JUCE looks again.
    string(TOLOWER "${WebView2_root_dir}" _wv2_found_lower)
    if(NOT _wv2_found_lower STREQUAL _wv2_dir_lower)
        unset(WebView2_root_dir CACHE)
    endif()
else()
    # The developer's own location. Their WebView2_root_dir, if they set one, is kept,
    # unless the location changed since the last configure.
    set(_COLLABGOD_WEBVIEW2_OURS "" CACHE INTERNAL "The WebView2 location cmake/WebView2.cmake last set")
    if(DEFINED CACHE{_COLLABGOD_WEBVIEW2_LOCATION_USED}
       AND NOT JUCE_WEBVIEW2_PACKAGE_LOCATION STREQUAL "$CACHE{_COLLABGOD_WEBVIEW2_LOCATION_USED}")
        unset(WebView2_root_dir CACHE)
    endif()
endif()
set(_COLLABGOD_WEBVIEW2_LOCATION_USED "${JUCE_WEBVIEW2_PACKAGE_LOCATION}" CACHE INTERNAL
    "The WebView2 location of the last configure")
