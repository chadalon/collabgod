// SPDX-License-Identifier: GPL-3.0-or-later
//
// The gallery's sample session (gallery/session.ts) shows every state a clip is drawn in,
// and its made-up peaks behave as the app's do for each.

import { describe, expect, it } from 'vitest';
import { galleryClips, gallerySession } from '../gallery/session';

describe('the gallery session', () => {
  const data = gallerySession();
  const clip = (id: string) => {
    const found = data.session.clips.get(id);
    if (found === undefined) throw new Error(`no clip ${id}`);
    return found;
  };

  it('has a clip in every state the timeline draws', () => {
    const state = (id: string) => data.states.get(clip(id).sample.fileHash);
    expect(state(galleryClips.missing)).toBe('missing');
    expect(state(galleryClips.loading)).toBe('loading');
    expect(state(galleryClips.unreadable)).toBe('unreadable');
    const selected = clip(galleryClips.selected);
    expect(selected.fadeIn).toBeGreaterThan(0);
    expect(selected.fadeOut).toBeGreaterThan(0);
    expect(selected.gain).toBeLessThan(0);
    // Narrower than a name strip at any zoom the gallery uses: an eighth of a bar.
    expect(clip(galleryClips.narrow).length).toBeLessThanOrEqual(480);
    expect(data.session.trackOrder).toHaveLength(6);
  });

  it('gives peaks, nothing, a failure or never, by state', async () => {
    const sample = (id: string) => clip(id).sample;
    await expect(data.peaks.load(sample(galleryClips.missing))).resolves.toBeNull();
    await expect(data.peaks.load(sample(galleryClips.unreadable))).rejects.toThrow('could not be read');
    const ready = await data.peaks.load(sample(galleryClips.selected));
    expect(ready).not.toBeNull();
    const pending = await Promise.race([
      data.peaks.load(sample(galleryClips.loading)).then(() => 'settled'),
      new Promise((resolve) => setTimeout(() => resolve('pending'), 50)),
    ]);
    expect(pending).toBe('pending');
  });

  it('is the same every time', () => {
    const again = gallerySession();
    expect([...again.states.keys()]).toEqual([...data.states.keys()]);
    expect([...again.session.clips.keys()]).toEqual([...data.session.clips.keys()]);
  });
});
