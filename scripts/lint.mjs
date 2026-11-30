// Checks formatting and lints the product's code; with --fix, applies what the tools can.
//
//   npm run lint                 Prettier, ESLint and clang-format: report, change nothing
//   npm run format               the same, applying every fix the tools can make
//   npm run lint -- --fix        the same as npm run format
//   npm run lint:tidy            clang-tidy on the app's C++. Needs a build, or only a
//                                configured one, made with the Makefile or Ninja generator
//                                (npm run build does that on macOS and Linux), and clang-tidy
//                                on the PATH, or CLANG_TIDY
//
// The tools are pinned in tools/lint, which has its own lockfile (tools/lint/README.md says
// why); this installs them there on first use. Spikes are not checked: they are throwaway.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { spawn } from 'node:child_process';
import { join, relative, resolve, sep } from 'node:path';
import { ROOT, ensureNodeModules, fail, isMain, npm, run, step } from './lib.mjs';

const TOOLS = join(ROOT, 'tools', 'lint');
const BIN = join(TOOLS, 'node_modules');

/** The C++ the app is made of, relative to the root with forward slashes, sorted. */
export const CPP_FOLDERS = ['app/src'];
const CPP_EXTENSIONS = ['.cpp', '.h', '.mm'];

const USAGE = `Usage: npm run lint -- [--fix] | [--tidy] [--build-dir DIR] [--jobs N]`;

export function parseLintOptions(argv) {
  const options = { fix: false, tidy: false, buildDir: 'build', jobs: null, help: false };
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

async function tidy({ buildDir, jobs }) {
  const database = join(resolve(ROOT, buildDir), 'compile_commands.json');
  if (!existsSync(database)) {
    fail(
      `No ${relative(ROOT, database)}. Build the app first with \`npm run build\`, or only configure it ` +
        `(\`npm run build -w @collabgod/bridge -w @collabgod/interface\`, then \`cmake -S . -B build\`). On Windows that needs the Ninja ` +
        `generator: Visual Studio's writes no compile database. CI runs clang-tidy on every change to the app.`,
    );
  }
  const units = tidyUnits(JSON.parse(readFileSync(database, 'utf8')));
  if (units.length === 0) fail(`${relative(ROOT, database)} builds none of ${CPP_FOLDERS.join(', ')}`);

  // The generated headers the sources include. Nothing to do after a full build; after
  // only configuring (CI's clang-tidy job), it makes them without compiling anything.
  step('Generating the headers the app includes');
  run('cmake', ['--build', resolve(ROOT, buildDir), '--target', 'collabgod_tidy_inputs']);

  const clangTidy = process.env.CLANG_TIDY || 'clang-tidy';
  const parallel = Math.min(jobs ?? cpus().length, units.length);
  step(`clang-tidy: ${units.length} files, ${parallel} at a time (${clangTidy})`);

  const failed = [];
  const queue = [...units];
  const worker = async () => {
    for (let unit = queue.shift(); unit !== undefined; unit = queue.shift()) {
      const { code, output, errors } = await capture(clangTidy, ['-p', resolve(ROOT, buildDir), '--quiet', unit]);
      console.log(`${code === 0 ? 'ok  ' : 'FAIL'} ${unit}`);
      if (code !== 0) {
        failed.push(unit);
        // Findings go to stdout. Its stderr is mostly "N warnings generated" counts, but a bad
        // check name or a broken .clang-tidy is explained only there, so show it on a failure.
        for (const text of [output, errors]) if (text.trim()) console.log(text.trim());
      }
    }
  };
  await Promise.all(Array.from({ length: parallel }, worker));

  if (failed.length > 0) fail(`clang-tidy found problems in ${failed.length} of ${units.length} files`);
  step('clang-tidy passed');
}

/** Runs a command from the root, collecting its standard output and error. */
function capture(command, args) {
  return new Promise((done) => {
    const child = spawn(command, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let errors = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (errors += chunk));
    child.on('error', (error) => {
      if (error.code === 'ENOENT') {
        fail(`${command} was not found. Install clang-tidy, or set CLANG_TIDY to its path. See tools/lint/README.md.`);
      }
      fail(String(error));
    });
    child.on('close', (code) => done({ code, output, errors }));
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
