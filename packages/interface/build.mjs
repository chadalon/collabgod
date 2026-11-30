// Bundles the interface into dist/, which the app serves to its web view and copies
// beside itself when it builds. In a development build the app reloads the page when
// dist/ changes, so `npm run dev` (this with --watch) and a Debug build of the app give
// a page that reloads on every save.
//   node build.mjs           build once
//   node build.mjs --watch   rebuild on change
//
// The waveform peak worker (src/timeline/peakWorkerEntry.ts) is bundled on its own and
// put into app.js as text, imported as `virtual:peak-worker`. The page starts it from a
// blob URL, so nothing has to be served beside the page for it.

import { build, context } from 'esbuild';
import { copyFile, mkdir, rm } from 'node:fs/promises';
import { resolve } from 'node:path';

const dist = new URL('./dist/', import.meta.url);
const watch = process.argv.includes('--watch');

await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });
await copyFile(new URL('./index.html', import.meta.url), new URL('index.html', dist));

// WKWebView on macOS 12, the oldest macOS the app supports (#145), is at least
// Safari 15's WebKit. WebView2 on Windows is current Chromium.
const target = ['safari15', 'chrome120'];

/** Resolves `virtual:peak-worker` to the worker's bundled code, as a string. Watched like any other source. */
const peakWorker = {
  name: 'peak-worker',
  setup(b) {
    b.onResolve({ filter: /^virtual:peak-worker$/ }, () => ({ path: 'peak-worker', namespace: 'peak-worker' }));
    b.onLoad({ filter: /.*/, namespace: 'peak-worker' }, async () => {
      const result = await build({
        entryPoints: ['src/timeline/peakWorkerEntry.ts'],
        bundle: true,
        format: 'iife',
        target,
        write: false,
        metafile: true,
        logLevel: 'silent',
      });
      return {
        contents: `export default ${JSON.stringify(result.outputFiles[0].text)};`,
        loader: 'js',
        watchFiles: Object.keys(result.metafile.inputs).map((input) => resolve(input)),
      };
    });
  },
};

const options = {
  entryPoints: ['src/main.ts'],
  bundle: true,
  format: 'esm',
  target,
  plugins: [peakWorker],
  sourcemap: true,
  outfile: 'dist/app.js',
  logLevel: 'info',
};

if (watch) {
  const ctx = await context(options);
  await ctx.watch();
} else {
  await build(options);
}
