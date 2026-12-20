import type { AssetRef, LayoutDoc } from "@flowgate/protocol";
import { DEFAULT_THEME } from "../defaults.ts";

function asset(
  origin: string,
  file: string,
  w: number,
  h: number,
  alt: string,
  altAr: string,
): AssetRef {
  return {
    id: file,
    url: `${origin}/samples/${file}`,
    sha256: "0".repeat(64),
    mime: "image/svg+xml",
    width: w,
    height: h,
    alt: { en: alt, ar: altAr },
  };
}

/** Tazkarti-branded "blocks" page: logo, background, notice, FAQ, sponsors, side column. */
export function blocksSample(origin: string): LayoutDoc {
  const sponsors = [1, 2, 3].map((n) =>
    asset(origin, `sponsor-${n}.svg`, 140, 40, `Partner ${n}`, `شريك ${n}`),
  );
  return {
    schema: 1,
    layoutId: "mock-blocks",
    version: 1,
    name: "Tazkarti branded (blocks)",
    mode: "blocks",
    defaultLocale: "en",
    locales: ["en", "ar"],
    theme: {
      ...DEFAULT_THEME,
      light: { accent: "#0b6e4f", accentForeground: "#ffffff", background: "#f4f8f6" },
      dark: { accent: "#34d399", accentForeground: "#052e22", background: "#08140f" },
      radius: "xl",
    },
    branding: {
      showPoweredBy: true,
      logo: asset(origin, "tazkarti-logo.svg", 220, 56, "Tazkarti", "تذكرتي"),
      logoDark: asset(origin, "tazkarti-logo-dark.svg", 220, 56, "Tazkarti", "تذكرتي"),
      background: {
        image: asset(origin, "stadium-bg.svg", 1600, 900, "", ""),
        fit: "cover",
        position: "center",
        overlay: 0.62,
        blur: 2,
      },
    },
    copy: {
      "waiting.dontClose": {
        en: "Keep this tab open: we are holding your place.",
        ar: "أبقِ هذه الصفحة مفتوحة: نحن نحجز مكانك.",
      },
    },
    page: {
      arrangement: "main-aside",
      header: [{ id: "logo", type: "logo", size: "md" }],
      main: [
        {
          id: "h",
          type: "heading",
          level: 1,
          text: { en: "Egypt vs Morocco: ticket sale", ar: "مصر ضد المغرب: بيع التذاكر" },
        },
        {
          id: "qs",
          type: "queue-status",
          show: { usersAhead: true, eta: true, progress: true, rate: false, lastUpdated: true },
        },
        {
          id: "n1",
          type: "notice",
          status: "warning",
          visibleIn: ["waiting", "prequeue"],
          title: { en: "One device per person", ar: "جهاز واحد لكل شخص" },
          body: {
            en: "Opening several tabs does not improve your place and may cancel it.",
            ar: "فتح عدة علامات تبويب لا يحسّن مكانك وقد يلغيه.",
          },
        },
        {
          id: "btn",
          type: "link-button",
          variant: "secondary",
          href: "https://tazkarti.com/help",
          label: { en: "Ticket rules & help", ar: "قواعد التذاكر والمساعدة" },
          visibleIn: ["prequeue", "waiting", "paused", "ended"],
        },
      ],
      aside: [
        {
          id: "txt",
          type: "text",
          markdown: {
            en: "**How it works**\n\n- Everyone present at the start gets a **random** place.\n- Your place is _saved_ on this device.\n- Read the [terms](https://tazkarti.com/terms) before booking.",
            ar: "**كيف يعمل**\n\n- كل الموجودين عند البداية يحصلون على مكان **عشوائي**.\n- مكانك _محفوظ_ على هذا الجهاز.\n- اقرأ [الشروط](https://tazkarti.com/terms) قبل الحجز.",
          },
        },
        { id: "div", type: "divider" },
        {
          id: "faq",
          type: "faq",
          items: [
            {
              q: { en: "Does arriving early help?", ar: "هل يفيد الوصول مبكرًا؟" },
              a: {
                en: "No. Everyone who is here before the start has the same chance.",
                ar: "لا. كل من يصل قبل البداية لديه الفرصة نفسها.",
              },
            },
            {
              q: { en: "Can I refresh the page?", ar: "هل يمكنني تحديث الصفحة؟" },
              a: {
                en: "Yes. Your place is saved on this device.",
                ar: "نعم. مكانك محفوظ على هذا الجهاز.",
              },
            },
            {
              q: { en: "How many tickets can I buy?", ar: "كم تذكرة يمكنني شراؤها؟" },
              a: { en: "Up to 4 per account.", ar: "حتى ٤ تذاكر لكل حساب." },
            },
          ],
        },
        {
          id: "ls",
          type: "logo-strip",
          title: { en: "Official partners", ar: "الشركاء الرسميون" },
          assets: sponsors,
        },
      ],
      footer: [
        {
          id: "ft",
          type: "text",
          markdown: {
            en: "Tazkarti is the official ticketing partner.",
            ar: "تذكرتي هي شريك التذاكر الرسمي.",
          },
        },
      ],
    },
    publishedAt: "2026-12-20T00:00:00.000Z",
  };
}
