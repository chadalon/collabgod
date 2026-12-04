// Checks formatting and lints the product's code; with --fix, applies what the tools can.
//
//   npm run lint                 Prettier, ESLint and clang-format: report, change nothing
//   npm run format               the same, applying every fix the tools can make
//   npm run lint -- --fix        the same as npm run format
//   npm run lint:tidy            clang-tidy on the app's C++. Needs a build, or only a
//                                configured one, made with the Makefile or Ninja generator
//                                (npm run build does that on macOS and Linux), and clang-tidy
//                                on the PATH, or CLANG_TIDY. Files that passed and have not
//                                changed since are not checked again (--no-cache to check all)
//
// The tools are pinned in tools/lint, which has its own lockfile (tools/lint/README.md says
// why); this installs them there on first use. Spikes are not checked: they are throwaway.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { spawn } from 'node:child_process';
import { join, relative, resolve, sep } from 'node:path';
import { ROOT, ensureNodeModules, fail, isMain, npm, run, step } from './lib.mjs';

const TOOLS = join(ROOT, 'tools', 'lint');
const BIN = join(TOOLS, 'node_modules');

/** The C++ the app is made of, relative to the root with forward slashes, sorted. */
export const CPP_FOLDERS = ['app/src'];
const CPP_EXTENSIONS = ['.cpp', '.h', '.mm'];

const USAGE = `Usage: npm run lint -- [--fix] | [--tidy] [--build-dir DIR] [--jobs N] [--no-cache]`;

export function parseLintOptions(argv) {
  const options = { fix: false, tidy: false, buildDir: 'build', jobs: null, cache: true, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) throw new Error(`${arg} needs a value`);
      i += 1;
      return v;
    };
    switch (arg) {
      case '--fix':
        options.fix = true;
        break;
      case '--tidy':
        options.tidy = true;
        break;
      case '--build-dir':
        options.buildDir = value();
        break;
      case '--jobs': {
        const text = value();
        const n = Number(text);
        if (!Number.isInteger(n) || n < 1) throw new Error(`--jobs takes a whole number of 1 or more, not ${text}`);
        options.jobs = n;
        break;
      }
      case '--no-cache':
        options.cache = false;
        break;
      case '--help':
      case '-h':
        options.help = true;
        break;
      default:
        throw new Error(`Unknown option ${arg}`);
    }
  }
  if (options.fix && options.tidy) throw new Error('--tidy reports only; clang-tidy fixes are applied by hand');
  return options;
}

/** Every C++ source in `folders` under `root`: relative paths with forward slashes, sorted. */
export function cppSources(root = ROOT, folders = CPP_FOLDERS) {
  const found = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (CPP_EXTENSIONS.some((ext) => entry.name.endsWith(ext)))
        found.push(relative(root, path).split(sep).join('/'));
    }
  };
  for (const folder of folders) walk(join(root, folder));
  return found.sort();
}

/**
 * clang-format's arguments for `sources`, which are relative to the root, as is its working
 * directory. The style file is named rather than left for clang-format to find: the WebAssembly
 * build does not find it on Windows, and silently formats in LLVM's style instead.
 */
export function clangFormatArgs({ fix }, sources) {
  return ['--style=file:.clang-format', ...(fix ? ['-i'] : ['--dry-run', '--Werror']), ...sources];
}

/**
 * The translation units clang-tidy checks: the .cpp and .mm files in `folders` that the compile
 * database builds. Headers are checked through them (.clang-tidy's HeaderFilterRegex).
 */
export function tidyUnits(database, root = ROOT, folders = CPP_FOLDERS) {
  const wanted = new Set(cppSources(root, folders).filter((f) => !f.endsWith('.h')));
  const units = new Set();
  for (const entry of database) {
    const file = relative(root, resolve(entry.directory, entry.file)).split(sep).join('/');
    if (wanted.has(file)) units.add(file);
  }
  return [...units].sort();
}

/**
 * clang-tidy's results are cached by what it reads (#168): a file takes about a minute, since
 * each includes all of JUCE and Tracktion Engine, while preprocessing it takes a fraction of a
 * second. A file that passed is not checked again while its key is the same. The key is the
 * file's preprocessed source, with every header it includes, its comments, so that a NOLINT
 * counts, and its #define and #undef lines (-dD), which checks such as
 * bugprone-reserved-identifier and bugprone-macro-parentheses read and plain -E drops; its
 * compile command; every .clang-tidy from the root down to its folder; and clang-tidy's version.
 * Only passes are kept, so a failing file is always checked again and its findings shown.
 *
 * The preprocessing is the build's compiler's, so the key is sound only when that is clang:
 * GCC takes the other side of an `#if __clang__`, and a change there would leave its output,
 * and a stale pass, unchanged. So a file whose compiler does not define __clang__ (a plain
 * Linux build uses GCC) is always checked. CI's clang-tidy job configures with clang 15.
 * Tests that differ by clang version (`__clang_major__`) can still differ from clang-tidy's.
 */
export const TIDY_CACHE_FOLDER = 'clang-tidy-cache';

/** Entries not used for this long are deleted at the end of a run. */
const TIDY_CACHE_DAYS = 14;

/** The cache key for one translation unit; see TIDY_CACHE_FOLDER. */
export function tidyCacheKey({ version, config, command, unit, preprocessed }) {
  const hash = createHash('sha256');
  for (const part of [version, config, command, unit]) hash.update(`${part.length}:${part}\n`);
  hash.update(preprocessed);
  return hash.digest('hex');
}

/** Deletes the entries in `folder` not used for `days`; a hit renews an entry's time. */
export function pruneTidyCache(folder, days = TIDY_CACHE_DAYS, now = Date.now()) {
  if (!existsSync(folder)) return 0;
  let removed = 0;
  for (const name of readdirSync(folder)) {
    const path = join(folder, name);
    if (now - statSync(path).mtimeMs > days * 24 * 60 * 60 * 1000) {
      rmSync(path, { force: true });
      removed += 1;
    }
  }
  return removed;
}

/** One shell word: unquoted characters, backslash escapes and quoted strings, run together. */
const SHELL_WORD = String.raw`(?:[^\s'"\\]|\\.|"(?:[^"\\]|\\.)*"|'[^']*')+`;

/** The compile command's own output, `-o <file>` or `-o<file>`, as whole words. */
const OUTPUT_OPTION = new RegExp(String.raw`\s+-o(?:\s+${SHELL_WORD}|${SHELL_WORD})(?=\s|$)`, 'g');

/**
 * The command that preprocesses a unit for its cache key, from its compile command, with the
 * command's own `-o <file>` taken out and the preprocessed source sent to standard output.
 * Not every compiler lets a later -o win: GCC writes the preprocessed source to the first, the
 * build's object file, which then looks up to date and breaks the next link.
 */
export function tidyPreprocessCommand(command) {
  return `${command.replaceAll(OUTPUT_OPTION, '')} -E -C -dD -o -`;
}

/**
 * The preprocessed source of a compile command for clang-tidy's cache, or null when it cannot
 * be made or the compiler is not clang (see TIDY_CACHE_FOLDER). Through the shell, as compile
 * databases write `command` on Linux and macOS.
 */
export async function preprocessForTidy(command, cwd) {
  if (process.platform === 'win32') return null;
  const { code, output } = await capture('/bin/sh', ['-c', tidyPreprocessCommand(command)], { cwd, binary: true });
  if (code !== 0) return null;
  return output.includes('\n#define __clang__ ') ? output : null;
}

/** Every .clang-tidy from `root` down to `unit`'s folder, root first, as clang-tidy reads them. */
export function tidyConfigs(unit, root = ROOT) {
  const folders = [
    '',
    ...unit
      .split('/')
      .slice(0, -1)
      .map((_, i, parts) => parts.slice(0, i + 1).join('/')),
  ];
  return folders
    .map((folder) => join(root, ...folder.split('/').filter(Boolean), '.clang-tidy'))
    .filter((path) => existsSync(path))
    .map((path) => `${relative(root, path).split(sep).join('/')}\n${readFileSync(path, 'utf8')}`)
    .join('\n');
}

/** Installs the pinned tools from tools/lint's lockfile if they are not there yet. */
function ensureTools() {
  if (!existsSync(join(BIN, '.package-lock.json'))) {
    step('Installing the formatters and linters (npm ci in tools/lint)');
    npm(['ci', '--prefix', TOOLS]);
  }
}

/** Runs one of the pinned tools' Node entry points. */
function tool(script, args) {
  run(process.execPath, [join(BIN, ...script.split('/')), ...args]);
}

function lint({ fix }) {
  ensureNodeModules(); // ESLint's type-aware rules read the packages' own dependencies' types
  ensureTools();

  step(fix ? 'Prettier: formatting' : 'Prettier: checking formatting');
  tool('prettier/bin/prettier.cjs', [fix ? '--write' : '--check', '--log-level', 'warn', '.']);

  step(fix ? 'ESLint: fixing what it can' : 'ESLint');
  tool('eslint/bin/eslint.js', ['--max-warnings', '0', ...(fix ? ['--fix'] : []), '.']);

  const sources = cppSources();
  step(`clang-format: ${fix ? 'formatting' : 'checking'} ${sources.length} C++ files`);
  tool('@wasm-fmt/clang-format/clang-format-cli.cjs', clangFormatArgs({ fix }, sources));

  step(fix ? 'Formatted. Check the changes, then commit them' : 'Formatting and lint passed');
}

async function tidy({ buildDir, jobs, cache }) {
  const database = join(resolve(ROOT, buildDir), 'compile_commands.json');
  if (!existsSync(database)) {
    fail(
      `No ${relative(ROOT, database)}. Build the app first with \`npm run build\`, or only configure it ` +
        `(\`npm run build -w @collabgod/bridge -w @collabgod/interface\`, then \`cmake -S . -B build\`). On Windows that needs the Ninja ` +
        `generator: Visual Studio's writes no compile database. CI runs clang-tidy on every change to the app.`,
    );
  }
  const entries = JSON.parse(readFileSync(database, 'utf8'));
  const units = tidyUnits(entries);
  if (units.length === 0) fail(`${relative(ROOT, database)} builds none of ${CPP_FOLDERS.join(', ')}`);

  // The generated headers the sources include. Nothing to do after a full build; after
  // only configuring (CI's clang-tidy job), it makes them without compiling anything.
  step('Generating the headers the app includes');
  run('cmake', ['--build', resolve(ROOT, buildDir), '--target', 'collabgod_tidy_inputs']);

  const clangTidy = process.env.CLANG_TIDY || 'clang-tidy';
  const parallel = Math.min(jobs ?? cpus().length, units.length);
  step(`clang-tidy: ${units.length} files, ${parallel} at a time (${clangTidy})`);

  const cacheFolder = join(resolve(ROOT, buildDir), TIDY_CACHE_FOLDER);
  const keyOf = cache ? await tidyCacheKeys(clangTidy, entries) : async () => null;
  if (cache) mkdirSync(cacheFolder, { recursive: true });

  const failed = [];
  let cached = 0;
  let uncached = 0;
  const queue = [...units];
  const worker = async () => {
    for (let unit = queue.shift(); unit !== undefined; unit = queue.shift()) {
      const key = await keyOf(unit);
      if (cache && key === null) uncached += 1;
      const entry = key && join(cacheFolder, key);
      if (entry && existsSync(entry)) {
        const now = new Date();
        utimesSync(entry, now, now);
        cached += 1;
        console.log(`ok   ${unit} (unchanged since it passed)`);
        continue;
      }
      const { code, output, errors } = await capture(clangTidy, ['-p', resolve(ROOT, buildDir), '--quiet', unit]);
      console.log(`${code === 0 ? 'ok  ' : 'FAIL'} ${unit}`);
      if (code === 0 && entry) writeFileSync(entry, `${unit}\n`);
      if (code !== 0) {
        failed.push(unit);
        // Findings go to stdout. Its stderr is mostly "N warnings generated" counts, but a bad
        // check name or a broken .clang-tidy is explained only there, so show it on a failure.
        for (const text of [output, errors]) if (text.trim()) console.log(text.trim());
      }
    }
  };
  await Promise.all(Array.from({ length: parallel }, worker));
  if (cache) {
    const removed = pruneTidyCache(cacheFolder);
    console.log(
      `${cached} of ${units.length} files unchanged since they passed, so not checked again` +
        (removed > 0 ? `; ${removed} old cache entries deleted` : '') +
        (uncached > 0 ? `; ${uncached} could not be cached (only a clang build's files can be)` : ''),
    );
  }

  if (failed.length > 0) fail(`clang-tidy found problems in ${failed.length} of ${units.length} files`);
  step('clang-tidy passed');
}

/**
 * A function from a unit to its cache key, or to null when its key cannot be made, in which
 * case the unit is simply checked. Preprocesses with the unit's own compile command.
 */
async function tidyCacheKeys(clangTidy, database) {
  const version = (await capture(clangTidy, ['--version'])).output;
  const entries = new Map();
  for (const entry of database) {
    entries.set(relative(ROOT, resolve(entry.directory, entry.file)).split(sep).join('/'), entry);
  }
  return async (unit) => {
    const entry = entries.get(unit);
    if (!entry?.command) return null;
    const preprocessed = await preprocessForTidy(entry.command, entry.directory);
    if (preprocessed === null) return null;
    return tidyCacheKey({ version, config: tidyConfigs(unit), command: entry.command, unit, preprocessed });
  };
}

/**
 * Runs a command, from the root unless `cwd` says otherwise, collecting its standard output
 * (as a Buffer with `binary`) and error.
 */
function capture(command, args, { cwd = ROOT, binary = false } = {}) {
  return new Promise((done) => {
    const child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    let errors = '';
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.stderr.on('data', (chunk) => (errors += chunk));
    child.on('error', (error) => {
      if (error.code === 'ENOENT') {
        fail(`${command} was not found. Install clang-tidy, or set CLANG_TIDY to its path. See tools/lint/README.md.`);
      }
      fail(String(error));
    });
    child.on('close', (code) => {
      const output = Buffer.concat(chunks);
      done({ code, output: binary ? output : output.toString('utf8'), errors });
    });
  });
}

export async function main(argv) {
  let options;
  try {
    options = parseLintOptions(argv);
  } catch (error) {
    fail(`${error.message}\n${USAGE}`);
  }
  if (options.help) {
    console.log(USAGE);
    return;
  }
  if (options.tidy) await tidy(options);
  else lint(options);
}

if (isMain(import.meta.url)) await main(process.argv.slice(2));
