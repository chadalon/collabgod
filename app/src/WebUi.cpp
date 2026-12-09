// CollabGod. Copyright (C) 2026 chadalon and contributors.
// SPDX-License-Identifier: GPL-3.0-or-later

#include "WebUi.h"
#include "Log.h"
#include "WebViewBackground.h"
#include "WebViewFocus.h"

namespace collabgod
{
    class WebUi::PageView final : public juce::WebBrowserComponent
    {
    public:
        using WebBrowserComponent::WebBrowserComponent;

        /** WebView2 starts after the window opens, so the page cannot have the keyboard until here. */
        std::function<void()> onPageLoaded;

        void pageFinishedLoading (const juce::String&) override
        {
            if (onPageLoaded != nullptr)
                onPageLoaded();
        }
    };

    juce::File webViewDataFolder()
    {
        return juce::File::getSpecialLocation (juce::File::userApplicationDataDirectory)
            .getChildFile ("CollabGod")
            .getChildFile ("WebView");
    }

    WebUi::WebUi (BridgeHost& h, UiSettings s) : host (h), settings (std::move (s))
    {
        setOpaque (true);

        beforeCreatingWebView (juce::Colour (bridge::backgroundArgb));
        browser = std::make_unique<PageView> (makeOptions());
        browser->onPageLoaded = [this] { focusPage(); };
        matchWebViewBackground (*browser, juce::Colour (bridge::backgroundArgb));
        addAndMakeVisible (*browser);
        browser->goToURL (juce::WebBrowserComponent::getResourceProviderRoot());

        host.onAudioChanged = [this] (const bridge::AudioStatus& status)
        { bridge::emitAudioChanged (*browser, status); };
        host.onCloseRequested = [this] { bridge::emitCloseRequested (*browser, {}); };

        // Frames are pushed in step with the display, not on a timer (webview-ui finding 6).
        vblank = std::make_unique<juce::VBlankAttachment> (this, [this] { displayRefreshed(); });

        if (settings.reloadOnChange)
        {
            watcher = std::make_unique<FolderWatcher> (settings.folder);
            startTimer (250);
            collabgod::log ("Development: the page reloads when " + settings.folder.getFullPathName() + " changes");
        }
    }

    WebUi::~WebUi()
    {
        *pageOpen = false;
        host.onAudioChanged = nullptr;
        host.onCloseRequested = nullptr;
        stopTimer();
        cancelPendingUpdate();
        browser->onPageLoaded = nullptr;
        vblank.reset();
    }

    void WebUi::resized()
    {
        browser->setBounds (getLocalBounds());
    }

    juce::WebBrowserComponent::Options WebUi::makeOptions()
    {
        using Options = juce::WebBrowserComponent::Options;

        const auto folder = settings.folder;
        const auto background = juce::Colour (bridge::backgroundArgb);

        auto options =
            Options {} // Ask for WebView2 explicitly: JUCE's default on Windows is still Internet Explorer (ADR-0002).
                .withBackend (Options::Backend::webview2)
                .withWinWebView2Options (Options::WinWebView2 {}
                                             .withUserDataFolder (webViewDataFolder())
                                             .withBackgroundColour (background)
                                             .withStatusBarDisabled()
                                             .withBuiltInErrorPageDisabled())
                .withKeepPageLoadedWhenBrowserIsHidden()
                .withNativeIntegrationEnabled()
                .withResourceProvider (
                    [folder] (const juce::String& path) -> std::optional<juce::WebBrowserComponent::Resource>
                    {
                        if (auto resource = serveUiFile (folder, path))
                            return resource;

                        if (path == "/" || path.startsWith ("/index.html"))
                            return missingUiPage (folder);

                        collabgod::log ("The page asked for " + path + ", which is not in " + folder.getFullPathName());
                        return std::nullopt;
                    });

        return bridge::withHandlers (options, host, pageOpen);
    }

    void WebUi::paint (juce::Graphics& g)
    {
        g.fillAll (juce::Colour (bridge::backgroundArgb));
    }

    void WebUi::displayRefreshed()
    {
        if (host.shouldPush())
            bridge::emitFrame (*browser, host.buildFrame());
    }

    void WebUi::focusPage()
    {
        // Later, not now: the window calls this while JUCE is still moving the keyboard to it,
        // and on macOS while the window is becoming key.
        triggerAsyncUpdate();
    }

    void WebUi::handleAsyncUpdate()
    {
        // Only into the active window: giving the keyboard to an inactive one would bring it
        // forward over the app the person is using.
        const auto* window = findParentComponentOfClass<juce::TopLevelWindow>();
        if (window != nullptr && window->isActiveWindow() && browser->isShowing())
            focusWebView (*browser);
    }

    void WebUi::timerCallback()
    {
        if (watcher != nullptr && watcher->poll())
        {
            collabgod::log ("The interface changed; reloading the page");
            host.pageUnloaded();
            browser->goToURL (juce::WebBrowserComponent::getResourceProviderRoot());
        }
    }
}
