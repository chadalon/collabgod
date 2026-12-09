// CollabGod. Copyright (C) 2026 chadalon and contributors.
// SPDX-License-Identifier: GPL-3.0-or-later

#pragma once

#include "BridgeHost.h"
#include "UiFiles.h"

#include <atomic>
#include <memory>

namespace collabgod
{
    struct UiSettings
    {
        /** Where the interface's built page is (packages/interface/dist, or its copy beside the app). */
        juce::File folder;
        /** Reload the page when the folder changes. */
        bool reloadOnChange = false;
    };

    /**
        The window's content: JUCE's web view showing the interface, with the bridge's
        functions registered and frames pushed on every display refresh when the page
        asks for push. WebView2 on Windows, WKWebView on macOS (ADR-0002).

        Everything here runs on the message thread.
    */
    class WebUi final : public juce::Component,
                        private juce::Timer,
                        private juce::AsyncUpdater
    {
    public:
        WebUi (BridgeHost&, UiSettings);
        ~WebUi() override;

        void paint (juce::Graphics&) override;
        void resized() override;

        /** Gives the page the keyboard soon, if its window is the active one then, so the page's
            shortcuts work without a click (#166). The window calls this when it becomes active
            or gets the keyboard; the page's own load calls it too. Calls close together give the
            keyboard once. */
        void focusPage();

    private:
        /** The web view, told when a page has loaded. */
        class PageView;

        juce::WebBrowserComponent::Options makeOptions();
        void displayRefreshed();
        void timerCallback() override;
        void handleAsyncUpdate() override;

        BridgeHost& host;
        const UiSettings settings;
        std::unique_ptr<FolderWatcher> watcher;
        /** Cleared before the web view goes, so a late answer to the page is dropped (bridge::withHandlers). */
        std::shared_ptr<std::atomic<bool>> pageOpen = std::make_shared<std::atomic<bool>> (true);
        std::unique_ptr<PageView> browser;
        std::unique_ptr<juce::VBlankAttachment> vblank;

        JUCE_DECLARE_NON_COPYABLE_WITH_LEAK_DETECTOR (WebUi)
    };

    /** The folder the web view keeps its own data in: WebView2's profile on Windows. */
    juce::File webViewDataFolder();
}
