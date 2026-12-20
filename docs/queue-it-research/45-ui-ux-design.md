# 45 — Flowgate UI/UX Design (HeroUI)

> **Flowgate** = traffic **flow** through a **gate**: Tazkarti's own waiting room. This doc is the UX specification for its three interfaces. Stack and evidence: [ADR-0017](adr/ADR-0017-ui-stack-heroui.md). Every component named here is from the **HeroUI v3 docs** (`@heroui/react@3.2.9`) and is used with its documented compound API.
>
> The mockups below were rendered with the real HeroUI components. They are **design artefacts**, not production code.

## 1. Brand

| Element | Choice |
|---|---|
| Name | **Flowgate**, written in Latin letters in **both** Arabic and English interfaces (your decision, 2026-12-20: no Arabic transliteration). Shown as "Flowgate for Tazkarti" / "Flowgate لتذكرتي" on the queue page. |
| Mark | A gate (two pillars + lintel) in the accent colour, with three dots flowing through it in success green: traffic passing the gate |
| Accent | Indigo `oklch(0.52 0.2 272)` light / `oklch(0.7 0.15 272)` dark: the gate, calm and trustworthy |
| "Go" colour | HeroUI `--success` green, only for admission ("It's your turn", the live dot) |
| Warning / danger | HeroUI `--warning` (don't refresh, AIMD slow-down), `--danger` (end room) |
| Type | Inter (Latin), IBM Plex Sans Arabic (Arabic), tabular numbers for counters |
| Shape | `--radius: 0.75rem`, generous padding, a single column on mobile |
| Themes | Light and dark (system preference by default; toggle in the admin console) |

## 2. UX principles
1. **Calm, honest, and clear.** People are nervous during a big on-sale. Always say what is happening, what happens next, and that their place is safe.
2. **One number that matters.** In the queue, the big number is *people ahead of you*; everything else is secondary.
3. **Fairness is explained, not hidden.** Pre-queue says plainly that everyone present at the start gets a random place (D10: no position before the draw).
4. **Never punish refresh.** The ticket is kept in storage. The UI says "your place is saved", and a refresh shows the same place.
5. **Arabic first-class.** Full RTL with mirrored layouts, Arabic-Indic digits, and natural Arabic copy (not a literal translation).
6. **Motion only to show change.** Simple, short, and disabled under reduced motion (§5).
7. **Accessible.** React Aria semantics from HeroUI, visible focus, `aria-live="polite"` for position updates (at most one announcement every 30 s), contrast ≥ 4.5:1.

## 3. Queue page (web): screens and states

| State | Main HeroUI components | Content |
|---|---|---|
| **Pre-queue** | `Card` (`Card.Header` / `Card.Content`), `Chip color="accent" variant="soft"`, `Alert status="accent"`, `Button variant="ghost"`, `Tooltip` | Event, countdown to the start, "You're in" explanation, 3-step timeline, queue ID with copy |
| **Draw at T0** (≈ 1–3 s) | `Skeleton`, `Spinner` | "Drawing places…" while the reveal key arrives |
| **In queue** | `ProgressCircle` (`Track` / `TrackCircle` / `FillCircle`), `ProgressBar` (`Label`, `Output`, `Track`, `Fill`), `Card`, `Chip color="success"`, `Alert status="warning"`, `Button variant="tertiary"`, `AlertDialog` (leave confirmation) | People ahead (big), progress, estimated wait, admission rate, "don't close" notice, leave queue |
| **Paused** | `Alert status="warning"`, the frozen `ProgressBar` | "Sales are paused by the organiser. You keep your place." |
| **Your turn** | `Meter color="success"` (booking window countdown), `Button variant="primary" size="lg"`, `Chip variant="primary" color="success"` | "It's your turn", time left to start booking, continue button |
| **Eligibility expired** | `Alert status="danger"`, `Button` | "Your booking window expired", re-queue (per room policy) |
| **Sold out / ended** | `Card`, `Alert status="default"` | Friendly end message, link back to Tazkarti |
| **Error / offline** | `Alert status="warning"`, `Toast` | "Reconnecting… your place is safe" (fail closed, doc 30 §4.8) |
| **Challenge** (high risk) | Cloudflare Turnstile widget inside `Card`, `Spinner` while PoW runs | "Checking your browser…", mostly invisible |

### Mockups

**Pre-queue (English, desktop)**
![Pre-queue](ui/mockups/01-queue-prequeue-en.png)

**In queue (Arabic RTL, mobile): light and dark**

<img src="ui/mockups/02-queue-waiting-ar.png" width="300"> <img src="ui/mockups/03-queue-waiting-ar-dark.png" width="300">

**Your turn (English, mobile)**

<img src="ui/mockups/04-queue-your-turn-en.png" width="300">

## 4. Admin console

| Area | Main HeroUI components |
|---|---|
| Shell | Plain HTML sidebar + top area (v3 has no Navbar), `Avatar`, `Breadcrumbs`, `Chip` (live counters) |
| Room list | `Table` (sortable `Table.Column allowsSorting`), `SearchField`, `Chip` per phase, `Pagination` |
| Room editor | `Form`, `TextField`, `NumberField` (outflow, validity), `DatePicker` / `TimeField` (schedule, with `I18nProvider` for Africa/Cairo), `Select`, `Switch` (policies), `Slider`, `Tabs`, `Disclosure` (advanced), `Button` (save draft / publish) |
| **Live room** | `Tabs` (Live / Settings / Visitors / Audit), KPI `Card`s with small SVG sparklines (no chart component in HeroUI), `Slider` (max outflow), `Switch` (dynamic outflow, no-show compensation), `Meter` (redeem bucket, checkout health, Redis memory), `Table` (per-minute statistics), `Button variant="outline"` (pause), `Button variant="danger-soft"` (end) with an `AlertDialog` confirmation, `Toast` ("Outflow changed to 6,000/min: applies next tick") |
| Integrations & rules | `Table`, `Drawer` (rule editor), `TagGroup`, `Kbd` |
| **Layouts** (§9) | Theme / blocks / HTML editors, `DropZone` asset upload, live preview iframe, version `Table`, publish `AlertDialog` |
| Keys & audit | `Table`, `Chip` (active / next / retired), `AlertDialog` (rotate key) |

Every live action (pause, end, outflow change) needs a confirmation for destructive actions, shows a toast once it is applied, and appears in the audit tab.

### Mockups

**Live room (light)**
![Admin live room](ui/mockups/05-admin-live-room.png)

**Live room (dark)**
![Admin live room dark](ui/mockups/06-admin-live-room-dark.png)

## 5. Animations (very simple, CSS only)

| # | Where | Motion | Duration | How |
|---|---|---|---|---|
| A1 | Countdown digits | The changed digit slides up 4 px and fades in | 200 ms ease-out | CSS keyframes on key change |
| A2 | "In queue" / "Live" chip | A small green dot drifts through the gate and fades (the logo motif) | 2.4 s loop | CSS keyframes |
| A3 | Progress ring and bar | Smoothly move to the new value when `/state` updates | 600 ms ease-out | Transition on `stroke-dashoffset` / width (HeroUI fill elements) |
| A4 | People-ahead number | Counts down to the new value | ≤ 600 ms | `requestAnimationFrame` tween, tabular numbers |
| A5 | Phase change (pre → queue → your turn) | Cross-fade + 8 px rise of the main card | 250 ms | CSS transition |
| A6 | "Your turn" | Check mark scales from 0.6 to 1, one soft halo pulse | 300 ms + 600 ms | CSS keyframes |
| A7 | Buttons, overlays, toasts | HeroUI built-ins: press scale, `data-entering` / `data-exiting` | HeroUI default | No custom code |

- All of them are turned off by `prefers-reduced-motion` (HeroUI handles its own; ours use Tailwind `motion-reduce:`).
- Nothing animates continuously except A2. Nothing blocks input. There is no Framer Motion on the queue page.

## 6. Native queue screens (Tazkarti apps, ADR-0016)
- Same states, copy, colours and the same seven motions as the web queue page.
- **If the apps use React Native / Expo: HeroUI Native.** Use `Card`, `Chip`, `Alert`, `Button`, `Toast`, `Dialog` / `BottomSheet` (leave the queue), `Skeleton`, `Spinner`. Animate through each component's `animation` prop (Reanimated).
- **Custom piece:** a progress ring (HeroUI Native has no ProgressCircle). It is an SVG arc animated with Reanimated and coloured with theme tokens.
- If the apps are built natively (Swift / Kotlin), they follow this spec and the theme tokens instead.

## 7. Copy (excerpt, AR/EN)

| Key | English | Arabic |
|---|---|---|
| pre.title | You're in. Keep this page open. | أنت في الطابور. أبقِ هذه الصفحة مفتوحة. |
| pre.body | When sales open, everyone here gets a random place in line. Arriving earlier or refreshing does not change your chance. | عند بدء البيع، يحصل كل الموجودين هنا على ترتيب عشوائي في الطابور. الوصول مبكرًا أو تحديث الصفحة لا يغيّر فرصتك. |
| queue.ahead | people ahead of you | شخص قبلك |
| queue.save | Don't close or refresh: your place is saved. | لا تغلق الصفحة أو تحدّثها: مكانك محفوظ. |
| turn.title | It's your turn! | جاء دورك! |
| turn.cta | Continue to booking | تابع إلى الحجز |
| paused | Sales are paused. You keep your place. | تم إيقاف البيع مؤقتًا. مكانك محفوظ. |

The Arabic copy should be reviewed by a native copywriter before launch.

## 8. Performance and quality gates (queue page)
- **First screen ≤ 150 KB gzip JS and ≤ 30 KB gzip CSS** (ADR-0017). The unoptimised mockup bundle (all four screens) measured 191 KB + 42 KB gzip, so phase 1 must split the code.
- Served from Cloudflare with immutable hashed assets. `/state` polling is the only recurring request.
- Fonts are subset (Arabic + Latin), use `font-display: swap`, and are preloaded.
- Lighthouse (mobile, slow 4G): performance ≥ 90, accessibility = 100.
- Visual regression screenshots per state × {AR, EN} × {light, dark}.
- The layout engine (block renderer, Markdown, slot mounting) counts toward the budget. Rarely used blocks are lazy-loaded.

## 9. Configurable layouts (admin dashboard, ADR-0018)

Every room's queue page is configurable from the admin console, in three modes that all produce one `LayoutDoc` (contract `packages/protocol/src/layout.ts`):

| Mode | Who it is for | What the editor offers (HeroUI) | What the queue page does |
|---|---|---|---|
| **Theme** (default) | Any operator | `ColorPicker` / `ColorField` for accent and surfaces (light/dark), `Select` for font and radius, a `DropZone` + `FileTrigger` for logo / favicon / background upload, `Slider` for overlay and blur, `Tabs` AR/EN with a `TextArea` per copy key, with placeholder `Chip`s (`{usersAhead}` …) | The doc 45 layout with CSS variables, branding and copy overrides applied |
| **Blocks** (drag and drop) | Marketing | A block palette (`ListBox`) dragged into Header / Main / Aside / Footer regions (`GridList` with React Aria drag and drop, so it also works by keyboard), a block inspector in a `Drawer`, a per-state visibility `CheckboxGroup`. The **queue-status block is locked**: it can be moved, never removed. | Renders each block with HeroUI: notice → `Alert`, FAQ → `Accordion`, link → `Button`, countdown, logo strip, image, restricted Markdown text |
| **HTML template** | Agencies / designers | Upload `.html` per locale and one `.css` file. The validator shows which elements were removed, the slots it found and contrast warnings. Approval by a second person is needed before the first publish. | Mounts the sanitized HTML under `.fg-custom` and places live widgets into `<flowgate-slot name="…">` |

**Common to every mode:**
- A **live preview** in an iframe: the real queue page with `?preview=1&mock=1`. A `Tabs` strip switches between the states (pre-queue, waiting, your turn, paused, ended …). There are AR/EN and light/dark toggles and a mobile/desktop width toggle.
- **Draft → publish → rollback** with version history (`Table`) and audit.
- A **contrast checker** (WCAG AA): it warns, and blocks a publish below 3:1.
- **Guard rails:** the queue status, the "your place is saved" reassurance and the language switch are always present. If a layout fails to load or validate, visitors get the built-in default. The queue never waits for a layout.
- **Native apps:** theme and blocks modes are applied natively. HTML templates are web only, and the apps fall back to theme mode; the editor says so.
