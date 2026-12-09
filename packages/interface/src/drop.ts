// SPDX-License-Identifier: GPL-3.0-or-later
//
// Audio files dropped on the timeline from the system's file browser (#32, ADR-0024).
//
// A web view gives a page the files dropped on it as File objects, never their paths, and the
// app needs the path to hash the file and play it. So each web view takes its own way:
//   - WebView2 (Windows): the page posts the File objects with a `droppedFiles` call
//     (`postMessageWithAdditionalObjects`), and the app reads their paths from them, with a
//     patch to JUCE (cmake/JucePatches.cmake).
//   - WKWebView (macOS): the app takes the drop before the page sees it, and sends the paths
//     and where they were dropped as a `filesDropped` event (app/src/WebViewDrop_mac.mm).
//   - Anywhere else, such as WebKitGTK on Linux, the paths cannot be had: the person is told
//     to use Import audio.
// The page still sees the drag as it moves, in every web view, and shows where it would land.

import type { BridgeClient } from '@collabgod/bridge';

/** WebView2's object on the page, as far as a drop needs it. */
export interface WebView2Like {
  postMessageWithAdditionalObjects(message: string, objects: ArrayLike<unknown>): void;
}

/** WebView2's object, if this page is in WebView2 and it can post File objects. */
export function findWebView2(scope: unknown): WebView2Like | undefined {
  const webview = (scope as { chrome?: { webview?: Partial<WebView2Like> } } | undefined)?.chrome?.webview;
  return typeof webview?.postMessageWithAdditionalObjects === 'function' ? (webview as WebView2Like) : undefined;
}

/** The paths of files the person dropped, from WebView2. Empty when it gives none. */
export function webView2Paths(
  client: Pick<BridgeClient, 'callPosting'>,
  webview: WebView2Like,
  files: ArrayLike<unknown>,
): Promise<readonly string[]> {
  return client
    .callPosting('droppedFiles', (message) => webview.postMessageWithAdditionalObjects(message, files), { files: [] })
    .then((answer) => answer.paths);
}

/** What a drop is told where to land; x and y are CSS pixels in the canvas. */
export interface DropHost {
  /** The drag moved over `x`, `y`, or left (undefined). */
  hover(at: { x: number; y: number } | undefined): void;
  /** Files with these paths were dropped at `x`, `y`. */
  dropped(paths: readonly string[], x: number, y: number): void;
  /** Something to tell the person. */
  notice(text: string): void;
}

export const NO_PATHS_HERE =
  'This web view does not say where dropped files are, so they cannot be added this way here. Use Import audio instead.';

/** Whether a drag carries files from outside the page. */
function carriesFiles(e: DragEvent): boolean {
  return e.dataTransfer !== null && Array.from(e.dataTransfer.types).includes('Files');
}

/**
 * Listens for files dragged over `element`. With `webview`, a drop asks the app for their
 * paths; without it, a drop that reaches the page has none, and the person is told so. In
 * WKWebView the app takes the drop itself, so it never reaches the page.
 */
export function attachDrop(
  element: HTMLElement,
  host: DropHost,
  paths: ((files: ArrayLike<unknown>) => Promise<readonly string[]>) | undefined,
): void {
  const local = (e: DragEvent): { x: number; y: number } => {
    const box = element.getBoundingClientRect();
    return { x: e.clientX - box.left, y: e.clientY - box.top };
  };
  element.addEventListener('dragover', (e) => {
    if (!carriesFiles(e)) return;
    e.preventDefault();
    if (e.dataTransfer !== null) e.dataTransfer.dropEffect = 'copy';
    host.hover(local(e));
  });
  element.addEventListener('dragleave', () => host.hover(undefined));
  element.addEventListener('drop', (e) => {
    if (!carriesFiles(e)) return;
    e.preventDefault();
    host.hover(undefined);
    const at = local(e);
    const files = e.dataTransfer?.files ?? [];
    if (paths === undefined || files.length === 0) {
      host.notice(NO_PATHS_HERE);
      return;
    }
    paths(files).then(
      (found) => {
        if (found.length === 0) host.notice(NO_PATHS_HERE);
        else host.dropped(found, at.x, at.y);
      },
      (err: unknown) =>
        host.notice(`The dropped files could not be read: ${err instanceof Error ? err.message : String(err)}`),
    );
  });
}
