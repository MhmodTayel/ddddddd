import { asset } from "../assets.ts";
import { doc } from "../helpers.ts";

const colors = {
  accent: "#4f46e5",
  accentForeground: "#ffffff",
  background: "#f8fafc",
  surface: "#ffffff",
  foreground: "#0f172a",
};

const CSS = `/* ==========================================================================
   FlowGate HTML starter: CSS
   --------------------------------------------------------------------------
   Rules for templates (checked when you publish):
   - Scope every rule under .fg-custom (the page wraps your HTML in it).
   - No CSS imports and no external image links; background images may only come from the
     assets origin.
   - Nothing may be pinned over the status area. No JavaScript, ever.
   Theme colours are CSS variables, so your template follows light/dark and the
   brand colours set in the theme tab: --accent, --accent-foreground,
   --background, --surface, --foreground, --muted, --border, --radius.
   ========================================================================== */

/* 1. Page frame: one centred column that is comfortable on a phone. */
.fg-custom { max-width: 40rem; margin: 0 auto; padding: 1rem 1.25rem 3rem; color: var(--foreground); }
.fg-custom * { box-sizing: border-box; }

/* 2. Header: logo on the start side, language switch on the end side.
      Logical properties (inline-start/end) make this work in Arabic (RTL) too. */
.fg-custom .site-header { display: flex; align-items: center; justify-content: space-between; gap: 1rem; padding-block: 0.5rem 1.25rem; }
.fg-custom .site-logo { height: 2.5rem; width: auto; max-width: 12rem; }

/* 3. Intro: the event name comes from {{copy.event.name}}. */
.fg-custom .intro h1 { margin: 0; font-size: 1.75rem; line-height: 1.2; font-weight: 800; letter-spacing: -0.01em; }
.fg-custom .intro .lead { margin: 0.5rem 0 0; color: var(--muted); }

/* 4. Vertical rhythm for the live widgets (slots). */
.fg-custom .stack { display: grid; gap: 1rem; margin-block: 1.25rem; }

/* 5. A plain card for your own content next to the live widgets. */
.fg-custom .card { background: var(--surface); border-radius: var(--radius); padding: 1rem 1.25rem; border: 1px solid var(--border); }
.fg-custom .card h2 { margin: 0 0 0.5rem; font-size: 1.05rem; font-weight: 700; }
.fg-custom .card ul { margin: 0; padding-inline-start: 1.25rem; list-style: disc; color: var(--muted); }
.fg-custom .card li + li { margin-top: 0.35rem; }

/* 6. Live numbers rendered from {usersAhead} and {eta}. */
.fg-custom .facts { display: flex; flex-wrap: wrap; gap: 0.5rem 1.5rem; font-size: 0.9rem; color: var(--muted); }
.fg-custom .facts strong { color: var(--foreground); }

/* 7. Footer row: the leave button and the queue id slots. */
.fg-custom .actions { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 0.75rem; }
.fg-custom .site-footer { margin-top: 2rem; font-size: 0.8rem; color: var(--muted); text-align: center; }
.fg-custom a { color: var(--accent); text-decoration: underline; }
`;

const EN = `<!--
  FlowGate HTML starter (EN). Copy this file as the starting point of your own waiting room.
  Everything outside the <flowgate-slot> tags is yours. Each slot is replaced by a live widget.
  Allowed: headings, paragraphs, lists, links (https), images from the assets origin, class/id/lang/dir.
  Not allowed (removed on publish): script, style, iframe, form, inline style="", on* handlers.
-->
<div class="site-header">
  <!-- Your logo: upload it in the assets tab and use its URL here. -->
  <img class="site-logo" src="https://assets.flowgate.example/presets/html-starter-logo.webp" alt="Your brand">
  <!-- SLOT language-switch: the EN/AR toggle. -->
  <flowgate-slot name="language-switch"></flowgate-slot>
</div>

<section class="intro">
  <!-- {{copy.event.name}} is the event title configured for the room. -->
  <h1>{{copy.event.name}}</h1>
  <p class="lead">You are in the waiting room. This page updates by itself.</p>
</section>

<div class="stack">
  <!-- SLOT notice: the live message the organiser publishes (for example "Sales resume at 21:30"). -->
  <flowgate-slot name="notice"></flowgate-slot>

  <!-- SLOT countdown: counts down to the start. Empty once the room has started. -->
  <flowgate-slot name="countdown"></flowgate-slot>

  <!-- SLOT queue-status (REQUIRED): position, progress, wait, your-turn button and every other state. -->
  <flowgate-slot name="queue-status"></flowgate-slot>

  <!-- Live values as plain text: {usersAhead} and {eta} are filled in by the page. -->
  <p class="facts">
    <span>People ahead of you: <strong>{usersAhead}</strong></span>
    <span>Estimated wait: <strong>{eta}</strong></span>
  </p>

  <section class="card">
    <h2>Good to know</h2>
    <ul>
      <li>Keep this page open: your place is saved on this device.</li>
      <li>Use one device and one tab.</li>
      <li>When it is your turn you have a limited time to continue.</li>
    </ul>
  </section>

  <div class="actions">
    <!-- SLOT leave-button: lets the visitor leave the queue (asks for confirmation). -->
    <flowgate-slot name="leave-button"></flowgate-slot>
    <!-- SLOT queue-id: the visitor's queue number, handy for support. -->
    <flowgate-slot name="queue-id"></flowgate-slot>
  </div>
</div>

<p class="site-footer">Need help? Contact the organiser.</p>`;

const AR = `<!--
  FlowGate HTML starter (AR). Copy this file as the starting point of your own waiting room.
  Everything outside the <flowgate-slot> tags is yours. Each slot is replaced by a live widget.
  Allowed: headings, paragraphs, lists, links (https), images from the assets origin, class/id/lang/dir.
  Not allowed (removed on publish): script, style, iframe, form, inline style="", on* handlers.
-->
<div class="site-header">
  <!-- Your logo: upload it in the assets tab and use its URL here. -->
  <img class="site-logo" src="https://assets.flowgate.example/presets/html-starter-logo.webp" alt="علامتك التجارية">
  <!-- SLOT language-switch: the EN/AR toggle. -->
  <flowgate-slot name="language-switch"></flowgate-slot>
</div>

<section class="intro">
  <!-- {{copy.event.name}} is the event title configured for the room. -->
  <h1>{{copy.event.name}}</h1>
  <p class="lead">أنت في غرفة الانتظار. تتحدث هذه الصفحة تلقائيًا.</p>
</section>

<div class="stack">
  <!-- SLOT notice: the live message the organiser publishes (for example "Sales resume at 21:30"). -->
  <flowgate-slot name="notice"></flowgate-slot>

  <!-- SLOT countdown: counts down to the start. Empty once the room has started. -->
  <flowgate-slot name="countdown"></flowgate-slot>

  <!-- SLOT queue-status (REQUIRED): position, progress, wait, your-turn button and every other state. -->
  <flowgate-slot name="queue-status"></flowgate-slot>

  <!-- Live values as plain text: {usersAhead} and {eta} are filled in by the page. -->
  <p class="facts">
    <span>عدد من أمامك: <strong>{usersAhead}</strong></span>
    <span>مدة الانتظار التقديرية: <strong>{eta}</strong></span>
  </p>

  <section class="card">
    <h2>من المفيد أن تعرف</h2>
    <ul>
      <li>أبقِ هذه الصفحة مفتوحة: مكانك محفوظ على هذا الجهاز.</li>
      <li>استخدم جهازًا واحدًا وعلامة تبويب واحدة.</li>
      <li>عندما يحين دورك يكون لديك وقت محدود للمتابعة.</li>
    </ul>
  </section>

  <div class="actions">
    <!-- SLOT leave-button: lets the visitor leave the queue (asks for confirmation). -->
    <flowgate-slot name="leave-button"></flowgate-slot>
    <!-- SLOT queue-id: the visitor's queue number, handy for support. -->
    <flowgate-slot name="queue-id"></flowgate-slot>
  </div>
</div>

<p class="site-footer">تحتاج مساعدة؟ تواصل مع المنظّم.</p>`;

/**
 * HTML mode starter: a clean, commented template that uses every slot. Agencies copy it as the
 * starting point of a custom waiting room (the comments are for the author; the publisher strips them).
 */
export const htmlStarter = doc({
  layoutId: "preset-html-starter",
  name: "HTML starter",
  mode: "html",
  theme: { colorScheme: "light", light: colors, radius: "lg", font: "default" },
  branding: { showPoweredBy: true, logo: asset("html-starter-logo") },
  copy: {},
  template: {
    html: { en: EN, ar: AR },
    css: CSS,
    slots: ["queue-status", "countdown", "notice", "language-switch", "leave-button", "queue-id"],
  },
});
