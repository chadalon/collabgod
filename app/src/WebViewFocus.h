// CollabGod. Copyright (C) 2026 chadalon and contributors.
// SPDX-License-Identifier: GPL-3.0-or-later

#pragma once

// Only the module it needs, not JuceHeader.h: that adds `using namespace juce`, and
// WebViewFocus_mac.mm also sees Carbon's global Component, which would clash.
#include <juce_gui_extra/juce_gui_extra.h>

namespace collabgod
{
    /** Gives the page the keyboard, as a click on it would, so its shortcuts work (#166).

        JUCE's window takes the keyboard for itself when it opens and each time it is activated
        (ComponentPeer::handleFocusGain, and on macOS becomeKeyWindow), and the web view is a
        native view beside it that JUCE never hands it on to. Call this once the page has loaded
        and whenever the window becomes active or gets the keyboard back.

        Does nothing if the web view has the keyboard already, so a click that activated the
        window keeps what it focused.
        Windows: WebView2's MoveFocus, through JUCE, which puts the keyboard back on the
        element in the page that last had it. Does nothing until WebView2 has started.
        macOS: makes the WKWebView its window's first responder.
        Linux: nothing. */
    void focusWebView (juce::WebBrowserComponent&);

    /** Lets Tab reach every control in the page, buttons included, as it does on Windows.
        Call once the web view exists.

        macOS: sets the WKWebView's tabFocusesLinks preference.
        Windows and Linux: nothing; their web views already do. */
    void letTabReachEveryControl (juce::WebBrowserComponent&);
}
