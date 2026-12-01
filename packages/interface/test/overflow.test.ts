// SPDX-License-Identifier: GPL-3.0-or-later

import { describe, expect, it } from 'vitest';
import { OverflowGuard } from '../src/timeline/overflow';

describe('clearing a full texture', () => {
  it('clears when full, not when there is room', () => {
    const guard = new OverflowGuard(500);
    expect(guard.shouldClear(false, 1, 0)).toBe(false);
    expect(guard.shouldClear(true, 1, 0)).toBe(true);
  });

  it('does not clear again until what is drawn changes, but always can after a change', () => {
    const guard = new OverflowGuard(500);
    expect(guard.shouldClear(true, 1, 0)).toBe(true);
    // Still full after the refill, nothing changed: clearing would change nothing.
    for (let t = 16; t < 5000; t += 16) expect(guard.shouldClear(true, 1, t)).toBe(false);
    // A pan or an edit later: clear again. This is what stuck before.
    expect(guard.shouldClear(true, 2, 5000)).toBe(true);
  });

  it('clears at most every so often while the view keeps moving', () => {
    const guard = new OverflowGuard(500);
    let clears = 0;
    for (let frame = 0; frame < 120; frame++) if (guard.shouldClear(true, frame, frame * 16.7)) clears += 1;
    expect(clears).toBe(4); // two seconds of panning with a full texture
  });
});
