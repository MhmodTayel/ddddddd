# ADR-0018 — Configurable waiting-room layouts (theme, drag-and-drop blocks, HTML templates)
**Status:** Accepted (your requirement, 2026-12-20) · **Date:** 2026-12-20

## Context
You asked for the waiting-room UI to be **configurable from the Flowgate admin dashboard, as Queue-it does it**, in two ways: uploading an HTML template, or building the page with **drag-and-drop components**, uploading a logo and a background image, and writing the texts.

What Queue-it does:

| Fact | Evidence | Status |
|---|---|---|
| Custom themes are uploaded as a ZIP of **CSS, HTML (in iframes) and JavaScript**; pages are Pre-queue, Queue, Post-queue and Error; 50+ languages | Queue-it developer docs, "custom waiting room themes" (research/02 §2.4) | CONFIRMED-DOC |
| An AI theme generator was added in 2026 | Same source | CONFIRMED-DOC |
| The queue engine is a separate deployable from the presentation ("custom theme") layer | Queue-it engineering talk (research/04, P3) | CONFIRMED-DOC |
| Theme assets are deployed automatically to the CloudFront CDN; theme data is stored in PostgreSQL with 30-day point-in-time recovery | Queue-it HA white paper (research/04, R4 #13) | CONFIRMED-DOC |
| A layout is chosen per integration action (`l=` / `LayoutName`) from a room's allowed layouts (`CustomLayout`, `AllowedCustomLayouts`) | Connector source, room config fields (research/01, research/02) | CONFIRMED-CODE |
| A visual drag-and-drop theme editor in Queue-it's GO platform | Not found in our sources | **UNVERIFIED**: we do not claim Queue-it has one |

## Decision
A room's look is a **`LayoutDoc`**: a versioned JSON document, immutable once published. Contract: `packages/protocol/src/layout.ts`.

The admin console offers three authoring modes, and all of them produce the same document:

1. **Theme mode** (the default; most rooms). The Flowgate layout from doc 45, plus:
   - brand tokens: accent and surface colours for light and dark, corner radius, and a font from an allowlist;
   - a logo (light and dark), favicon and background image (fit, position, overlay and blur);
   - **copy overrides** for every visible text, in Arabic and English, with typed placeholders (`{usersAhead}`, `{eta}`, …).
2. **Blocks mode** (drag and drop). Header / main / aside / footer regions built from an **allowlisted block set**:
   - logo, heading, text (restricted Markdown), image, notice, countdown, FAQ, link button, logo strip, divider, spacer;
   - the locked **queue-status** block, which is required exactly once.

   Each block can be limited to particular queue states (for example, a FAQ only while waiting). The queue page renders blocks with HeroUI components, so accessibility, RTL and dark mode keep working. The builder uses React Aria drag and drop, which HeroUI is built on, so it also works by keyboard.
3. **HTML template mode** (upload). An HTML fragment for each locale plus one CSS file. The admin API **sanitizes it server-side**:
   - Tags and attributes come from an allowlist. These are removed: `<script>`, `<iframe>`, `<form>`, `<style>`, `on*` handlers, `style` attributes, and `javascript:` / `data:` URLs.
   - CSS is scoped under `.fg-custom`, with no `@import` and with `url()` limited to the assets origin.
   - Live widgets are placed with `<flowgate-slot name="queue-status|countdown|notice|language-switch|leave-button|queue-id">`. `queue-status` is required.
   - Copy is inserted with `{{copy.<key>}}`.

**Deliberate difference from Queue-it: no customer JavaScript.** The queue page holds the visitor's ticket and drives admission on `queue.tazkarti.com`. Customer JavaScript would allow ticket theft, fake "your turn" screens and phishing on our own domain, and would break the strict CSP (doc 50). Queue-it isolates customer JavaScript in iframes on its own domains. We get the same flexibility with slots and blocks, without running anyone's code. If tracking pixels are needed later, they will be first-party events configured in the admin API, not scripts.

### Publication and delivery (control plane only, never the hot path)
- **Draft → validate → preview → publish.** Validation covers:
  - the JSON schema;
  - the `LAYOUT_LIMITS` sizes;
  - sanitization;
  - that the required slot or block is present;
  - URL allowlists;
  - WCAG contrast between foreground and background and the accent: a warning, and a publish blocker below 3:1.
- **Assets:**
  - Uploads go to MinIO. The admin API checks content-sniffed MIME types, strips EXIF and re-encodes images to WebP/AVIF within size and pixel limits.
  - SVG is accepted for logos only, after sanitization; otherwise it is rasterized.
  - Files are content-addressed (`/{sha256}.{ext}`), served from a separate assets hostname through Cloudflare with `Cache-Control: immutable`.
- **Published layouts** are written to `layouts/{layoutId}/{version}.json` on the same origin (immutable, cached for a long time) and recorded in PostgreSQL with a hash and the publishing user.
- **Room binding:** `room.layout_id` and `room.allowed_layout_ids` (the equivalent of Queue-it's `AllowedCustomLayouts`). An integration action may pick an allowed layout.
- **Signalling the change:** the controller copies the bound version into the signed state document as `layoutRef = "{layoutId}@{version}"`. A publish or rollback during a live room reaches every visitor within one poll. It costs no extra Redis round trip and needs no cache purge, because the new version has a new URL.
- **Preview:** the admin console shows the real queue page in an iframe with `?preview=1&mock=1&state=<state>`. It sends the draft `LayoutDoc` by `postMessage`, and only the configured admin origin is accepted. The preview therefore matches production exactly.
- **Safety:**
  - If a layout is missing or invalid, or the queue status cannot be rendered, the queue page falls back to the built-in default layout. **The queue itself never depends on a layout loading.**
  - The last good layout is cached in `localStorage`.
- **Governance:**
  - New roles: layout editor and layout publisher.
  - Every publish and rollback is audited.
  - HTML-mode templates need a second approver (the "four-eyes" rule) before their first publish.

## Consequences
- **Positive:** marketing teams can brand each event without engineers; one renderer means native, preview and production stay consistent; no customer code runs on the queue page.
- **Negative:**
  - The block renderer and the Markdown/HTML handling add size to the queue page. Rarely used blocks are lazy-loaded, and the measured size is tracked against the doc 45 §8 budget.
  - HTML templates written for Queue-it need porting: their JavaScript must be removed, and their dynamic parts become slots.
  - The admin builder is a real piece of UI work (phase 2).
- **Native apps (ADR-0016):** native screens apply the theme tokens, branding and copy overrides. Blocks mode maps one-to-one onto native components. HTML mode is web only: native apps fall back to theme mode for those rooms. This is stated in the builder UI.

## Alternatives considered
| Alternative | Why not |
|---|---|
| Queue-it-style ZIP with JavaScript in iframes | Breaks strict CSP and the queue-page trust model; customer code would need sandboxed domains and reviews |
| A generic third-party page builder (GrapesJS, Builder.io) | Produces arbitrary HTML/CSS and is heavy for a 2M-visitor page; hard to keep slots, RTL and accessibility guaranteed |
| Theme tokens only | Does not meet the requirement (drag and drop, HTML upload) |
| Rendering templates server-side per request | Puts the control plane on the hot path; static JSON on the CDN is cheaper and survives an origin outage |
