// SPDX-License-Identifier: GPL-3.0-or-later
//
// The peak worker's script. `build.mjs` bundles this on its own and puts the result in
// the page as text; `startPeakComputer` (`peakWorker.ts`) runs it from a blob URL.

import { handlePeakRequest, type PeakRequest } from './peakWorker';

/** The part of a dedicated worker's global scope used here; the page's TypeScript has the DOM's types, not a worker's. */
interface WorkerScope {
  onmessage: ((event: MessageEvent<PeakRequest>) => void) | null;
  postMessage(message: unknown, transfer: Transferable[]): void;
}

const scope = self as unknown as WorkerScope;

scope.onmessage = (event) => {
  const response = handlePeakRequest(event.data, () => performance.now());
  // The peaks are moved back to the page, not copied.
  scope.postMessage(response, response.ok ? [response.pyramid.data.buffer as ArrayBuffer] : []);
};
