// SPDX-License-Identifier: GPL-3.0-or-later
//
// Modules that build.mjs makes while it bundles the page.

declare module 'virtual:peak-worker' {
  /** The peak worker's bundled script (src/timeline/peakWorkerEntry.ts), to start from a blob URL. */
  const source: string;
  export default source;
}
