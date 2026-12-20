import type { LayoutDoc } from "@flowgate/protocol";
import { DEFAULT_THEME } from "../defaults.ts";

const CSS = `
.fg-custom{max-width:44rem;margin:0 auto;padding:1rem 1.25rem 3rem;}
.fg-custom .hero{display:flex;align-items:center;gap:1rem;padding:1.5rem;border-radius:1.25rem;color:#fff;
  background:linear-gradient(135deg,#7c2d12,#c2410c 60%,#f59e0b);}
.fg-custom .hero img{width:auto;height:2.25rem;max-width:7rem;border-radius:.5rem;background:#fff;padding:.5rem .6rem;box-sizing:content-box;}
.fg-custom .hero h1{font-size:1.5rem;font-weight:800;line-height:1.2;margin:0;}
.fg-custom .hero p{margin:.25rem 0 0;opacity:.9;font-size:.9rem;}
.fg-custom .stack{display:grid;gap:1rem;margin-top:1rem;}
.fg-custom .tip{border-inline-start:4px solid #c2410c;padding:.5rem 1rem;color:var(--muted);font-size:.9rem;}
.fg-custom .tip b{color:var(--foreground);}
.fg-custom .row{display:flex;align-items:center;justify-content:space-between;gap:.75rem;flex-wrap:wrap;font-size:.85rem;color:var(--muted);}
.fg-custom a{color:#c2410c;text-decoration:underline;}
`;

/** An "html" template sample: hero header, live slots, footer row. */
export function htmlSample(origin: string): LayoutDoc {
  const logo = `${origin}/samples/tazkarti-logo-dark.svg`;
  const page = (lang: "en" | "ar") => {
    const heroSub = lang === "en" ? "Official ticket sale" : "البيع الرسمي للتذاكر";
    const tip =
      lang === "en"
        ? "<b>Tip:</b> you do not need to refresh. This page updates by itself and your place is saved."
        : "<b>نصيحة:</b> لا حاجة لتحديث الصفحة. تتحدث تلقائيًا ومكانك محفوظ.";
    const ahead =
      lang === "en"
        ? "People ahead of you: <strong data-x>{usersAhead}</strong>"
        : "عدد من أمامك: <strong data-x>{usersAhead}</strong>";
    return `<div class="hero"><img src="${logo}" alt=""><div><h1>{{copy.event.name}}</h1><p>${heroSub}</p></div></div>
<div class="stack">
  <flowgate-slot name="notice"></flowgate-slot>
  <flowgate-slot name="countdown"></flowgate-slot>
  <flowgate-slot name="queue-status"></flowgate-slot>
  <p class="tip">${tip}</p>
  <div class="row"><span>${ahead}</span><flowgate-slot name="queue-id"></flowgate-slot></div>
  <div class="row"><flowgate-slot name="language-switch"></flowgate-slot><flowgate-slot name="leave-button"></flowgate-slot></div>
</div>`;
  };
  return {
    schema: 1,
    layoutId: "mock-html",
    version: 1,
    name: "Warm hero (html)",
    mode: "html",
    defaultLocale: "en",
    locales: ["en", "ar"],
    theme: {
      ...DEFAULT_THEME,
      light: { accent: "#c2410c", accentForeground: "#ffffff", background: "#fff8f1" },
      dark: { accent: "#fb923c", accentForeground: "#2a1100", background: "#1a0f08" },
    },
    branding: { showPoweredBy: true },
    copy: {},
    template: {
      html: { en: page("en"), ar: page("ar") },
      css: CSS,
      slots: ["queue-status", "countdown", "notice", "language-switch", "leave-button", "queue-id"],
    },
    publishedAt: "2026-12-20T00:00:00.000Z",
  };
}
