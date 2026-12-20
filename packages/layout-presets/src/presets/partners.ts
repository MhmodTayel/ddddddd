import { asset } from "../assets.ts";
import { doc, statusBlock, t } from "../helpers.ts";

const colors = {
  accent: "#c2410c",
  accentForeground: "#ffffff",
  background: "#fffaf5",
  surface: "#ffffff",
  foreground: "#1c1917",
};

/** Festival/partner events: a sponsor logo strip in the footer and a link button. */
export const partners = doc({
  layoutId: "preset-partners",
  name: "Partners",
  mode: "blocks",
  theme: { colorScheme: "light", light: colors, radius: "lg", font: "default" },
  branding: { showPoweredBy: true, logo: asset("partners-logo") },
  copy: {},
  page: {
    arrangement: "single",
    header: [{ id: "logo", type: "logo", size: "md" }],
    main: [
      { id: "title", type: "heading", level: 1, text: t("Thanks for waiting", "شكرًا لانتظارك") },
      statusBlock(),
      {
        id: "more",
        type: "link-button",
        variant: "secondary",
        href: "https://example.com/event-details",
        label: t("Event details", "تفاصيل الفعالية"),
        visibleIn: ["prequeue", "waiting", "paused", "ended"],
      },
      {
        id: "notice",
        type: "notice",
        status: "success",
        visibleIn: ["waiting"],
        title: t("Your place is saved", "مكانك محفوظ"),
        body: t(
          "You can come back to this page at any time.",
          "يمكنك العودة إلى هذه الصفحة في أي وقت.",
        ),
      },
    ],
    aside: [],
    footer: [
      { id: "sp", type: "spacer", size: "md" },
      {
        id: "strip",
        type: "logo-strip",
        title: t("Official partners", "الشركاء الرسميون"),
        assets: [asset("partner-a"), asset("partner-b"), asset("partner-c")],
      },
    ],
  },
});
