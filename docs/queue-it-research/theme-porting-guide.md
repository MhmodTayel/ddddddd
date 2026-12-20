# Porting a waiting-room theme from Queue-it to FlowGate

**Audience:** Tazkarti designers and operators who own a waiting-room theme that runs on Queue-it today and want the same look in FlowGate (Layouts phase 2, [doc 80](80-implementation-roadmap.md); decision record [ADR-0018](adr/ADR-0018-configurable-waiting-room-layouts.md); review log round 6 in [doc 90](90-review-log.md)).
**Status of this guide:** every FlowGate statement below was checked against the code in this repository (`packages/protocol/src/layout.ts`, `packages/layout-service`, `packages/layout-presets`, `apps/admin`, `services/admin-api`). Nothing here was tried on a real Queue-it theme or on a deployed FlowGate: **walk through it once in a staging environment before you rely on it**. Where I could not check something it is marked **[UNVERIFIED]**.

## Legal note: read this first

- **Port only what Tazkarti owns or has the right to use**: your own brand colours, logos, photographs, copy, and the HTML/CSS your own team wrote.
- **Do not copy Queue-it's own templates, stylesheets, scripts, images, icons, fonts or text.** They belong to Queue-it (or its licensors) and are covered by your contract and by copyright. The FlowGate design decision (review log, round 6) is explicit: FlowGate does not copy Queue-it themes or assets, and ships eight original presets instead.
- If your theme was built **from** a Queue-it default theme or starter, the parts that came from it are Queue-it's. Rebuild those parts from scratch. If you are unsure which parts are yours, ask Legal `[ORG]` before porting.
- This guide is not legal advice.

## 1. What we know about Queue-it themes (and what we do not)

Only what Queue-it documents publicly, as collected in our own research ([research/02](research/02-product-docs-and-apis.md), [doc 10](10-queue-it-architecture-reconstruction.md)). We have **not** seen your account, your theme files, or Queue-it's current admin screens.

- Custom themes are uploaded as a **ZIP of CSS, HTML (in iframes) and JavaScript**.
- A waiting room has **page types**: Pre-queue, Queue, Post-queue and Error.
- 50+ languages are offered; the default "refined" theme shows progress, estimated wait, users ahead and "last updated".
- A drag-and-drop theme editor was **not found in our sources**. If you use one, this guide does not describe it.

Everything else about how your theme behaves on Queue-it (how its iframes get live data, how it is wired to your queue) comes from **your own files and your Queue-it account**; check it there.

## 2. How the concepts map

| Queue-it (as publicly documented) | FlowGate | Notes |
|---|---|---|
| Theme ZIP of CSS / HTML / JS | A **layout** (`LayoutDoc`) in one of three **modes** | No JS at all in FlowGate |
| "Custom theme" built by your developers | **HTML mode** (`mode: html`): your HTML and CSS, per language | Closest match, and the only one that keeps your own structure |
| Colour/logo/background settings of a standard theme | **Theme mode** (`mode: theme`): brand tokens, logo, background, copy overrides | Quickest; for rooms whose look is "our colours on a standard page" |
| A layout built from standard building blocks | **Blocks mode** (`mode: blocks`): header/main/aside/footer regions with allowed blocks (hero, FAQ, notice, partner logo strip, link button…) | No HTML written |
| Pre-queue page | UI state `prequeue` (+ `drawing` at the start) | Same page, different state |
| Queue page | `waiting`, `paused`, `your_turn`, `expired` | |
| Post-queue page | `ended` | |
| Error page | `error_offline`; `challenge` for the bot check | |
| JS that fills in position, ETA, "last updated" | `<flowgate-slot name="queue-status">`, plus `{usersAhead}`, `{eta}`, `{timeLeft}` text placeholders | The live part is FlowGate's, not yours |
| Language packs | Copy keys in **English and Arabic** (`en`, `ar`) | Only these two locales exist in v1 |
| Theme assets hosted by Queue-it | Images uploaded to FlowGate (re-encoded, on the FlowGate assets origin) | Nothing may be linked from elsewhere |

A single FlowGate layout covers **all** states: you do not build four separate pages. The `queue-status` slot renders every state-specific widget (position, drawing animation, paused, your-turn button, expired, ended, offline, challenge). Your HTML is the **frame** around it.

## 3. What transfers and what does not

**Transfers (if Tazkarti owns it):**

- Brand colours (`accent`, `background`, `surface`, `foreground`, `muted`) → theme tokens, or your CSS using `--accent` etc.
- Logos, favicon, background images, partner logos → uploaded assets.
- Copy: headings, explanations, FAQs, "keep this page open" text, in English and Arabic → copy keys or your own HTML text.
- The **HTML structure your team wrote** (header, intro, info cards, footer), restricted to the allowed tags below.
- Your own CSS rules for layout, spacing, typography, colours (see §10 for what the sanitizer strips).

**Does not transfer:**

- **Any Queue-it script, widget loader or library**, any Queue-it-provided asset, template or code.
- **Your own JavaScript.** FlowGate allows no customer JS: it is a hard rule (strict CSP, `script-src 'self'`). Behaviour that your JS provided must come from a slot (position, ETA, countdown, notice, language switch, leave button, queue id) or be dropped.
- **Tracking and analytics scripts, pixels, third-party fonts and external CSS/JS.** `<script>`, `<style>`, `<iframe>`, `<form>`, `<svg>`, `<object>` and event handlers are removed; `@import` and external `url()` are removed; images must be on the assets origin.
- **Iframes.** Queue-it themes use iframes for some parts; FlowGate removes `<iframe>`. Re-create the visible parts as plain HTML.
- Inline `style="…"` attributes and `data-*` attributes (stripped). Move styles to the CSS field with classes.
- `position: fixed` / `sticky` (removed), anything that hides the status area.
- Languages other than English and Arabic.

## 4. Before you start

| You need | Why |
|---|---|
| Access to the original source files of **your** theme (HTML, CSS, images, copy text) that Tazkarti owns | §5 |
| An admin-console account with role `layout_editor` (write drafts, upload assets); a **different** person with `layout_publisher` (approve, publish); `admin` does both | Four-eyes rule for HTML mode (§11) |
| A staging environment and a staging room that uses the layout | Test before production |
| Someone who reads Arabic to check the RTL page | AR is a first-class language |
| The list of hosts your links point to (e.g. `tazkarti.com`) and whether they are in `ADMIN_ALLOWED_LINK_HOSTS` | Links to other hosts are rejected (§8) `[ORG]` the platform team owns that setting |

Check the console shows real data and not a **"Mock data"** chip (it means the admin image was built without `VITE_ADMIN_API`; the build was fixed in review #95, see [release-and-deploy §3](runbooks/release-and-deploy.md#3-verify-that-the-admin-console-talks-to-the-real-api)).

## 5. Step 1: export your own material

1. Copy the files **your team** wrote into a working folder: HTML pages (one per language if you have both), CSS, images, fonts, copy documents.
2. Delete everything that is not yours: Queue-it loader scripts, Queue-it CSS/JS, files whose licence you cannot show.
3. Make an inventory table: *element → owned by Tazkarti? → how it maps in FlowGate* (frame HTML, logo, background, each text, each image, each script). Anything that is a script or a tracker goes in the "will not port" column.
4. Pick the mode (§2): "our colours and logo on the standard page" → **theme**; "standard blocks with our content" → **blocks**; "our own page structure" → **html**. Start with the simplest that gives the design you need. Theme and blocks need no sanitizer and no second-person approval.

## 6. Step 2: create the layout (HTML mode)

1. In the admin console open **Layouts** → "Ready-made themes" and use **`html-starter`** ("commented template using every slot"), or create a layout with mode HTML. The starter is an original template, not a Queue-it copy; it is the quickest way to get the required structure.
2. Name the layout after the brand and event type, not the event date (layouts are reused by many rooms).
3. The layout editor has four tabs: **Design**, **HTML & CSS**, **Copy**, **Validation & publish**. The live preview is beside them.

## 7. Step 3: structure, slots and CSS

In **HTML & CSS** you edit (or paste/upload) one HTML per language (**EN**, **AR**) and **one CSS** shared by both.

**Required: exactly one `<flowgate-slot name="queue-status"></flowgate-slot>` per language.** Without it publishing is blocked (`MISSING_SLOT`). If it appears twice, only one is mounted (warning `DUPLICATE_SLOT`).

The six slots:

| Slot name | What FlowGate puts there | Required |
|---|---|---|
| `queue-status` | Everything state-specific: position, progress, drawing, paused, your-turn button, expired, ended, offline, challenge | **yes** |
| `countdown` | Countdown to start | no |
| `notice` | The operator's live broadcast message ([incident-response §4.1](runbooks/incident-response.md#41-message-to-visitors-broadcast)) | no |
| `language-switch` | EN/AR toggle | no |
| `leave-button` | Leave the queue (with confirmation) | no |
| `queue-id` | The visitor's queue number | no |

Put your own HTML around them. Rules the sanitizer enforces (`packages/layout-service/src/html.ts`, `css.ts`):

- **Allowed tags:** `div span p br hr h1–h6 ul ol li dl dt dd strong b em i u small sub sup mark abbr time blockquote pre code section article aside header footer main nav figure figcaption table` (with its usual children) `a img flowgate-slot`.
- **Allowed attributes:** `class` (names of letters, digits, `_`, `-`, starting with a letter or `_`, up to 64 characters), `id`, `lang`, `dir`, `aria-*`, `a[href]`, `img[src]`, `img[alt]` (up to 300 characters), `flowgate-slot[name]`. **Everything else is removed**, including `style`, `data-*`, `on*`.
- **Links:** `https` only, and the host must be on the allowed-host list. FlowGate forces `rel="noopener noreferrer"`.
- **Images:** `src` must be a FlowGate asset URL (§9). Give every informative image an `alt` (warning `MISSING_ALT`).
- **CSS** is scoped under `.fg-custom` (the page wraps your HTML in that class): write every rule as `.fg-custom …`. Removed: `@import`, external `url()`, `position: fixed|sticky`, rules that hide a slot, `expression()`, CSS escapes, unknown at-rules and nested rules. Kept: `@media`, `@supports`, `@keyframes`, `@font-face` (only with an assets-origin `src`).
- **Theme variables** you can use in CSS: `--accent`, `--accent-foreground`, `--background`, `--surface`, `--foreground`, `--muted`, `--border`, `--radius`. Using them keeps your page right in light **and** dark and in both languages.
- **Right-to-left:** use logical properties (`margin-inline-start`, `padding-inline`, `inset-inline`, `text-align: start`), not `left`/`right`, so the Arabic page mirrors correctly.
- **Size limits** (`LAYOUT_LIMITS`): HTML up to **48 KiB per language**, CSS up to **32 KiB**, the whole document up to **64 KiB**.
- Respect reduced motion for animations (`@media (prefers-reduced-motion: reduce)`).

## 8. Step 4: copy keys and placeholders

Texts that belong to a state (titles and bodies of "paused", "your turn", "expired"…) are **copy keys** edited in the **Copy** tab, in EN and AR. There are 19:

`page.title`, `event.name`, `prequeue.title`, `prequeue.body`, `drawing.title`, `waiting.title`, `waiting.body`, `waiting.dontClose`, `paused.title`, `paused.body`, `yourTurn.title`, `yourTurn.body`, `yourTurn.cta`, `expired.title`, `expired.body`, `ended.title`, `ended.body`, `offline.title`, `leave.confirm`.

- In **HTML mode** you can put a key into your own HTML as `{{copy.<key>}}`, for example `{{copy.event.name}}`.
- **Placeholders** that FlowGate fills in: `{usersAhead}`, `{eta}`, `{timeLeft}` (live) and `{eventName}`, `{startsAt}`, `{queueId}` (static). **Any other text in single braces is an error** (`BAD_PLACEHOLDER`). If your old copy contains `{something}` or `{0}`, rewrite it.
- Do not copy Queue-it's wording of its own default messages. Write your own, or keep the FlowGate defaults.
- Keep each text under 4000 characters; keep Arabic and English equal in meaning.

## 9. Step 5: upload images

- Upload in the **Design** tab (logo, background, favicon, and images for blocks). **HTML mode has no picker in the HTML tab** (and the `html-starter` comment about an "assets tab" is out of date). Upload the image in Design, copy the resulting URL, and paste it into your HTML `src` or CSS `url()`. Or use the API: `POST $ADMIN/assets` (multipart `file`, `kind` = `logo | background | image | favicon`) → the response has `asset.url`.
- **Limits** (`LAYOUT_LIMITS`): images up to **400 KiB**, backgrounds up to **600 KiB**, longest side up to **2560 px**; input up to 64 megapixels. Larger files are rejected (`PAYLOAD_TOO_LARGE`), so compress first.
- **Formats:** PNG, JPEG, WebP, AVIF; SVG for **logos only** (sanitized); GIF is recognised. Raster images are **re-encoded to WebP** and metadata (EXIF) is removed. The stored name is `assets/<sha256>.<ext>`, a hash of the content.
- Only upload files Tazkarti owns. Fonts are not uploaded: FlowGate has a short list of self-hosted font stacks (`default`, `inter`, `ibm-plex-sans-arabic`, `cairo`, `tajawal`), chosen in the Design tab.

## 10. Step 6: validate and read the "removed" list

1. Press **Validate** (or open **Validation & publish**). Errors **block** publishing; warnings do not.
2. Read the **"Removed by the sanitizer"** alert. This is the list of things the sanitizer deleted from your HTML and CSS: each `<tag>`, each attribute (for example `style="…" on <div>`, `data-x="…" on <span>`, `onclick`) and each CSS rule or at-rule it dropped (`css: …`), with the language. **Nothing is removed silently.** Go through it line by line and decide: rewrite it in an allowed form, or accept that the effect is gone.
3. Common results of a first port:
   - scripts, iframes, forms, trackers → removed (expected);
   - `style="…"` → move into the CSS with a class;
   - links to hosts not on the allowed list → `LINK_NOT_ALLOWED` (error); ask `[ORG]` platform to add the host, or drop the link;
   - images not from the assets origin → `ASSET_ORIGIN`; re-upload (§9);
   - `{…}` text → `BAD_PLACEHOLDER` (error);
   - missing slot → `MISSING_SLOT` (error).
4. **Contrast:** text colours below **3:1** are an **error** (blocks publishing); below **4.5:1** a **warning** (WCAG AA). Check the muted colour on the background in both light and dark.
5. Repeat until "No issues. Ready to publish." Remember **editing the draft again clears an approval** (§11).

## 11. Step 7: second-person approval, preview and publish

1. **Save draft.** The console remembers who saved it last (`draft_updated_by`).
2. **Approval (HTML mode only, four-eyes).** A user with `layout_publisher` or `admin` **who is not the person who last saved the draft** presses **Approve** (`POST /layouts/:id/approve`). If the same person tries, the API refuses. **Any later change to the draft removes the approval**; approve again.
3. **Preview every state** in the live preview. It uses sample data and has toggles for language (EN/AR), light/dark, and mobile/desktop. Check all nine states: `prequeue`, `drawing`, `waiting`, `paused`, `your_turn`, `expired`, `ended`, `error_offline`, `challenge`. In each: your frame looks right around the widget; nothing overlaps; Arabic mirrors correctly; long text wraps. (The preview says uploaded images may not show until published in mock mode.)
4. **Attach the layout to a staging room** (room draft field `layoutId`) and publish that room; open the real queue page for the staging room on a phone and a desktop in both languages.
5. **Publish the layout** (`layouts.publish`: `layout_publisher` or `admin`). Publishing creates a new **immutable, numbered version** (`layouts/<id>/<version>.json` on the assets origin), and every published room using the layout is moved to the new `layoutRef` (`<id>@<version>`). It becomes visible to visitors with the next state document (a few seconds, plus up to a second of edge cache) **[UNVERIFIED]** in a real environment.
6. For production: repeat on the production room(s) after a staging pass. Do not publish a new layout version for a room that is in `queue` unless the change was tested; visitors see the change immediately.

## 12. Roll back

- **Console:** layout → **Versions** → pick the previous good version → **Roll back**. The console says it "publishes version content as a new version": rollback creates version N+1 with the old content and repoints the rooms. **No new approval is needed** for a rollback to a version that was already approved.
- **API:** `POST $ADMIN/layouts/<id>/rollback/<version>` (`layouts.publish`).
- **Fastest alternative for a live emergency:** attach a standard preset layout (theme mode) to the room and publish the room, or change the room's `layoutId` back to the previous layout.
- Rollback takes effect on the next state document. Verify on the real page.
- Roll back the **room** separately if you also changed the room config (room versions are separate).

## 13. Worked example (fictional brand)

*"Sunrise Arena" is a made-up stadium brand. Its colours, logo and texts below are invented for this guide and belong to no one.*

**Inventory (Step 1)**

| Element | Owned? | Port as |
|---|---|---|
| Orange/navy colours `#f97316`, `#0b1b3a` | yes (invented brand) | CSS variables in the Design tab (accent `#c2410c` for contrast, see below) |
| Logo `sunrise-logo.svg` | yes | upload as `logo` (SVG allowed for logos) |
| Stadium photo (1900×900, 1.4 MB) | yes | compress to 580 KB, upload as `background` |
| Page header with logo + language links | yes | HTML header + `language-switch` slot |
| "Keep this page open" paragraph | yes | `{{copy.waiting.dontClose}}` in the Copy tab |
| Old analytics script, chat widget (script) | n/a | **not ported** |
| Iframe showing the match schedule | yes (content), iframe not allowed | rebuilt as an HTML table |
| Footer link to `https://sunrise-arena.example/help` | yes | needs `sunrise-arena.example` on the allowed link hosts; otherwise dropped |

**HTML (EN), `.fg-custom` page frame**

```html
<header class="top">
  <img class="logo" src="https://assets.queue.sunrise-arena.example/assets/<sha256>.webp" alt="Sunrise Arena">
  <flowgate-slot name="language-switch"></flowgate-slot>
</header>

<section class="hero">
  <h1>{{copy.event.name}}</h1>
  <p>Doors open at {startsAt}.</p>
</section>

<flowgate-slot name="notice"></flowgate-slot>
<flowgate-slot name="queue-status"></flowgate-slot>

<section class="card">
  <h2>Match day</h2>
  <table>
    <tr><th>Gates open</th><td>17:00</td></tr>
    <tr><th>Kick-off</th><td>19:30</td></tr>
  </table>
</section>

<footer class="foot">
  <flowgate-slot name="leave-button"></flowgate-slot>
  <flowgate-slot name="queue-id"></flowgate-slot>
</footer>
```

**CSS**

```css
.fg-custom { max-width: 44rem; margin-inline: auto; padding: 1rem 1.25rem 3rem; color: var(--foreground); }
.fg-custom .top { display: flex; align-items: center; justify-content: space-between; gap: 1rem; }
.fg-custom .logo { height: 2.5rem; width: auto; }
.fg-custom .hero h1 { font-size: 1.75rem; margin: 1rem 0 .25rem; }
.fg-custom .card { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); padding: 1rem 1.25rem; margin-block: 1rem; }
.fg-custom .foot { display: flex; justify-content: space-between; flex-wrap: wrap; gap: .75rem; }
@media (prefers-reduced-motion: no-preference) { .fg-custom .hero { animation: rise .4s ease-out both; } }
@keyframes rise { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }
```

The Arabic HTML is the same structure with Arabic text and the same classes; the logical CSS properties are what make it mirror (check the Arabic preview: **[UNVERIFIED]** how the page sets the text direction).

**What the validation said on the first try (illustrative: what the sanitizer is designed to report, not captured output)**

- *Removed:* `style="color:#f97316" on <h1>`, `data-track="hero" on <section>`, `<script>`, `<iframe>`. → move colour into CSS, drop the rest.
- *Error:* `ASSET_ORIGIN`: the logo `src` was the old CDN URL → re-uploaded and used the FlowGate URL.
- *Error (contrast):* the brand orange `#f97316` on white is about 2.8:1 by my calculation, below the 3:1 limit; changed the accent to a darker `#c2410c` (about 5.2:1 on white, my calculation; the console's contrast panel gives the authoritative figure).
- *Error:* `BAD_PLACEHOLDER` on the old text "`{venue}`" → replaced by plain text.

Then: Save draft by *layout_editor Dina* → Approve by *layout_publisher Karim* (a different person) → preview all nine states in EN/AR, light/dark, phone/desktop → attach to the staging room → publish → check on a phone → publish for the production room → keep version 1 as the rollback target. (Names are fictional.)

## 14. Checklist

**Rights and scope**
- [ ] Every text, image, colour and line of HTML/CSS comes from Tazkarti's own work or is licensed to Tazkarti.
- [ ] Nothing from Queue-it's templates, scripts or assets was copied.
- [ ] A "will not port" list exists (scripts, trackers, iframes, languages beyond EN/AR) and the business accepted it.

**Build**
- [ ] Mode chosen (theme / blocks / html) for a reason.
- [ ] Exactly one `queue-status` slot in EN **and** AR.
- [ ] Other slots (`notice`, `countdown`, `language-switch`, `leave-button`, `queue-id`) placed where wanted.
- [ ] All CSS under `.fg-custom`; logical properties for RTL; `prefers-reduced-motion` respected.
- [ ] Copy keys filled in EN and AR; only the allowed placeholders used.
- [ ] Images within limits, uploaded through FlowGate, with `alt` text.
- [ ] Links `https` and on the allowed hosts.

**Validate and release**
- [ ] No validation **errors**; every **warning** read; the whole "Removed by the sanitizer" list read and understood.
- [ ] Contrast ≥ 4.5:1 for text (never below 3:1) in light and dark.
- [ ] Approved by a **different** person than the last editor; approval re-done after any later edit.
- [ ] All nine states previewed in EN/AR, light/dark, mobile/desktop.
- [ ] Tested on a staging room on a real phone, both languages.
- [ ] Published; production room points at the new `layoutRef`; the page checked live.
- [ ] Rollback target noted (previous version number) and the person who can press **Roll back** knows where it is.

## 15. What is not verified

I did not run the admin console, the sanitizer on real Queue-it exports, or a published layout end to end for this guide: the steps follow the code and the console strings. In particular **[UNVERIFIED]**: publish-to-visible latency on a real environment, the actual allowed-link-host list in production, the admin image build problem that may hide real data behind mock mode, and every Queue-it behaviour not listed in §1.
