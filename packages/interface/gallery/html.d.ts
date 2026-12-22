// SPDX-License-Identifier: GPL-3.0-or-later
//
// The gallery imports the product's index.html as text (esbuild's text loader, in
// build.mjs), to show its markup as it is.

declare module '*.html' {
  const text: string;
  export default text;
}
