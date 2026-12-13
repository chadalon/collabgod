// SPDX-License-Identifier: GPL-3.0-or-later

import { describe, expect, it } from 'vitest';
import { loadProject, PROJECT_VERSION, saveProject } from '../src';
import v1Small from './files/v1-small.collabgod?raw';
import v2Curves from './files/v2-curves.collabgod?raw';
import { curvedProject, loaded, smallProject, stateOf, withCurvesUnwritten } from './helpers';

/**
 * Files saved by earlier versions of the format, kept for good. Every one must
 * open in every later version of the app. When the format changes, keep these
 * as they are and add the new version's example beside them.
 */
describe('example files', () => {
  it('version 1: a small project opens with everything it held, and linear fades', () => {
    const result = loadProject(v1Small);
    expect(result).toMatchObject({ ok: true, migratedFrom: 1 });
    const project = loaded(result);
    // As saved today, except that no operation wrote its fades' curves: version 1 had none.
    expect(stateOf(project)).toBe(withCurvesUnwritten(stateOf(smallProject())));
    expect(project.seq).toBe(11);
    expect(project.session.clips.map((clip) => [clip.id, clip.start, clip.length, clip.offset])).toEqual([
      ['k1', 0, 960, 0],
      ['k2', 1920, 960, 0],
      ['k3', 370, 3470, 0.25],
    ]);
    for (const clip of project.session.clips) {
      expect(clip).toMatchObject({ fadeInCurve: 0, fadeOutCurve: 0 });
      expect([clip.rev.fadeInCurve, clip.rev.fadeOutCurve, clip.by.fadeInCurve, clip.by.fadeOutCurve]).toEqual([
        '',
        '',
        '',
        '',
      ]);
    }
    expect(project.history?.redo).toHaveLength(1);
  });

  it('version 2: a project with curved fades and a split opens with everything it held', () => {
    const project = loaded(loadProject(v2Curves));
    expect(stateOf(project)).toBe(stateOf(curvedProject()));
    const clips = Object.fromEntries(project.session.clips.map((clip) => [clip.id, clip]));
    expect(clips['k1']).toMatchObject({ fadeIn: 240, fadeOut: 480, fadeInCurve: 0.5, fadeOutCurve: -0.25 });
    // Split through a fade out with a curve: the right part kept it, the left part's new end is linear.
    expect(clips['k2']).toMatchObject({ length: 1200, fadeOut: 0, fadeOutCurve: 0 });
    expect(clips['k3']).toMatchObject({ fadeIn: 0, fadeOut: 960, fadeInCurve: 0, fadeOutCurve: 1 });
    expect(project.history?.redo).toHaveLength(1);
  });

  it('version 2 is still what this code writes, until the version is raised', () => {
    // If this fails, the format changed: raise PROJECT_VERSION, add a migration and a new example (see migrate.ts).
    expect(PROJECT_VERSION).toBe(2);
    expect(saveProject(curvedProject())).toBe(v2Curves);
  });
});
