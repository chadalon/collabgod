// SPDX-License-Identifier: GPL-3.0-or-later

import { describe, expect, it } from 'vitest';
import {
  type Bounds,
  type Camera,
  cameraLimits,
  clampCamera,
  fitAll,
  initialCamera,
  pan,
  rowToY,
  tickToX,
  xToTick,
  yToRow,
  zoomTime,
  zoomTracks,
} from '../src/timeline/camera';

const bounds: Bounds = { endTick: 3840 * 64, tracks: 10, width: 1000, height: 600 };
const camera: Camera = { originTick: 3840 * 8, ticksPerPx: 20, scrollY: 100, trackHeight: 60 };

describe('the camera', () => {
  it('maps ticks to x and back', () => {
    expect(tickToX(camera, camera.originTick)).toBe(0);
    expect(tickToX(camera, camera.originTick + 2000)).toBe(100);
    expect(xToTick(camera, tickToX(camera, 12345))).toBeCloseTo(12345, 9);
  });

  it('maps track rows to y and back', () => {
    expect(rowToY(camera, 0)).toBe(-100);
    expect(rowToY(camera, 3)).toBe(80);
    expect(yToRow(camera, 80)).toBe(3);
    expect(yToRow(camera, 79)).toBe(2);
  });

  it('pans with the pointer, inside the content', () => {
    const moved = pan(camera, 50, 20, bounds);
    expect(moved.originTick).toBe(camera.originTick - 1000);
    expect(moved.scrollY).toBe(80);
    expect(pan(camera, 1e9, 1e9, bounds)).toMatchObject({ originTick: 0, scrollY: 0 });
    const far = pan(camera, -1e9, -1e9, bounds);
    // Far past the content's end, so the view never catches on it (#187).
    expect(far.originTick).toBe(bounds.endTick + cameraLimits.pastEndTicks);
    expect(far.scrollY).toBe(10 * 60 - 300);
  });

  it('zooms time about the anchor, which stays put', () => {
    const anchorX = 300;
    const before = xToTick(camera, anchorX);
    const zoomed = zoomTime(camera, 4, anchorX, bounds);
    expect(zoomed.ticksPerPx).toBe(5);
    expect(xToTick(zoomed, anchorX)).toBeCloseTo(before, 6);
    const out = zoomTime(zoomed, 0.25, anchorX, bounds);
    expect(out.ticksPerPx).toBeCloseTo(20, 9);
    expect(xToTick(out, anchorX)).toBeCloseTo(before, 6);
  });

  it('keeps zoom within its limits and ignores a bad factor', () => {
    expect(zoomTime(camera, 1e9, 0, bounds).ticksPerPx).toBe(cameraLimits.minTicksPerPx);
    expect(zoomTime(camera, 1e-9, 0, bounds).ticksPerPx).toBe(cameraLimits.maxTicksPerPx);
    expect(zoomTime(camera, 0, 0, bounds)).toBe(camera);
    expect(zoomTime(camera, Number.NaN, 0, bounds)).toBe(camera);
    expect(zoomTracks(camera, -1, 0, bounds)).toBe(camera);
  });

  it('zooms track height about the anchor', () => {
    const anchorY = 200;
    const row = (anchorY + camera.scrollY) / camera.trackHeight;
    const taller = zoomTracks(camera, 1.5, anchorY, bounds);
    expect(taller.trackHeight).toBe(90);
    expect((anchorY + taller.scrollY) / taller.trackHeight).toBeCloseTo(row, 9);
    expect(zoomTracks(camera, 100, anchorY, bounds).trackHeight).toBe(cameraLimits.maxTrackHeight);
    expect(zoomTracks(camera, 0.01, anchorY, bounds).trackHeight).toBe(cameraLimits.minTrackHeight);
  });

  it('never leaves numbers that are not finite', () => {
    const bad = clampCamera(
      { originTick: Number.NaN, ticksPerPx: 10, scrollY: Number.POSITIVE_INFINITY, trackHeight: 60 },
      bounds,
    );
    expect(bad.originTick).toBe(0);
    expect(bad.scrollY).toBe(0);
  });

  it('fits everything, and starts at tick 0', () => {
    const all = fitAll(bounds);
    expect(all.originTick).toBe(0);
    expect(all.ticksPerPx * bounds.width).toBeCloseTo(bounds.endTick, 6);
    expect(all.trackHeight).toBe(60);
    expect(initialCamera(bounds)).toMatchObject({ originTick: 0, scrollY: 0 });
    expect(fitAll({ ...bounds, tracks: 200 }).trackHeight).toBe(cameraLimits.minTrackHeight);
  });
});
