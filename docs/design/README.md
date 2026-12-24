# Visual directions for design system v0 (#33)

Issue #33 asks for the visual direction to be explored with at least three options, with Chad choosing one. These are the four options, made on 2026-12-19. Open each page in a browser at 1280 to 1440 px wide. Each has the same scene, every token, every component state, the motion and lobby moments, and notes on fonts and on how the WebGL2 timeline would draw it.

| Page | Premise |
| --- | --- |
| [`console.html`](directions/console.html) | A precision instrument: warm graphite, one amber signal colour, engraved condensed labels, readouts like studio hardware |
| [`signal.html`](directions/signal.html) | An ink-black room where the only vivid light is the people in it and the sound they make |
| [`draft.html`](directions/draft.html) | A quiet, exact instrument set like a page of type: warm greys, hairlines, one vermilion mark for now |
| [`block.html`](directions/block.html) | Music as solid shapes: flat saturated clips with the sound cut into them in ink |

How they were made: one designer per direction built the page, an independent reviewer checked it, and the designer fixed what the review found. The reviewer checked contrast computed from the tokens, colour-blind simulation of the track and presence colours, whether the timeline could be drawn by the WebGL2 shader, Safari 15.4 CSS, density, font licences and completeness. A neutral reviewer then wrote the comparison below.

They were checked only in headless Chromium, with the timeline imitated in Canvas 2D. None has been seen in WebView2 or WKWebView, or drawn by the real shader. The pages load their fonts from Google Fonts, so they need a network connection. The app will bundle the font files instead.

Each page has a skin switcher at its top, also reachable as `#skin-<id>` on its URL. Every skin is a token swap only: a block `:root[data-skin="<id>"]` that changes token values, with no selectors of its own. An independent audit (2026-12-21) switched every page through every skin, compared what the browser drew, sampled the timeline sketch's pixels and recomputed contrast; the designers fixed what leaked. Signal's page also has four playhead tops to switch between (B, a tab on the ruler's bottom edge, is its default) and Console's loading animation in its own style. Block's playhead no longer draws over the gain readout.

The pages are an exploration, not product code, and are kept as they were judged.

## The choice

**Chad chose Signal on 2026-12-21**, with playhead top **B**, the tab flush with the ruler's bottom edge ([ADR-0028](../adr/0028-design-system-signal.md)). [`signal.html`](directions/signal.html) is the specification for design system v0. What was built from it:

- **Tokens and themes** are typed TypeScript in [`packages/design`](../../packages/design) (`@collabgod/design`): Ink, Velvet and Daylight, with Signal's values verbatim, which a test reads from the page. The build writes Ink as `theme.css`, and the timeline draws from a palette made from the same theme.
- **One theme ships: Signal Ink.** Velvet and Daylight are data for the gallery and the tests, which prove that the whole token set swaps at run time. A skin a person can choose is idea #106, parked.
- **Fonts:** Manrope and JetBrains Mono are bundled with the app, not loaded from Google Fonts ([ADR-0029](../adr/0029-bundled-fonts.md)).
- **Presence colours** follow the rule prototyped on Signal's page, below: each theme derives what it draws from the one colour the session stores ([ADR-0030](../adr/0030-presence-colours-per-theme.md)). Nothing draws presence until Phase 2.
- **Safari 15.0, not 15.4, is the floor.** The pages were checked against 15.4, but macOS 12.0 ships 15.0's WebKit. The product's focus ring falls back to `:focus` and its dialog is styled without the browser's own `<dialog>` styles.
- **Left for later**, because the session has no data for it yet: HTML track headers with mute, solo and meters, the room dock, avatars, the record button, the playhead's level glow, presence, muted clips and arriving samples.
- **Live examples** are the gallery in [`packages/interface/gallery`](../../packages/interface/gallery), which draws the real components and the real timeline in all three themes.

---

# Four directions for #33: a side-by-side for Chad

All four pages meet the hard rules on paper. Every value is a token on `:root`, presence colour is passed in, nothing in the CSS needs more than Safari 15.4 (no `color-mix()`, `:has()`, container queries or nesting), the fonts are OFL, the timeline uses only flat fills, SDFs, gradients and an exponential glow, and reduced motion is handled. The real differences are in feel, density, how loud colour is, and how much per-pixel work the shader takes on.

Three limits apply to all four:
- They were checked only in headless Chromium. None was seen in WebView2 or WKWebView.
- None was run through a real WebGL2 shader. Each timeline is a Canvas 2D imitation.
- Three of the four (Signal, Draft, Block) make track headers HTML, where `palette.ts` draws them on the GPU today. Draft points this out and says it needs an ADR, which is true for the others too. Console keeps the current split: the canvas draws the header fills and meters, and HTML sits on top.

## Console

**What it feels like:** warm graphite and one amber signal colour. It reads like the display on studio hardware: engraved condensed caps for labels, mono readouts in recessed wells with dim leading zeros, and 1 px hairlines instead of shadows. It is the densest of the four: 64 px tracks show all 8 tracks plus a 96 px inspector at 1280 × 760.

**Strengths:**
- The transport is the most worked-out component in any of the four. It has three collapse steps driven by breakpoint tokens and a ResizeObserver, and a 960 × 600 minimum window.
- The current architecture survives: the canvas underlay with HTML over it, and live numbers kept as HTML out of the label texture.
- Presence is carried by shape: chips with an underline, a 2 px outline, a name tag and dashed remote playheads.
- Every playhead line has keylines on both sides, so it stays readable over any waveform.

**Costs and risks:**
- It is the least distinctive. The designer says so: warm graphite with amber is the stock dark pro-audio look and close to Bitwig and Ableton at thumbnail size.
- Track 4 (ochre) sits near the amber, and Theo's lavender sits near the Pad track's periwinkle.
- Presence against tracks under protan and deutan simulation is about 8.6 to 9.0. That is fine, but it is not where the designer was aiming.
- Fonts:
  - Plex Sans, Sans Condensed and Mono make six WOFF2 files, about 140 KB. The designer counts them as one superfamily, but Sans Condensed is technically a third family, at the edge of "two plus a mono".
  - IBM Plex's licence names "Plex" as a Reserved Font Name. That matters if the bundle subsets or renames the files.
  - Condensed type at 11 px still has to be checked at 1× and 1.25× scale in WebView2.
- The light theme is described in words only, and amber text fails on light surfaces.
- UX-3 effects are quiet and cheap: a level-driven playhead glow, a join sweep across the ruler, and peaks filling in from the left.

**Suits:** someone who wants a trustworthy pro tool now and puts density and familiarity ahead of a look of its own.

## Signal

**What it feels like:** an ink-black room with greyscale chrome, where the only vivid colours are the people (full-chroma presence colours with a soft halo even at rest) and the sound. Yellow marks your own selection. The page is built around a "room" dock with members, arriving samples and an activity log. It is calm and modern, closer to a multiplayer design tool than to studio hardware.

**Strengths:**
- It shows multi-person presence most strongly. People are the concept, not a feature added on top.
- It is the best match for UX-3: its rule is "light means a person or an event" (join ripple, upload edge flash, level-driven playhead glow and arcs).
- It has the simplest font bundle: Manrope and JetBrains Mono, two files.
- Its colour-blindness search scores the colours as they are drawn, and it proposes rules for checking a colour a member picks.

**Costs and risks:**
- The halos are always on. Each one needs a quad grown by the glow radius and an exponential term per pixel. ADR-0021 already found that per-pixel work is half of the Mac's page time, and the designer flags that #171 has to measure this on the Intel Mac. It is the hardest of the four to draw cheaply.
- The surface steps are very flat: background to lanes 1.03:1 and lanes to headers 1.07:1. Lanes and headers may merge on a cheap laptop panel in a bright room.
- Neon cyan and pink can bloom on poor panels.
- Theo's pink is visibly related to the orchid Keys track and the raspberry Pad stripe in the hero.
- Worst tritan pairs are 4.7 and 5.6.
- Halos at rest weaken the "light only when something happens" rule: event effects have to beat a glow that is already there.
- 72 px tracks show 6 tracks with the dock open.
- The light theme is described in words only, and halos and neon mean little on a light background.

**Suits:** you if the product's identity is "you are in a room with other people" and you accept a GPU budget risk to get it.

## Draft

**What it feels like:** a typeset page. It uses neutral greys, 1 px rules instead of boxes, and low-tint clips where the waveform carries the track colour. One vermilion accent marks the present moment, and the type does the hierarchy: Instrument Sans for the interface, JetBrains Mono for every number, and Instrument Serif only for the project name and dialog titles. It is the quietest of the four to sit in front of for hours.

**Strengths:**
- It is distinctive in a way the others are not: it gets its character from typography and rules, not from colour.
- It is GPU-cheap. Clips are a tint, an edge and a top rule. Fades, hatching and dashes branch on per-instance flags, so plain clips pay nothing, and a second pass draws marks for only a few clips.
- It has the strongest colour-vision numbers of the four: protan 11.0, deutan 10.8, tritan 7.6.
- The light skin is actually drawn, with contrast computed live from the tokens.
- Notices put state in shape and word (dot, triangle, square, plus the kind in words), which carries over to any direction.
- Density is good: 64 px tracks, 7 visible, and a 44 px compact mode.

**Costs and risks:**
- Vermilion is overloaded: it is the playhead, unsaved, focus and danger. The designer leaves this to you and draws Option B (a paper-coloured focus ring) next to the current one.
- Theo's pink-red tag sits near the vermilion family.
- Clip fill against the lane is about 1.2:1, so clip extents depend on a thin edge.
- Presence is the lightest of the four: name flags, dots in the headers and outlines. Ana's cyan outline is close to the Bass track's blue in the hero.
- UX-3 is a "pen stroke": one line travels once and stops. It is tasteful, but may feel thin for "visual effects respond".
- A serif in a DAW is a matter of taste. It is easy to drop to Instrument Sans 600 for the project name.

**Suits:** someone who wants a look of its own built on restraint and long-session comfort, and treats effects as accents.

## Block

**What it feels like:**
- Clips are solid blocks of saturated colour with the waveform cut into them in opaque ink.
- Expanded heavy type (Archivo, with a width axis) and big radii.
- Yellow means playing or on.
- A muted clip goes hollow.
- It reads like a poster from across the room. It is playful and confident, the most "fun" of the four, and also the loudest.

**Strengths:**
- It is the most distinctive at a glance.
- State changes shape before it changes colour (fill means on, outline means off).
- Clip names always sit at 5:1 or better on a band that fades and waveforms never enter.
- Every line that crosses a clip has an ink casing.
- It has the most complete light skin: the whole page and the components are drawn in it.
- Presence colour validation is specified: the picker refuses colours that cannot reach 4.5:1 for text or 3:1 on a lane, and passes `--on-presence` in with the colour.
- Presence is drawn as an ink-cased ring inside the clip plus a tab, which stays clear of your own selection.

**Costs and risks:**
- The designer admits that a 40-track session becomes a wall of colour. That is the biggest legibility risk over a long session in any of the four.
- It is the least dense: 72 px tracks, a 46 px transport and a 160 px dock show 6 tracks at 1280 × 760 and about 7 at 1440 × 900.
- Lime against the loop yellow is weak under deuteranopia (3.6).
- In the hero, the playhead draws over the gain readout plate ("+2 5 dB"), a draw-order bug to fix.
- Some of the GPU work is heavier:
  - The dashed missing-clip edge needs a position along the perimeter, including the quarter-circle corners.
  - The live gain number uses a new digit atlas in the label texture, where Console and Draft use an HTML overlay.
- Fonts: the width axis cannot be used in canvas labels in WKWebView (no `ctx.fontStretch`). Archivo's Reserved Font Name was not checked, and the variable file is about 200 KB.
- Coloured clips with dark waveforms are also how Ableton draws clips, so part of what makes it distinctive is shared.
- UX-3 fits well and is cheap: a join wipe, a scrolling transfer hatch and a beat kick on the playhead.

**Suits:** you if the product should feel like a creative toy as much as a pro tool, for producers who live in a few large blocks rather than dozens of small clips.

## Scores (1 = weak, 5 = strong)

| | Console | Signal | Draft | Block |
|---|---|---|---|---|
| Distinctiveness | 2 | 3 | 4 | 4 |
| Legibility over long sessions | 4 | 3 | 4 | 2 |
| Carries multi-person presence | 4 | 5 | 3 | 4 |
| Fits a pro DAW's density | 5 | 3 | 4 | 2 |
| GPU simplicity | 4 | 2 | 4 | 3 |
| Room to grow (light theme, skins) | 3 | 2 | 4 | 5 |

These are judgement calls from the pages and screenshots, not measurements. No row has been checked on a real display or in a real shader.

## Things you could mix

**These carry over cleanly:**
- **Console's transport onto any palette.** The readout wells, the dim leading zeros (one token turns them off), and above all the collapse steps driven by breakpoint tokens and a ResizeObserver. Nothing in it depends on amber.
- **"Changing numbers are HTML, never label-texture entries"** (Console and Draft). Use this everywhere, in place of Signal's digit strip and Block's digit atlas. It keeps ADR-0021's label texture stable.
- **Signal's room dock** (members, arriving samples, activity log). Draft and Block already have similar panels, so the layout and copy carry over directly.
- **Presence colour checks.** Use Block's picker rules (text colour passed in as `--on-presence`, at least 3:1 on a lane) together with Signal's distance limits against selection, playhead and track colours. Either works with any palette.
- **Block's clip name band**, which fades and waveforms never enter. It is one clipping term in any clip shader and fixes label legibility in all four.
- **A casing on every line that crosses a clip.** Console's keylines, Block's casings and Draft's halo band are the same idea. Pick one implementation.
- **A neutral focus ring.** Signal and Block use a light ring with a dark gap, and Draft offers it as Option B. It frees the accent for "live" or "now" in any direction, including Console's amber.
- **Draft's notices** (dot, triangle or square, plus the kind in words). They carry over unchanged.
- **Hit-zone tokens** (`--hit-handle` and `--hit-edge`, about 16 to 20 px and 8 px). Console, Draft and Block each propose them. They are independent of the look and replace the 6 and 10 px literals in `editing.ts`.
- **Level-driven playhead glow.** Console, Signal and Draft use the same `u_level` uniform, and Block's beat kick is a variant of it. These effects can be swapped without touching the palette.
- **Fonts.** Three of the four use JetBrains Mono for numbers, so the mono is effectively settled. Manrope or Instrument Sans could replace Plex in Console, at a smaller bundle and with no Reserved Font Name question.
- **Draft's low-tint clips with Console's chrome.** This is the most direct way to move Console away from the Bitwig and Ableton look while keeping its density and transport.

**These do not mix well:**
- **Signal's resting halos on Block's saturated fills.** Both use loud colour, so neither reads.
- **Draft's single-accent rule with Console's amber.** Both claim to be "the one accent", so pick one.
- **Block's expanded Archivo with Console's condensed labels.** They are opposite ways of controlling width, and the expanded type cannot reach the canvas on macOS anyway.
- **Block's light skin on Signal.** Without the dark room, Signal's concept loses its meaning.

---

## What the skins showed

**Console** (Graphite, Phosphor, Daylight). Both new skins still look like Console: the wells, engraved caps, keylines and hatching all carry over. Phosphor is a real change of room. It is cool blue-black with a green signal, and its LED-ladder meters suit the hardware feel. Daylight is a convincing light chassis, but it is the heaviest of the light skins. The black readout glass in the toolbar and the dark meter bars in the track headers stand out a lot against paper-grey, and its track colours come out muted and brownish. To make the skins work, the token set gained a signal-as-small-mark token (`--color-accent-mark`), four well-edge tokens, transition tokens for the join ring (WebKit can't use `var()` inside `@keyframes`), and tokens for the sketch's leftover numbers.

**Signal** (Ink, Velvet, Daylight). The mechanism is clean: nothing drifts after a switch, and each member's colour really comes from the element. Velvet is too close to Ink to show much. In the hero shot it reads as Ink with a plum tint, because the people and track colours are unchanged. Daylight came out credible and calm. With no glow, people show up as thick rings, tinted bands and ink-cased tags, the playhead is ink, and selection is amber. The cost to the concept is real. "Only the people and the sound are lit" doesn't survive on paper: people stand out by shape more than by light. Its track colours also had to be re-picked for paper (Drums becomes a vivid blue, Keys a violet), so a project looks different in Daylight than in Ink. The playhead top is now **B, the Tab**: a small rounded tab flush with the ruler's bottom edge, cased on three sides, with no level arcs. Other people's flags sit at the ruler's top, so yours is never mistaken for theirs. This is the restrained answer to "cheesy at the top". Options A, C and D stay on the page for comparison.

**Draft** (Draft, Galley, Blueline). Draft stretched the most easily, because its identity is hairlines and type rather than colour. Galley needed one grey and four presence colours changed, and Draft itself was pixel-identical to before. Blueline is a real departure: blue-black stock with a magenta mark. It also forced focus, danger and "now" apart, with a new highlighter-yellow focus colour. Its track colours, though, are mostly Draft's. Galley's re-searched track colours pass every check but don't look like their names: the "ochre" is a dark brown-gold, the "lime" is sage and the "lilac" a deep violet. The presence colour-vision floors (7) were set by the designer, lower than the track floors, so that the default skin passes. Both points want Chad's eye.

**Block** (Ink, Paper, Loam). The blocks don't depend on the ground. Paper's hero is almost identical to Ink's except for the background, which is the strongest evidence of stretch on any page. Loam is a genuine change of palette, with muted earth blocks and a brass signal, and it is still clearly Block. It also confirms the wall-of-colour trade-off: members' colours now stand out more than the clips. Paper was the weak skin before fixes (yellow numbers at 1.2:1, a white casing that did nothing on paper). It needed `--color-accent-mark`, `--color-danger-text` and ink casings everywhere. Loam still has open colour-blind nits. Under deuteranopia a track and the default cyan member are 3.0 apart, and under tritanopia a member and danger are 3.2 apart. They can't be fixed per skin, because a member's default colour should be the same whatever skin each person uses.

**One thing across all four.** Console's Phosphor and Signal's Daylight change the default presence colours per skin. Block argues they must not, because two people on different skins would see each other in different colours. Chad should decide which rule holds before a direction is picked.

### Room to grow: light theme, skins (revised)

| Direction | Was | Now | Why |
| --- | --- | --- | --- |
| Console | 3 | **4** | Three skins, including a working light one, from a few new tokens. Daylight's dark glass and meters are heavy on paper and need a design call. |
| Signal | 2 | **3** | The tokens are complete and Daylight works, but only by giving up the glowing-people idea, and Velvet barely moved. |
| Draft | 4 | **4** | The easiest to reskin, since hairlines and type carry it. Galley's track colours and the lowered presence floors still need review. |
| Block | 5 | **5** | The blocks hold on any ground, and Loam recolours them convincingly. Shared presence colours limit future skins (Loam's colour-blind nits). |

## Presence colours across skins: a prototype on Signal

The question: does a member's colour stay the same in every skin? The session stores one `#rrggbb` per member, shared with everyone (`docs/project-format.md`), and two people may use different skins. A single fixed colour fights at least one skin. Separate palettes per skin, as Console's Phosphor and Signal's first Daylight had, make one person different colours to different people.

Prototyped on `signal.html` (section 6, "One colour, three rooms", 2026-12-21): each skin derives what it draws from the stored colour. It keeps the colour's OKLCH hue, takes lightness and chroma from the skin's tokens, reduces chroma at constant lightness and hue until sRGB can show it, and moves lightness until the colour meets the skin's contrast floor on lanes and clips. The text colour on a tag is whichever of two tokens reads better. The project file does not change. An independent audit checked the page's colour maths against culori 4.0.1 on the page's colours and 200 random ones, and found no difference beyond rounding.

What it showed:

- Theo's stored pink is pink on Ink and Velvet and magenta on Daylight. He reads as the same person in all three.
- Holding contrast in three skins turns Signal's people from full neon into bright pastels on Ink.
- Five default colours fit all three skins with every pair distinct, colour-blind simulation included. Warm hues land on danger or the selection colour, so there is no sixth.
- People's colours overlap track colours in every skin. Shape (ring, tag, outline, halo) carries the difference.
- A grey has no hue and is drawn at a fixed violet, which a deutan cannot tell from the blue default.
- Colours with a similar hue but different lightness, such as navy and sky, collapse. A picker would need stored hues at least 40° apart plus a ΔE check in each skin.

This was a candidate rule when it was prototyped. It is now proposed in [ADR-0030](../adr/0030-presence-colours-per-theme.md), with the derivation in `packages/design/src/presence.ts` and golden values that every web view is checked against.
