// Builds the design system's gallery (#33) into gallery/dist/, which git, Prettier and
// ESLint ignore and nothing ships: the app's build copies only the interface's own dist/.
// The gallery shows the product's components with the product's CSS, so it takes
// theme.css, app.css and the fonts from the interface's dist/: build that first, as the
// package's scripts do.
//   node gallery/build.mjs           build once
//   node gallery/build.mjs --serve   build, then serve it and rebuild on change, for a browser
//
// Open the built gallery in the app's own web view with
//   CollabGod --ui-dir packages/interface/gallery/dist

import { context } from 'esbuild';
import { watch } from 'node:fs';
import { copyFile, cp, mkdir, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const here = new URL('./', import.meta.url);
const dist = new URL('./dist/', here);
const product = new URL('../dist/', here);
const serve = process.argv.includes('--serve');

await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });

/** Copies `name` from `from` into the gallery's dist/, and again on change while serving. */
async function copy(from, name) {
  const source = new URL(name, from);
  const run = () => copyFile(source, new URL(name, dist));
  await run();
  if (serve) watch(source, () => void run().catch((e) => console.error(`${name}: ${e.message}`)));
}

await copy(here, 'index.html');
await copy(here, 'gallery.css');
// The product's styles as the app serves them. While serving, app.css is copied from its
// source, which build.mjs copies unchanged, so a change to it shows on a reload.
await copy(product, 'theme.css');
if (serve) await copy(new URL('../src/', here), 'app.css');
else await copy(product, 'app.css');
await cp(new URL('fonts/', product), new URL('fonts/', dist), { recursive: true });

const ctx = await context({
  entryPoints: [fileURLToPath(new URL('main.ts', here))],
  bundle: true,
  format: 'esm',
  // As the interface: Safari 15's WebKit in WKWebView on macOS 12, current Chromium in WebView2.
  target: ['safari15', 'chrome120'],
  // The product's index.html, imported as text for its markup.
  loader: { '.html': 'text' },
  sourcemap: true,
  outfile: fileURLToPath(new URL('gallery.js', dist)),
  logLevel: 'info',
});

if (serve) {
  await ctx.watch();
  const { hosts, port } = await ctx.serve({ servedir: fileURLToPath(dist) });
  console.log(`The gallery is at http://${hosts[0] ?? 'localhost'}:${port}/`);
} else {
  await ctx.rebuild();
  await ctx.dispose();
}
