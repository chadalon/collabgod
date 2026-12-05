# ADR-0024: The app finds the paths of files dropped on the window, a different way in each web view

- **Status:** Proposed
- **Date:** 2026-12-05
- **Deciders:** Chad

## Context

A person adds audio by dragging files from the system's file browser onto a track (#32, DAW-2). The app needs each file's path, to hash it (ADR-0008), to record it in this install's sample location table and to play it. The interface is a page in a web view (ADR-0002), and no web view gives a page the path of a file dropped on it: the page gets File objects, with a name and the bytes, and that is a deliberate rule of the web platform. JUCE's `WebBrowserComponent` takes no part in drops, so the web view handles them alone.

Each of the two web views the app runs in has its own way for the host to learn the paths. WebView2 lets the page post File objects with a message (`chrome.webview.postMessageWithAdditionalObjects`) and lets the host read each one's path (`ICoreWebView2File`); JUCE reads only the message's text, so the objects are lost. WKWebView has no such interface, but it is an `NSView` and receives the drag from AppKit before its page does, with the file URLs on the pasteboard.

Reading the bytes in the page instead would mean copying every sample into the page and back, and the app still would not know where the file is, so it could not play it from there, find it again on the next open, or tell it apart from a copy.

## Decision

1. **WebView2 (Windows):** on a drop, the page calls `droppedFiles` itself, posting the call as JUCE's own message would be with the dropped File objects attached. A patch to JUCE (`cmake/JucePatches.cmake`, patch 2) reads the path of each `ICoreWebView2File` posted with a message and adds them to the call's parameter as `files`, before JUCE handles it. The app answers with the full paths among them.
2. **WKWebView (macOS):** the app takes the drop before the page does (`app/src/WebViewDrop_mac.mm`). It gives JUCE's WKWebView a subclass at run time that answers a file drag with a copy, lets the page see it move, and on the drop reads the file URLs itself and sends them, and where they were dropped, to the page as the `filesDropped` event. The page never gets that drop.
3. **Anywhere else** (WebKitGTK on Linux, a browser), a drop that reaches the page has no paths, and the page tells the person to use Import audio, which shows the system's file dialog through the app and works everywhere.
4. **The page decides what a drop does**: where it lands, from the point it was dropped, and the clips it makes (`packages/interface/src/drop.ts`). The app only finds paths.

## Alternatives considered

- **Only Import audio, no drop.** Simplest, and the same on every system, but DAW-2 asks for a drop, and dragging from the file browser is how people add samples in every DAW.
- **A JUCE `FileDragAndDropTarget` over the web view.** JUCE's drag and drop goes to its own components; the web view is a native view inside one, and takes the drag from the operating system first. On Windows WebView2 is its own window. Making JUCE see the drop means taking it from the web view anyway.
- **Read the file's bytes in the page** and send them to the app. Copies every sample through the bridge, and the app still would not know where the file is: it could not play it from there, find it again, or record it in the sample location table.
- **Turn off the web view's own drop handling and catch it natively on both.** WebView2 has `AllowExternalDrop` to refuse drops, but no way to hand them to the host; the page would see no drag at all, and could not show where it would land.

## Consequences

- One more patch to JUCE to carry until JUCE passes posted objects on (#182). Configure warns if it stops matching, and the page's call then answers with no paths, so the person is told to import instead; nothing breaks.
- The macOS subclass depends on JUCE making its web view a `WKWebView` subclass that calls `super` for the drag methods it does not override, as it does today. It changes no JUCE source.
- Linux has no drop for now: WebKitGTK gives neither a way. It is not a platform the app ships for (ADR-0002); a GTK drop signal on the web view could add one if it is wanted.
- A drop is checked in CI only through the bridge: the self-check calls `droppedFiles`, and the app sends `filesDropped` back during it, but no CI runner can drag a file. A person checks the real drop on Windows and macOS.

## How we will know

A person drags a WAV and an AIFF from Explorer onto a track in the Windows build, and from Finder in the macOS build, and both become clips where they were dropped, and play (#32's manual checks). If either web view changes how it handles drops, the same check shows it.
