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
//
// The design system's tokens (@collabgod/design, ADR-0028) are written out as
// dist/theme.css: the bundled fonts' @font-face rules, then Signal Ink's custom properties.
// The fonts' files and their licences (ADR-0029) go into dist/fonts/, which the app ships.
// The components' stylesheet, src/app.css, which reads only those tokens, is copied as it
// is to dist/app.css; with --watch, again whenever it changes.

import { build, context } from 'esbuild';
import { watch as watchFile } from 'node:fs';
import { copyFile, mkdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const dist = new URL('./dist/', import.meta.url);
const watch = process.argv.includes('--watch');

await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });
await copyFile(new URL('./index.html', import.meta.url), new URL('index.html', dist));
const appCss = new URL('./src/app.css', import.meta.url);
const copyAppCss = () => copyFile(appCss, new URL('app.css', dist));
await copyAppCss();

/** @collabgod/design, which is TypeScript: bundled for Node and loaded. */
async function loadDesign() {
  const bundled = await build({
    stdin: {
      contents: "export * from '@collabgod/design';",
      // A path, not URL.pathname, which is /D:/... on Windows.
      resolveDir: fileURLToPath(new URL('.', import.meta.url)),
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    write: false,
    logLevel: 'warning',
  });
  return import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`);
}

/** dist/theme.css: the fonts' @font-face rules and Ink's tokens. */
async function writeTheme({ fontFaceCss, ink, themeCss }) {
  await writeFile(new URL('theme.css', dist), fontFaceCss('fonts/') + themeCss(ink));
}

/** dist/fonts/: each bundled font file, and each family's licence beside them (OFL 1.1 section 2). */
async function copyFonts({ bundledFonts }) {
  const require = createRequire(import.meta.url);
  const fonts = new URL('fonts/', dist);
  await mkdir(fonts, { recursive: true });
  for (const font of bundledFonts) {
    await copyFile(require.resolve(`${font.package}/files/${font.file}`), new URL(font.file, fonts));
    await copyFile(require.resolve(`${font.package}/LICENSE`), new URL(font.licence, fonts));
  }
}

const design = await loadDesign();
await copyFonts(design);
await writeTheme(design);

/** In --watch, writes theme.css again when a rebuild ends, so a change to a token reaches the page. */
const theme = {
  name: 'theme',
  setup(b) {
    let first = true;
    b.onEnd(async (result) => {
      if (first || result.errors.length > 0) first = false;
      else await writeTheme(await loadDesign());
    });
  },
};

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
  plugins: [peakWorker, theme],
  sourcemap: true,
  outfile: 'dist/app.js',
  logLevel: 'info',
};

if (watch) {
  const ctx = await context(options);
  await ctx.watch();
  watchFile(appCss, () => void copyAppCss().catch((e) => console.error(`app.css: ${e.message}`)));
} else {
  await build(options);
}
