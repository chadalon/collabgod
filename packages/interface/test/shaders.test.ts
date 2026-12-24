// SPDX-License-Identifier: GPL-3.0-or-later
//
// The programs the interface ships, checked without a web view; `CollabGod --bridge-check`
// then builds each one in the real web views in CI (#20). And the rule that keeps that
// check complete: GLSL lives only in src/shaders.ts.

import { describe, expect, it } from 'vitest';
import { checkPrograms, precisionMismatches } from '../src/glsl';
import { shaderPrograms } from '../src/shaders';
import { FakeGl } from './fakegl';

describe('the shipped shader programs', () => {
  it('have unique names', () => {
    const names = shaderPrograms.map((p) => p.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it.each(shaderPrograms.map((p) => [p.name, p] as const))('%s is GLSL ES 3.00 in both stages', (_, program) => {
    expect(program.vertex.trimStart().startsWith('#version 300 es')).toBe(true);
    expect(program.fragment.trimStart().startsWith('#version 300 es')).toBe(true);
  });

  it('give every uniform used in both stages one precision, as WebKit requires', () => {
    expect(shaderPrograms.flatMap(precisionMismatches)).toEqual([]);
  });

  it('link where inputs must match outputs and WebKit is strict about precision', () => {
    expect(checkPrograms(new FakeGl({ webkit: true }).gl, shaderPrograms)).toEqual([]);
  });
});

/**
 * The vertex shader's names that may differ between the vertices of an instance: `a_corner`,
 * and every name assigned from one that may, followed through the shader's assignments.
 * A rough reading of GLSL, enough for the shaders here: statements end at `;`, `{` or `}`.
 * It follows assignments only, not control flow, so an output assigned inside a branch on
 * `a_corner` would pass; no shader here branches on it.
 */
function perVertexNames(vertex: string): Set<string> {
  const statements = vertex
    .replace(/\/\/.*$/gm, '')
    .split(/[;{}]/)
    .map((s) => s.trim());
  const varying = new Set(['a_corner', 'gl_VertexID']);
  for (let changed = true; changed;) {
    changed = false;
    for (const statement of statements) {
      const m = /^(?:\w+\s+)?(\w+)(?:\.\w+)?\s*[-+*/]?=(?!=)([\s\S]*)$/.exec(statement);
      if (m === null || varying.has(m[1] as string)) continue;
      const names = (m[2] as string).match(/\b[A-Za-z_]\w*\b/g) ?? [];
      if (names.some((n) => varying.has(n))) {
        varying.add(m[1] as string);
        changed = true;
      }
    }
  }
  return varying;
}

describe('flat outputs', () => {
  // The renderer takes flat outputs from the first vertex where it can
  // (`WEBGL_provoking_vertex`), and where it cannot from whichever vertex the back end uses,
  // so each must be the same on every vertex.
  it.each(shaderPrograms.map((p) => [p.name, p] as const))('%s: each is the same on every vertex', (_, program) => {
    const flat = [...program.vertex.matchAll(/\bflat\s+out\s+\w+\s+(\w+)\s*;/g)].map((m) => m[1] as string);
    // Every flat declaration is one this reads, so one with a qualifier or a list fails here.
    expect(flat).toHaveLength([...program.vertex.matchAll(/\bflat\s+out\b/g)].length);
    const perVertex = perVertexNames(program.vertex);
    expect(flat.filter((name) => perVertex.has(name))).toEqual([]);
    // The reading finds what does differ: the position, from the corner.
    expect(perVertex.has('gl_Position')).toBe(true);
  });

  it('are those of the clip, label and mark programs only', () => {
    const flat = shaderPrograms
      .filter((p) => /\bflat\s+out\b/.test(p.vertex))
      .map((p) => p.name)
      .sort();
    expect(flat).toEqual(['timeline: clips', 'timeline: labels', 'timeline: marks']);
  });

  it('a flat output worked out from the corner is caught', () => {
    const vertex =
      'in vec2 a_corner;\nflat out vec2 v_bad;\nvoid main() {\n  vec2 local = a_corner * 2.0;\n  v_bad = local;\n}';
    expect(perVertexNames(vertex).has('v_bad')).toBe(true);
  });
});

describe('where shaders may live', () => {
  // Every file under src, whatever its extension, as text, keyed by path. A shader in a
  // .glsl file imported with ?raw must not get past these checks.
  const sources = import.meta.glob('../src/**/*', { query: '?raw', import: 'default', eager: true });

  it('reads the sources', () => {
    expect(Object.keys(sources)).toContain('../src/shaders.ts');
    expect(Object.keys(sources)).toContain('../src/glsl.ts');
  });

  it('GLSL is written only in shaders.ts (and the check’s own control programs), so the check sees every shader', () => {
    const glsl = /#version\s+\d+\s+es|\bgl_Position\b|\bgl_FragColor\b/;
    const offenders = Object.entries(sources)
      .filter(([path, text]) => glsl.test(text) && !['../src/shaders.ts', '../src/glsl.ts'].includes(path))
      .map(([path]) => path);
    expect(offenders).toEqual([]);
  });

  it('no shader is a file of its own', () => {
    const offenders = Object.keys(sources).filter((path) => /\.(glsl|vert|frag|vs|fs|wgsl)$/i.test(path));
    expect(offenders).toEqual([]);
  });

  it('only glsl.ts hands source to WebGL, so every program goes through buildProgram', () => {
    const offenders = Object.entries(sources)
      .filter(([path, text]) => /\.shaderSource\s*\(/.test(text) && path !== '../src/glsl.ts')
      .map(([path]) => path);
    expect(offenders).toEqual([]);
  });
});
