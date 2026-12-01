// Tests for the lint script's options and the files it hands the C++ tools. Run by `npm test`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clangFormatArgs, cppSources, parseLintOptions, pruneTidyCache, tidyCacheKey, tidyUnits } from './lint.mjs';

test('lint options: defaults, every flag, and what is refused', () => {
  assert.deepEqual(parseLintOptions([]), {
    fix: false,
    tidy: false,
    buildDir: 'build',
    jobs: null,
    cache: true,
    help: false,
  });
  assert.equal(parseLintOptions(['--fix']).fix, true);
  assert.deepEqual(parseLintOptions(['--tidy', '--build-dir', 'build-debug', '--jobs', '2']), {
    fix: false,
    tidy: true,
    buildDir: 'build-debug',
    jobs: 2,
    cache: true,
    help: false,
  });
  assert.equal(parseLintOptions(['--tidy', '--no-cache']).cache, false);
  assert.equal(parseLintOptions(['-h']).help, true);
  assert.throws(() => parseLintOptions(['--fix', '--tidy']), /reports only/);
  assert.throws(() => parseLintOptions(['--jobs', '0']), /whole number/);
  assert.throws(() => parseLintOptions(['--build-dir']), /needs a value/);
  assert.throws(() => parseLintOptions(['--all']), /Unknown option --all/);
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'collabgod-lint-'));
  mkdirSync(join(root, 'app', 'src', 'nested'), { recursive: true });
  for (const name of ['Main.cpp', 'Main.h', 'Mac.mm', 'notes.txt', 'nested/Deep.cpp']) {
    writeFileSync(join(root, 'app', 'src', ...name.split('/')), '');
  }
  return root;
}

test('the C++ sources: every .cpp, .h and .mm under the folders, with forward slashes, sorted', () => {
  const root = fixture();
  try {
    assert.deepEqual(cppSources(root, ['app/src']), [
      'app/src/Mac.mm',
      'app/src/Main.cpp',
      'app/src/Main.h',
      'app/src/nested/Deep.cpp',
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("clang-format is pointed at the root's style file, in both modes, since on Windows it does not find it", () => {
  const sources = ['app/src/Main.cpp', 'app/src/Main.h'];
  assert.deepEqual(clangFormatArgs({ fix: false }, sources), [
    '--style=file:.clang-format',
    '--dry-run',
    '--Werror',
    ...sources,
  ]);
  assert.deepEqual(clangFormatArgs({ fix: true }, sources), ['--style=file:.clang-format', '-i', ...sources]);
});

test("clang-tidy checks the folders' .cpp files that the compile database builds, each once", () => {
  const root = fixture();
  try {
    const build = join(root, 'build', 'app');
    const database = [
      { directory: build, file: join(root, 'app', 'src', 'Main.cpp') },
      { directory: build, file: '../../app/src/nested/Deep.cpp' }, // relative to its directory
      { directory: build, file: join(root, 'app', 'src', 'Main.cpp') }, // listed twice
      { directory: build, file: join(root, 'build', '_deps', 'juce-src', 'juce_core.cpp') }, // not ours
    ];
    // Mac.mm is not in a Linux build's database, so it is not checked there.
    assert.deepEqual(tidyUnits(database, root, ['app/src']), ['app/src/Main.cpp', 'app/src/nested/Deep.cpp']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("clang-tidy's cache key changes with everything that can change its result", () => {
  const base = {
    version: 'LLVM version 18.1.3',
    config: "Checks: 'bugprone-*'",
    command: 'clang++ -DA=1 -c app/src/Main.cpp',
    unit: 'app/src/Main.cpp',
    preprocessed: Buffer.from('int main() { return 0; } // NOLINT'),
  };
  const key = tidyCacheKey(base);
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.equal(tidyCacheKey({ ...base }), key, 'the same inputs give the same key');
  const changed = {
    version: 'LLVM version 19.1.0',
    config: "Checks: 'bugprone-*,cert-*'",
    command: 'clang++ -DA=2 -c app/src/Main.cpp',
    unit: 'app/src/Other.cpp',
    preprocessed: Buffer.from('int main() { return 0; }'), // the NOLINT comment removed
  };
  for (const [part, value] of Object.entries(changed)) {
    assert.notEqual(tidyCacheKey({ ...base, [part]: value }), key, `${part} is in the key`);
  }
  // Parts are length-prefixed, so moving text from one into the next is a different key.
  assert.notEqual(
    tidyCacheKey({ ...base, version: 'ab', config: 'c' }),
    tidyCacheKey({ ...base, version: 'a', config: 'bc' }),
  );
});

test("clang-tidy's cache deletes the entries not used for the given days, and only those", () => {
  const folder = mkdtempSync(join(tmpdir(), 'collabgod-tidy-cache-'));
  try {
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;
    for (const [name, age] of [
      ['fresh', 1],
      ['old', 20],
    ]) {
      writeFileSync(join(folder, name), '');
      const time = new Date(now - age * day);
      utimesSync(join(folder, name), time, time);
    }
    assert.equal(pruneTidyCache(folder, 14, now), 1);
    assert.equal(existsSync(join(folder, 'fresh')), true);
    assert.equal(existsSync(join(folder, 'old')), false);
    assert.equal(pruneTidyCache(join(folder, 'missing'), 14, now), 0);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
