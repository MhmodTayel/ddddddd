# ADR-0017 — UI stack: HeroUI v3 (web) and HeroUI Native (mobile); product name Flowgate
**Status:** Accepted (your decision, 2026-12-20) · **Date:** 2026-12-20

## Context
- You named the product **Flowgate** (flow + gate; first proposed as "Gatra") and asked for **HeroUI**, following the HeroUI docs for every component, with a clean UI/UX and a few very simple animations.
- Flowgate has three user interfaces:
  1. the **queue page**: a static SPA served by Cloudflare to up to 2M visitors (AR/EN, RTL);
  2. the **admin console**: a few operators, data-dense;
  3. the **native queue screens** inside the Tazkarti apps (ADR-0016).

## What the official docs say (checked 2026-12-20)
Source: the HeroUI docs in the `heroui-inc/heroui` repository (`apps/docs/content/docs/en`, commit `d2fc264`, 18 Dec 2026). npm `@heroui/react` latest is `3.2.9`.

| Fact | Evidence |
|---|---|
| HeroUI v3 needs **React 19+ and Tailwind CSS v4**; install `@heroui/react` + `@heroui/styles`; `@import "@heroui/styles"` right after `@import "tailwindcss"`; **no Provider needed** | react/getting-started/quick-start; npm peerDependencies (react ≥ 19, tailwindcss ≥ 4, react-aria-components) |
| Built on **React Aria Components**: WCAG 2.1 AA, keyboard and screen-reader support | design-principles §2 |
| **Compound components** (`Card.Header`, `ProgressBar.Fill`, `Table.Content` …) and semantic variants (`primary` / `secondary` / `tertiary` / `danger`) | design-principles §1, §3 |
| Animations: CSS transitions driven by data attributes (`data-entering`, `data-pressed` …); Framer Motion optional; **reduced motion respected automatically** (`motion-reduce:` and `data-reduce-motion`) | react/getting-started/animation |
| Theming with CSS variables (`--accent`, `--background`, `--success` …, OKLCH), light/dark via `class="dark"` / `data-theme` | theming, colors |
| Locale and RTL via React Aria's **`I18nProvider`** plus `dir` on `<html>` | frameworks (locale setup); date components |
| **Vite** template: `npx heroui-cli@latest init -t vite` | frameworks |
| **`Navbar` was removed in v3**: build navigation from native HTML + Tailwind | migration/navbar |
| **HeroUI Native** (React Native / Expo, Uniwind + Tailwind, Reanimated animations, `HeroUINativeProvider`) exists. It has Card, Chip, Alert, Toast, Dialog, Bottom sheet, Skeleton, Spinner, Button … but **no ProgressBar / ProgressCircle** | native/getting-started; native/components listing |

## Decision
1. **Web (queue page and admin console): HeroUI v3** (`@heroui/react` + `@heroui/styles`) on **React 19 + Tailwind CSS v4 + Vite**, TypeScript.
   - Every component is used as the docs show (compound API, semantic variants).
   - We do not restyle components outside the theme variables and documented `className` hooks.
   - Navigation (admin sidebar, queue top bar) is plain HTML + Tailwind, as the v3 migration guide prescribes.
2. **Theme "Flowgate":** indigo accent for the gate (`--accent: oklch(0.52 0.2 272)` light / `oklch(0.7 0.15 272)` dark), HeroUI `--success` green for "go / admitted", `--radius: 0.75rem`. Light and dark. Fonts: Inter (Latin) and IBM Plex Sans Arabic (Arabic), self-hosted.
3. **i18n:** `I18nProvider locale="ar-EG" | "en"` plus `<html dir>`. Arabic-Indic digits come from the locale formatter in Arabic. Every layout uses logical properties (`ms-`, `me-`, `border-e`).
4. **Animations:** **CSS only** (Tailwind + HeroUI built-ins), with **no Framer Motion** on the queue page. Seven simple motions are defined in doc 45 §5; all are disabled under reduced motion.
5. **Native apps:** **HeroUI Native**, if the apps are built with React Native / Expo (to confirm with the app teams). The queue ring is a small custom component: an SVG arc animated with Reanimated and styled with HeroUI Native theme tokens, because HeroUI Native has no ProgressCircle. If the apps are not React Native, the same design tokens and screens (doc 45) are implemented natively.
6. **Performance budget for the queue page** (2M concurrent loads from Cloudflare): **≤ 150 KB gzip JS and ≤ 30 KB gzip CSS** for the first screen, enforced in CI.
   - The unoptimised design mockup bundle (all four screens in one file) measured **191 KB gzip JS + 42 KB gzip CSS**. The largest parts were react-dom 205 KB and react-aria 187 KB minified.
   - Phase 1 therefore code-splits the admin console away from the queue page, imports components individually, and verifies the budget. If it cannot be met, the queue page shell is prerendered to static HTML and hydrated.

## Alternatives considered
| Option | Why not chosen |
|---|---|
| HeroUI v2 | Superseded by v3; React 18 / Framer Motion based; you asked to follow the current docs |
| Plain Tailwind + headless library | More custom work; you chose HeroUI |
| Framer Motion for animations | Extra JS on the queue page; HeroUI's CSS states cover the simple motions you asked for |

## Consequences
- **+** Accessible (React Aria), consistent, themeable, one design language for web and mobile.
- **+** The admin console benefits most: Table, Tabs, Slider, Switch, Meter, Toast, AlertDialog and DatePicker come ready-made.
- **−** React + React Aria weight on the queue page; the budget above must be met.
- **−** v3 has no Navbar and HeroUI Native has no progress components, so there are two small custom pieces (documented).
- **−** HeroUI v3 is young (3.0.0 released March 2026; 3.2.9 on 8 Dec 2026, per its release notes). Pin exact versions; upgrade deliberately.

## Mockups
Rendered with the real `@heroui/react@3.2.9` components: see doc 45 and `ui/mockups/`. These are design artefacts, not production code.
