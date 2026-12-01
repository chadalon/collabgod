// SPDX-License-Identifier: GPL-3.0-or-later
//
// When to clear a full texture (the label texture or the waveform texture) and fill it
// again with what is on screen. Clearing again changes nothing unless what is drawn has
// changed since, so a texture that is still full after a refill waits for the next
// change: a pan, a zoom, an edit or another session. And clears are spaced out, since
// each uploads a whole texture: panning across more distinct labels than fit clears
// every so often, not every frame.

export class OverflowGuard {
  private clearedAt = Number.NaN;
  private lastClearMs = Number.NEGATIVE_INFINITY;

  constructor(private readonly minIntervalMs = 500) {}

  /**
   * Whether to clear now. `full` says a texture filled up; `version` counts changes to
   * what is drawn. True at most once per version and once per `minIntervalMs`.
   */
  shouldClear(full: boolean, version: number, nowMs: number): boolean {
    if (!full || version === this.clearedAt || nowMs - this.lastClearMs < this.minIntervalMs) return false;
    this.clearedAt = version;
    this.lastClearMs = nowMs;
    return true;
  }
}
