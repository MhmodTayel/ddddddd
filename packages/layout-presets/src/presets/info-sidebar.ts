import { asset } from "../assets.ts";
import { doc, statusBlock, t } from "../helpers.ts";

const colors = {
  accent: "#1d4ed8",
  accentForeground: "#ffffff",
  background: "#f8fafc",
  surface: "#ffffff",
  foreground: "#0f172a",
};

/** Two columns on desktop: the status in the main column, guidance in the side column. */
export const infoSidebar = doc({
  layoutId: "preset-info-sidebar",
  name: "Info sidebar",
  mode: "blocks",
  theme: { colorScheme: "light", light: colors, radius: "lg", font: "default" },
  branding: { showPoweredBy: true, logo: asset("info-sidebar-logo") },
  copy: {},
  page: {
    arrangement: "main-aside",
    header: [{ id: "logo", type: "logo", size: "md" }],
    main: [
      { id: "title", type: "heading", level: 1, text: t("Your place in line", "مكانك في الطابور") },
      statusBlock(),
      {
        id: "notice",
        type: "notice",
        status: "default",
        visibleIn: ["waiting", "prequeue"],
        title: t("This page updates by itself", "تتحدث هذه الصفحة تلقائيًا"),
        body: t("There is no need to refresh.", "لا حاجة لتحديث الصفحة."),
      },
    ],
    aside: [
      {
        id: "how",
        type: "text",
        markdown: t(
          "**How it works**\n\n1. Everyone present at the start gets a **random** place.\n2. The page shows your progress and an estimated wait.\n3. When it is your turn, you have a limited time to continue.",
          "**كيف يعمل**\n\n1. كل الموجودين عند البداية يحصلون على مكان **عشوائي**.\n2. تعرض الصفحة تقدمك ومدة الانتظار التقديرية.\n3. عندما يحين دورك يكون لديك وقت محدود للمتابعة.",
        ),
      },
      { id: "div", type: "divider" },
      {
        id: "rules",
        type: "text",
        markdown: t(
          "**Rules**\n\n- One device per person.\n- Arriving early does not help.\n- Do not use automated tools.",
          "**القواعد**\n\n- جهاز واحد لكل شخص.\n- الوصول مبكرًا لا يفيد.\n- لا تستخدم أدوات آلية.",
        ),
      },
      {
        id: "faq",
        type: "faq",
        items: [
          {
            q: t("Can I close this page?", "هل يمكنني إغلاق الصفحة؟"),
            a: t(
              "You can reopen it on the same device and keep your place.",
              "يمكنك إعادة فتحها على الجهاز نفسه مع الاحتفاظ بمكانك.",
            ),
          },
          {
            q: t("Why did my estimate change?", "لماذا تغيّر التقدير؟"),
            a: t("It follows how fast people ahead of you finish.", "يتبع سرعة إنهاء من أمامك."),
          },
        ],
      },
    ],
    footer: [
      {
        id: "foot",
        type: "text",
        markdown: t("Questions? Contact the organiser.", "أسئلة؟ تواصل مع المنظّم."),
      },
    ],
  },
});
