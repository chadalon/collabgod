// CollabGod. Copyright (C) 2026 chadalon and contributors.
// SPDX-License-Identifier: GPL-3.0-or-later

// System headers first, as JUCE's own .mm files do: WebKit brings in Carbon, which
// declares a global Component.
#import <WebKit/WebKit.h>

#include "WebViewFocus.h"

namespace collabgod
{
    void focusWebView (juce::WebBrowserComponent& browser)
    {
        // Not WebBrowserComponent::focusGainedWithDirection, as on Windows: JUCE's WKWebView
        // remembers that it lost first responder, which it does each time the window becomes
        // key, and that call then gives the keyboard away instead of to the page.

        // JUCE hosts the WKWebView in an NSViewComponent, the browser's only child.
        for (auto* child : browser.getChildren())
        {
            auto* host = dynamic_cast<juce::NSViewComponent*> (child);
            if (host == nullptr)
                continue;

            auto* view = static_cast<NSView*> (host->getView());
            if (view == nil || ! [view isKindOfClass:[WKWebView class]])
                continue;

            auto* window = [view window];
            if (window == nil)
                continue;

            // Already there: leave it, so nothing in the page loses focus and gets it back.
            id responder = [window firstResponder];
            if ([responder isKindOfClass:[NSView class]] && [responder isDescendantOf:view])
                continue;

            [window makeFirstResponder:view];
        }
    }
}
