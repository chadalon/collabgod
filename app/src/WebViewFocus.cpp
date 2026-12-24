// CollabGod. Copyright (C) 2026 chadalon and contributors.
// SPDX-License-Identifier: GPL-3.0-or-later
//
// Windows and Linux. macOS is WebViewFocus_mac.mm.

#ifdef _WIN32
// Before JUCE, whose public headers do not include it, so its macros cannot clash.
# ifndef NOMINMAX
#  define NOMINMAX
# endif
# ifndef WIN32_LEAN_AND_MEAN
#  define WIN32_LEAN_AND_MEAN
# endif
# include <windows.h>
#endif

#include "WebViewFocus.h"

namespace collabgod
{
    void focusWebView (juce::WebBrowserComponent& browser)
    {
#ifdef _WIN32
        // WebView2's windows are children of the JUCE window's own (JUCE creates its controller
        // there). The JUCE window itself has nothing to type into, so a focused child is the
        // page. Already there: leave it, so nothing in the page loses focus and gets it back.
        if (auto* peer = browser.getPeer())
        {
            const auto window = static_cast<HWND> (peer->getNativeHandle());
            const auto focused = GetFocus();
            if (focused != nullptr && focused != window && IsChild (window, focused) != FALSE)
                return;
        }
#endif

        // JUCE's WebView2 calls ICoreWebView2Controller::MoveFocus with the programmatic reason
        // here, which puts the keyboard back on the element that last had it; before the
        // controller exists it does nothing. Its Linux web view does nothing.
        browser.focusGainedWithDirection (juce::Component::focusChangedDirectly,
                                          juce::Component::FocusChangeDirection::unknown);
    }

    void letTabReachEveryControl (juce::WebBrowserComponent&)
    {
        // WebView2 (Chromium) and WebKitGTK move Tab to every control already.
    }
}
