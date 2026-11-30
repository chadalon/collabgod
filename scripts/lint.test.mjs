// Tests for the lint script's options and the files it hands the C++ tools. Run by `npm test`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clangFormatArgs, cppSources, parseLintOptions, tidyUnits } from './lint.mjs';

test('lint options: defaults, every flag, and what is refused', () => {
  assert.deepEqual(parseLintOptions([]), { fix: false, tidy: false, buildDir: 'build', jobs: null, help: false });
  assert.equal(parseLintOptions(['--fix']).fix, true);
  assert.deepEqual(parseLintOptions(['--tidy', '--build-dir', 'build-debug', '--jobs', '2']), {
    fix: false,
    tidy: true,
    buildDir: 'build-debug',
    jobs: 2,
    help: false,
  });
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
