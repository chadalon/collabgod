// CollabGod. Copyright (C) 2026 chadalon and contributors.
// SPDX-License-Identifier: GPL-3.0-or-later
//
// Windows and Linux. macOS is WebViewDrop_mac.mm.

#include "WebViewDrop.h"

namespace collabgod
{
    void takeFileDrops (juce::WebBrowserComponent&, const FilesDroppedHandler&)
    {
        // Windows: the page posts the dropped File objects back to WebView2 and calls droppedFiles,
        // which the JUCE patch fills in with their paths. Linux: not a product platform; files come
        // in through Import audio only.
    }
}
