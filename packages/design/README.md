# @collabgod/design

The design system's tokens and themes (#33, ADR-0028): every colour, type size, space, radius, size, alpha and duration the interface uses, in one place, as typed TypeScript. Chad chose the **Signal** direction ([`docs/design/directions/signal.html`](../../docs/design/directions/signal.html)); its values are here verbatim, and a test reads that page to prove it.

It is pure: ES2023 with no DOM and no Node types, like `packages/session`. The page, the gallery, a worker, the interface's build script and the tests all read the same values. Nothing is built: esbuild bundles the source into the page.

## What it holds

| File | What it holds |
| --- | --- |
| `src/theme.ts` | The `Theme` type: primitives, semantic colours, the 8 track colours, the presence rule, alphas, type, space, radius, sizes, levels of detail, motion |
| `src/themes.ts` | Signal's three themes, `ink`, `velvet` and `daylight`, and `signalTheme`, which builds one from primitives and overrides |
| `src/css.ts` | `themeCss` and `themeVars`, which write a theme as CSS custom properties; the token name helpers; the bundled fonts and `fontFaceCss` |
| `src/colour.ts` | Colour maths: hex, WCAG contrast, OKLab and OKLCH, gamut mapping, the gamut cusp, CIELAB and CIEDE2000, colour-vision simulation |
| `src/presence.ts` | `derivePresence`: the colour a theme draws a member in, from the one colour the session stores for them (ADR-0030); the five default stored colours |
| `src/presenceGolden.ts` | The expected output of `derivePresence` for twelve stored colours in each theme, and `checkPresenceGolden`, which the self-check runs in the real web views |
| `src/checks.ts` | The contrast floors and track colour separation each theme must meet, as Signal's page declares them |

**One theme ships: Signal Ink.** `packages/interface/build.mjs` writes `fontFaceCss('fonts/') + themeCss(ink)` to `dist/theme.css`, and copies the font files and their licences to `dist/fonts/`. Velvet and Daylight are data: the gallery and the tests use them to prove that the whole token set swaps at run time. A skin a person can choose is idea #106, parked.

## Rules

- **Components read tokens, never literals.** Component CSS uses `var(--token)` only. The timeline reads the numbers from a `Theme` (through `createPalette(theme)` in `packages/interface/src/timeline/palette.ts`), never by parsing CSS.
- **A value changes here, nowhere else.** `theme.css` is generated; do not edit it.
- **Ink's `colour.bg` is the bridge contract's `backgroundColour`** (`packages/bridge/src/contract.ts`), which the window and the web view paint before the page runs. `packages/interface/test/theme.test.ts` holds them equal; change both together.
- **Safari 15.0 is the floor.** Every value is a plain literal: no `calc()`, no `var()` between tokens, no `oklch()` or `color-mix()`. The colour maths is plain JavaScript for the same reason.
- **Presence colours are derived, not chosen per theme**, and every machine must derive the same one. Changing a track colour, `alpha.clipBody`, `colour.surface1` or a lane colour changes every member's derived colour: update `presenceGolden.ts` with the reason, and expect the self-check to hold every web view to it.

## Names

A key in the `Theme` becomes a custom property by a fixed rule, which `css.ts` holds and `tokenNames(theme)` lists in full:

| In the theme | In CSS |
| --- | --- |
| `colour.surface1`, `colour.onPresenceDark` | `--color-surface-1`, `--color-on-presence-dark` |
| `tracks[0]` to `tracks[7]` | `--color-track-1` to `--color-track-8` |
| `scheme` | `--color-scheme` (`dark` or `light`) |
| `presence.lMin`, `presence.onContrast`, `presence.checkDe` | `--presence-l-min`, `--on-presence-contrast`, `--check-presence-de` |
| `alpha.clipBody`; `alpha.playheadLevelStill` | `--alpha-clip-body`; `--playhead-level-still` |
| `type.family.ui`, `type.size['2xs']`, `type.weight.bold`, `type.leading.body`, `type.tracking.caps` | `--font-ui`, `--text-2xs`, `--weight-bold`, `--leading-body`, `--tracking-caps` (em) |
| `space[3]` | `--space-3` |
| `radius.clip` | `--radius-clip` |
| `size.clipStrip`, `size.playheadTabH` | `--size-clip-strip`, `--size-playhead-tab-h` |
| `lod.stripW` | `--size-lod-strip-w` |
| `motion.duration.peakHold`, `motion.ease.inOut` | `--motion-peak-hold` (ms), `--ease-in-out` (`cubic-bezier(…)`) |

Sizes are written in px, durations in ms. `themeCss` also writes a `prefers-reduced-motion` rule that sets the decorative durations (`reducedMotion`) to `0ms`; a toast's time and a meter's peak hold are data and keep theirs. The primitives (`--ink-0`, `--fog-1`, …) are written only with `{ primitives: true }`, for the gallery: components never read them.

Signal's page has a few tokens the product leaves out: playhead tops A, C and D (Chad chose B), the page's hit-area overlays and its transfer demo, and two tokens the page never used. `test/themes.test.ts` lists them.

## How a theme is made

A Signal theme is what one of the page's `:root[data-skin]` blocks is: a set of primitives, which the semantic colours point at as Ink's do, plus overrides.

```ts
import { signalTheme } from '@collabgod/design';

export const dusk = signalTheme({
  id: 'dusk',
  name: 'Signal Dusk',
  scheme: 'dark',
  primitives: { ...duskPrimitives }, // ink0 to ink5, inkLaneOdd, line1 to line3, fog1 to fog4, signal*, hue*
  colour: { loop: '#e0e4ee' }, // `loop` has no primitive, so every theme sets it
  presence: { lMax: 0.82 }, // anything else overridden on top of Ink
  alpha: { clipStrip: 0.5 },
  radius: { clip: 6 },
  size: { halo: 7 },
});
```

Then add it to `themes`, give it golden presence values (work them out, check them by eye in the gallery's presence table, and paste them into `presenceGolden.ts`), and run the tests: `contrastChecks` and `trackSeparation` must have nothing under their floors.

## Adding a theme from another direction later

Console, Draft and Block (`docs/design/directions/`) are not Signal with other values: about 70% of Signal's token names have no counterpart in them, and their components draw differently. Bringing one in means filling the whole `Theme` shape, not calling `signalTheme`:

- **Colours:** a value for every semantic colour (`bg`, `surface0` to `surface4`, the lanes, three lines, four text greys, accent and on-accent, toggle, focus and its gap, selection and on-selection, playhead, loop, danger, ok, missing, shade, keyline, avatar background, wave lift, the meter colours, the two on-presence colours), and eight track colours. The primitives can be the direction's own raw values under Signal's primitive names, or copies of the semantic colours.
- **The presence rule's numbers** for its room (a light theme moves lightness down, sets `presence.text` and `textLine: 'underline'`), and golden values for them.
- **Alphas, sizes, radii and levels of detail** for the clip, waveform, fades, loop, playhead and handles. The timeline draws with Signal's recipe (body and strip over `surface1`, a 1 px edge, a lifted waveform core); a direction whose clips are drawn another way (Block's shader recipes, Console's GPU meters) needs its recipe in the shaders first, behind new tokens, before its values mean anything.
- **Type:** its own families need their own bundled files and `@font-face` (and a line in `THIRD_PARTY.md`).

Every theme must pass the same contrast floors and track separation, and keep Ink's background as the contract's until the window's colour can change at run time.

## Commands

| Command | What it does |
| --- | --- |
| `npm test -w @collabgod/design` | Colour maths against published values, every theme's values against Signal's page, contrast floors, track separation, the CSS writer, the fonts, and the presence golden values |
| `npm run typecheck -w @collabgod/design` | Type check with no DOM or Node types, so the package stays pure |
