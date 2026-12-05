// CollabGod. Copyright (C) 2026 chadalon and contributors.
// SPDX-License-Identifier: GPL-3.0-or-later

#pragma once

// Only the module it needs, not JuceHeader.h, as WebViewBackground.h explains.
#include <juce_gui_extra/juce_gui_extra.h>

#include <functional>

/*  Files dropped on the window from the system's file browser (#32, ADR-0024). A web view gives
    the page dropped files as File objects without their paths, and the app needs the path.
    WebView2 hands the paths over when the page posts the File objects back to it, which the page
    does itself (droppedFiles, cmake/JucePatches.cmake). WKWebView has no such way, so on macOS
    the app takes the drop from the web view before the page sees it. */
namespace collabgod
{
    /** Where the files were dropped, in the web view's own points from its top left: the page's CSS
        pixels. */
    using FilesDroppedHandler = std::function<void (const juce::StringArray& paths, juce::Point<float> where)>;

    /** Call once the web view exists.
        macOS: from now on a drop of files on the web view calls `handler` instead of reaching the
        page, which still sees the drag go over it, so it can show where they would land.
        A null handler stops it, as the web view's owner must before it goes.
        Windows and Linux: nothing; `handler` is never called. */
    void takeFileDrops (juce::WebBrowserComponent&, const FilesDroppedHandler& handler);
}
