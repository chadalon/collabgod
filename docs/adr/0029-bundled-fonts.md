# ADR-0029: Bundled fonts under the SIL Open Font License

- **Status:** Proposed
- **Date:** 2026-12-22
- **Deciders:** Chad

## Context

Signal (ADR-0028) sets the interface in Manrope and every number in JetBrains Mono. The direction pages load them from Google Fonts, which the app cannot do: it must work with no network, and it should not tell a third party when someone opens it. The fonts have to ship with the app. The timeline draws its labels with Canvas 2D into a texture (ADR-0021), so the fonts must also be loaded before it draws, or its labels are cached in a fallback font.

Both fonts are under the SIL Open Font License 1.1. ADR-0003 and AGENTS.md say that third-party code must be under a GPLv3-compatible licence. The Free Software Foundation lists OFL 1.1 as a free licence that is not compatible with the GPL. The OFL's own preamble says the fonts "can be bundled, embedded, redistributed and/or sold with any software", and its section 2 asks that the copyright notice and the licence go with every copy. A font file the page loads is a separate work shipped beside the app, not code linked into it.

## Decision

1. **Ship Manrope and JetBrains Mono as variable WOFF2 files**, Latin and Latin Extended subsets only: four files, about 95 KB.
2. **Take them from npm**: `@fontsource-variable/manrope` 5.3.2 and `@fontsource-variable/jetbrains-mono` 5.3.1, exact-pinned `dependencies` of `@collabgod/interface`. The lockfile holds each tarball's hash.
3. **`packages/interface/build.mjs` copies the four files and each family's `LICENSE` into `dist/fonts/`**, the licences as `OFL-Manrope.txt` and `OFL-JetBrainsMono.txt`. The app's build copies all of `dist/` beside the app, so the licence always ships with the files.
4. **Our own `@font-face` rules**, written by `fontFaceCss` in `@collabgod/design` into `theme.css`: the families `'Manrope'` and `'JetBrains Mono'`, `format('woff2')`, a weight range and a `unicode-range` for each subset. Fontsource's own CSS is not used.
5. **Fonts under OFL 1.1 are an exception to the GPLv3-compatible rule for code**, and only as separate font files shipped beside the app with their licence. `THIRD_PARTY.md` lists them in a section of their own.
6. **The page proves they load.** The timeline asks `document.fonts.load` for each label font and draws its labels again when they arrive. The self-check (`--bridge-check`) loads each family and fails unless every face loaded and `document.fonts.check` agrees, in WKWebView, WebView2 and WebKitGTK.

## Alternatives considered

- **Load them from Google Fonts.** Needs a network connection, and tells Google whenever the app opens.
- **The system's fonts only.** Nothing to license, but the app would look different on Windows and macOS, numbers would be set in whichever mono font each system has, and Signal's sizes were set for Manrope's widths. The system's fonts stay in every family's fallback list.
- **Put the files in git.** About 95 KB of binary with a note of where it came from. Nothing would pin or verify it, and updating it is by hand.
- **Fontsource's own `index.css`.** It names the families `'Manrope Variable'` and `'JetBrains Mono Variable'`, declares every subset, which esbuild would copy, and uses `format('woff2-variations')`, which nobody has checked on Safari 15.0's WebKit.
- **The static Fontsource packages**, one file per weight. 733 KB and 1.8 MB to install, for the same glyphs.
- **Fonts under a GPL-compatible licence.** Most open interface and code fonts are under the OFL, as these are, so the choice would be narrow, would not be the fonts Signal was designed with, and the question would come back with the next font.

## Consequences

- The app looks the same offline and on every system, and opens without a network call.
- Text outside Latin and Latin Extended, such as a project or track name in Cyrillic, Greek or CJK, falls back to the system's fonts. Adding a subset is a line in `bundledFonts` and about 15 to 40 KB a file.
- A font update is a pin moved in `packages/interface/package.json`, the lockfile and `THIRD_PARTY.md`, together.
- Neither font names a Reserved Font Name, so subsetting is allowed. A future font that names one must not be subset or renamed under that name: check its `LICENSE` before adding it.
- The rule in AGENTS.md now has a stated exception. Any other non-code asset under a licence that is not GPL-compatible needs its own decision.
- The timeline's labels are drawn twice at start when the fonts arrive after the first frame. That is one clear of the label texture and one layout.

## How we will know

CI's `--bridge-check` passes its font step in all three web views. Chad sees Manrope and JetBrains Mono in the app on Windows and the Intel Mac, in the HTML and in the timeline's labels, at a display scale of 100% and 125%. If Chad, or anyone reviewing the licensing, finds that shipping OFL fonts with the app is a problem, the fonts go and the fallback lists in `@collabgod/design` take over with no other change.
