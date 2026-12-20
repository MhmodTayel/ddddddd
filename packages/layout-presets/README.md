# @flowgate/layout-presets

Eight original, ready-made waiting-room themes for the FlowGate admin console (ADR-0018, review log Round 6).
They are **not** copies of any other vendor's themes: layouts, artwork and text are original.

`PRESETS` is `{ id, name, description, tags, mode, doc, thumbnail }[]`; each `doc` is a valid, publishable `LayoutDoc`.

| id            | mode                  | use                                     |
| ------------- | --------------------- | --------------------------------------- |
| classic       | theme                 | FlowGate default, light/dark            |
| stadium-night | theme                 | sports, dark, floodlit background       |
| concert       | blocks                | concerts, vivid gradient, hero + FAQ    |
| minimal       | theme                 | white, logo only                        |
| hero-banner   | blocks                | banner image, status, notice, FAQ       |
| info-sidebar  | blocks (`main-aside`) | how it works + rules + FAQ in the aside |
| partners      | blocks                | sponsor logo strip + link button        |
| html-starter  | html                  | commented template using every slot     |

Assets (`assets/*.webp`) are generated from `scripts/svg.mjs` (`pnpm assets`),
then `src/assets/manifest.json` records sha256 and size. Asset URLs point at `PRESET_ASSET_BASE`;
the admin console copies the files into the customer's asset library and rewrites them with
`withAssetOrigin`. `pnpm gallery` (needs `pnpm --filter @flowgate/queue-page build`) writes the
screenshots, the thumbnails (`assets/thumbnails`) and `screenshots/gallery.png`.
