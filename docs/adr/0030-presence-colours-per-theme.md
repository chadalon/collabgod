# ADR-0030: Presence colours derived per theme

- **Status:** Proposed
- **Date:** 2026-12-22
- **Deciders:** Chad

## Context

Each member has one colour, stored in the session as `#rrggbb` and shared with everyone (`docs/project-format.md`). It is how other people know them: their playhead, their selection, their pointer and their tag (Phase 2). Today the page gives a new member the first of eight colours no other member has (`MEMBER_COLOURS` in `packages/interface/src/project.ts`), and a hash colour past eight.

A theme decides what that colour sits on. One fixed colour cannot meet a contrast floor on Signal Ink's near-black lanes and on Daylight's paper. A palette per theme, as the first Daylight and Console's Phosphor had, makes one person a different colour to each person who uses another theme, and the session's colour would no longer say what anyone sees. The direction pages disagreed on this, and `docs/design/README.md` left it to Chad.

Signal's page prototyped a third rule on 2026-12-21, "One colour, three rooms": each theme derives what it draws from the stored colour. An independent audit checked its colour maths against culori 4.0.1. The app ships one theme (ADR-0028), but the `Theme` shape has to say now what a theme gives for presence. The derivation runs in JavaScriptCore on macOS and V8 on Windows, and two machines must draw the same member in the same colour.

## Decision

1. **The stored colour is the member's identity, and never changes with the theme.** The project file does not change.
2. **Each theme derives what it draws from it**, with `derivePresence(storedHex, theme)` in `@collabgod/design` and the theme's `presence` values: keep the stored colour's OKLCH hue; start at the lightness where that hue is most vivid in sRGB, clamped into the theme's band; ask for the theme's chroma and lower it, at the same lightness and hue, until sRGB can show it; then step lightness, up on a dark theme and down on a light one, until the colour meets the theme's contrast floor on both lanes and on every track's clip body. Text on it is whichever of the theme's two on-presence colours reads better, and must reach 4.5:1.
3. **A colour with no hue keeps none.** A grey, black or white is drawn at the theme's neutral hue, and a colour with only a little hue is turned part way toward it, so two stored colours a hair apart are never two different people.
4. **Five default stored colours**, `presenceDefaults`: cyan, pink, mint, orange and blue, 40° of hue or more apart. Five is the most that pass every check in Ink, Velvet and Daylight.
5. **Every machine derives the same colours.** `presenceGolden.ts` holds the exact result for twelve stored colours in each theme. The design package's tests check it in Node, and the self-check (`--bridge-check`) checks it in WKWebView, WebView2 and WebKitGTK.
6. **Nothing in the app draws presence yet**, and `MEMBER_COLOURS` stays as it is. Changing the defaults and adding a colour picker's rules belong to the phase that draws presence (Phase 2) and to choosing a colour on first run (#70).

## Alternatives considered

- **One fixed colour in every theme.** Block argued for it: a person is the same colour to everyone. But a colour that reads on near-black lanes is too light for paper, so either the floors drop or the colours become a narrow set that suits no theme well.
- **A palette per theme, chosen by the member's place in the list.** Each theme picks colours that suit it. One person is then a different colour to each person using another theme, and the stored colour stops meaning anything.
- **A colour per theme stored in the session.** A format change that grows with every theme, and someone has to choose every colour for every theme.
- **Relative colours or `oklch()` in CSS.** Not in Safari 15.0's WebKit, and the shader needs numbers anyway.

## Consequences

- On Ink, people are bright pastels, not Signal's first full neon: holding 6:1 on the lanes and every clip body takes the chroma down.
- Changing a track colour, `alpha.clipBody`, `colour.surface1` or a lane colour changes every member's derived colour. `presenceGolden.ts` has to be updated with the reason, and every web view is held to it.
- A grey is drawn at the neutral hue, a violet, which a deutan cannot tell from the blue default. Stored colours with the same hue and different lightness, such as navy and sky, come out the same. A picker must keep stored hues at least `presence.hGap` (40°) apart and check the derived colours' difference (`checkDe` 12, `checkDeCvd` 6 under colour-vision simulation) in every theme.
- Warm hues land on the danger or selection colour in some theme, which is why there is no sixth default. `MEMBER_COLOURS` has eight, including a yellow and a red near those two; it has to change before presence is drawn.
- Members' colours overlap track colours in every theme. Shape (ring, tag, outline) carries the difference, and the presence design in Phase 2 has to keep that.
- Deriving a colour takes at most 61 steps of colour maths: done once per member when the theme or the member list changes, never per frame.

## How we will know

The self-check's golden step passes in all three web views on every CI run that touches the page or the design package; a difference there means JavaScriptCore and V8 disagree, and the rounding has to change. In Phase 2, two people on Windows and macOS see each other's playheads and selections: if a member cannot be told from a track, from another member or from the selection colour, the floors in the theme's `presence` values move, with the golden values worked out again. If skins (#106) are ever taken up, each new theme gets its own golden values, and two people on different themes check that each still reads as the same person.
