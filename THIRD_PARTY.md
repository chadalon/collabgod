# Third-party code

Everything CollabGod uses that it did not write, with the exact version it is pinned to. The project is GPL-3.0-or-later (ADR-0003), so every entry must be GPLv3-compatible. The one exception is fonts under the SIL Open Font License 1.1, shipped as separate files beside the app with their licence (ADR-0029).

To add or move a dependency, change its pin and this file in the same pull request. Nothing is bumped automatically.

## Built into the app

| Name | Pinned to | Where the pin lives | License | Notes |
| --- | --- | --- | --- | --- |
| [JUCE](https://github.com/juce-framework/JUCE) | commit [`7ff644f65d7daa1428c34b9738ebb5c449dc9172`](https://github.com/juce-framework/JUCE/commit/7ff644f65d7daa1428c34b9738ebb5c449dc9172) (9.0.5 and later `develop`, 2026-10-16) | `cmake/Dependencies.cmake` | AGPL-3.0 or the commercial JUCE 9 licence; we use AGPL-3.0 | Always the commit Tracktion Engine's `modules/juce` submodule points at (ADR-0009). Patched at configure time (`cmake/JucePatches.cmake`) so that CoreAudio's dropouts are counted (#29), the paths of files posted to WebView2 are read (#32), and its AIFF format claims files named `.aifc` (#196). JUCE's own third-party code, including the VST3 SDK, is listed in its [`JUCE.spdx.json`](https://github.com/juce-framework/JUCE/blob/7ff644f65d7daa1428c34b9738ebb5c449dc9172/JUCE.spdx.json) |
| [Tracktion Engine](https://github.com/Tracktion/tracktion_engine) | commit [`294e75e6af99dc6c0468018da5b1c0d767cf6a7b`](https://github.com/Tracktion/tracktion_engine/commit/294e75e6af99dc6c0468018da5b1c0d767cf6a7b) (`develop`, 2026-11-26) | `cmake/Dependencies.cmake` | GPL-3.0-or-later or commercial; we use GPL-3.0-or-later | Patched at configure time to prime its sinc resampler, to keep a new playback graph from silencing a block, and to keep a clip's reader when only its end changes (`cmake/TracktionPatches.cmake`, #29). Its vendored code is listed below |
| ASIO SDK 2.3 (Windows only), from [Steinberg](https://www.steinberg.net/developers/) | the copy inside JUCE, at the JUCE commit above (`modules/juce_audio_devices/native/asio`) | `cmake/Dependencies.cmake`, with JUCE | GPL-3.0 or Steinberg's proprietary ASIO licence; we use GPL-3.0 | Steinberg added the GPLv3 option in October 2025 and JUCE has bundled the headers since 8.0.11. Enabled with `JUCE_ASIO=1` in `app/CMakeLists.txt`. GPL-3.0 only, which a GPL-3.0-or-later program can include; the combined app is then distributed under GPL-3.0. The ASIO logo, if it is ever used, must follow Steinberg's usage guidelines; the app shows only the driver type's name |
| [WebView2 SDK](https://www.nuget.org/packages/Microsoft.Web.WebView2) (Windows only) | NuGet 1.0.3485.44, checked against its SHA-512 | `cmake/WebView2.cmake` | BSD-3-Clause style ([license](https://www.nuget.org/packages/Microsoft.Web.WebView2/1.0.3485.44/license)) | Only the loader is linked, statically. The WebView2 runtime itself is part of Windows 10 and 11 and is not shipped |

### Vendored inside Tracktion Engine

Tracktion Engine carries these in its source tree, so they come with the commit above. Licenses as stated in each one's files at that commit.

| Name | Folder in Tracktion Engine | License |
| --- | --- | --- |
| SoundTouch (time stretching; enabled with `TRACKTION_ENABLE_TIMESTRETCH_SOUNDTOUCH`) | `modules/tracktion_engine/3rd_party/soundtouch` | LGPL-2.1-or-later |
| Signalsmith Stretch | `modules/tracktion_engine/3rd_party/signalsmith-stretch` | MIT |
| Airwindows plugins | `modules/tracktion_engine/3rd_party/airwindows` | MIT |
| libsamplerate | `modules/3rd_party/libsamplerate` | BSD-2-Clause |
| CHOC | `modules/3rd_party/choc` | ISC |
| crill | `modules/3rd_party/crill` | BSL-1.0 |
| doctest | `modules/3rd_party/doctest` | MIT |
| expected | `modules/3rd_party/expected` | CC0-1.0 |
| magic_enum | `modules/3rd_party/magic_enum` | MIT |
| MPMCQueue (Erik Rigtorp) | `modules/3rd_party/rigtorp` | MIT |
| rpmalloc | `modules/3rd_party/rpmalloc` | Public domain |

## Shipped with the interface (fonts, not code)

The page loads these from beside itself, so the app works offline (ADR-0029). They are run-time `dependencies` of `@collabgod/interface`, installed by `npm ci` at the exact versions below. `packages/interface/build.mjs` copies the Latin and Latin Extended variable WOFF2 files, about 95 KB in all, and each family's `LICENSE` into `dist/fonts/`, which the app's build copies beside the app. The `@font-face` rules are our own, written by `fontFaceCss` in `@collabgod/design`.

| Name | Pinned to | Where the pin lives | License | Notes |
| --- | --- | --- | --- | --- |
| [Manrope](https://github.com/googlefonts/manrope), from [`@fontsource-variable/manrope`](https://www.npmjs.com/package/@fontsource-variable/manrope) | 5.3.2 | `packages/interface/package.json` | OFL-1.1 | The interface's type. Weights 200 to 800. Shipped as `manrope-latin-wght-normal.woff2` and `manrope-latin-ext-wght-normal.woff2`, with the licence as `OFL-Manrope.txt`. No Reserved Font Name |
| [JetBrains Mono](https://github.com/JetBrains/JetBrainsMono), from [`@fontsource-variable/jetbrains-mono`](https://www.npmjs.com/package/@fontsource-variable/jetbrains-mono) | 5.3.1 | `packages/interface/package.json` | OFL-1.1 | Numbers and readouts. Weights 100 to 800, upright only. Shipped as `jetbrains-mono-latin-wght-normal.woff2` and `jetbrains-mono-latin-ext-wght-normal.woff2`, with the licence as `OFL-JetBrainsMono.txt`. No Reserved Font Name |

OFL 1.1 is a free licence that the Free Software Foundation lists as not compatible with the GPL. The OFL allows the fonts to be bundled with any software, and asks that the copyright notice and licence go with every copy, which `dist/fonts/` does. A font file is a separate work the page loads, not code linked into the app. Whether that exception holds is ADR-0029, proposed for Chad.

## Build and test tools (not shipped)

TypeScript tools are installed by `npm ci` from the root `package-lock.json` at the exact versions below. They are declared once, in the root `package.json`, for every package in `packages/`. Their own dependencies are pinned by the lockfile.

| Name | Version | License | Used for |
| --- | --- | --- | --- |
| [TypeScript](https://www.typescriptlang.org) | 7.0.2 | Apache-2.0 | Type checking |
| [Vitest](https://vitest.dev) | 5.1.1 | MIT | Unit and property tests |
| [fast-check](https://fast-check.dev) | 4.11.0 | MIT | Property-based tests (the session model) |
| [esbuild](https://esbuild.github.io) | 0.28.2 | MIT | Bundling the interface |

### Formatters and linters

Installed in `tools/lint` from its own `package-lock.json`, apart from the workspace, because typescript-eslint needs TypeScript 6's compiler API (`tools/lint/README.md`). `npm run lint` and `npm run format` install them on first use.

| Name | Version | License | Used for |
| --- | --- | --- | --- |
| [Prettier](https://prettier.io) | 3.10.1 | MIT | Formatting TypeScript, JavaScript, JSON, HTML, CSS and YAML |
| [ESLint](https://eslint.org) | 10.16.0 | MIT | Linting TypeScript and JavaScript |
| [@eslint/js](https://github.com/eslint/eslint/tree/main/packages/js) | 10.0.1 | MIT | ESLint's recommended rules |
| [typescript-eslint](https://typescript-eslint.io) | 8.74.0 | MIT | ESLint's TypeScript parser and type-aware rules |
| [TypeScript](https://www.typescriptlang.org) | 6.0.3 | Apache-2.0 | typescript-eslint only; the workspace type checks with 7.0.2 |
| [globals](https://github.com/sindresorhus/globals) | 17.14.0 | MIT | Node's globals, for the build scripts |
| [@wasm-fmt/clang-format](https://github.com/wasm-fmt/clang-format) | 23.1.1 | MIT; the LLVM inside it is Apache-2.0 WITH LLVM-exception | Formatting the app's C++, as WebAssembly |

Their own dependencies are under MIT, ISC, Apache-2.0, BSD-2-Clause, BSD-3-Clause and BlueOak-1.0.0, all GPLv3-compatible. clang-tidy is not pinned here: CI installs clang-tidy 18 from Ubuntu 24.04 (Apache-2.0 WITH LLVM-exception), and a developer uses their own.

Not pinned here, and not part of the product: CMake (3.22 or newer), a C++20 compiler, Node 22 or newer and git, which each developer installs (see README.md). The spikes under `spikes/` have their own lockfiles and are not covered by this file.
