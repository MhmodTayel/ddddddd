import { asset } from "../assets.ts";
import { doc, statusBlock, t } from "../helpers.ts";

const colors = {
  accent: "#0f766e",
  accentForeground: "#ffffff",
  background: "#f7faf9",
  surface: "#ffffff",
  foreground: "#0f172a",
};

/** Banner first: a wide picture, then the status, then a notice and an FAQ. */
export const heroBanner = doc({
  layoutId: "preset-hero-banner",
  name: "Hero banner",
  mode: "blocks",
  theme: { colorScheme: "light", light: colors, radius: "xl", font: "default" },
  branding: { showPoweredBy: true, logo: asset("hero-banner-logo") },
  copy: {},
  page: {
    arrangement: "single",
    header: [{ id: "logo", type: "logo", size: "md" }],
    main: [
      { id: "banner", type: "image", asset: asset("hero-banner"), rounded: true },
      {
        id: "title",
        type: "heading",
        level: 1,
        text: t("You are in the waiting room", "أنت في غرفة الانتظار"),
      },
      statusBlock(),
      {
        id: "notice",
        type: "notice",
        status: "warning",
        visibleIn: ["prequeue", "waiting", "paused"],
        title: t("One tab, one device", "علامة تبويب واحدة، جهاز واحد"),
        body: t(
          "Opening more tabs does not move you forward.",
          "فتح علامات تبويب أخرى لا يقدّمك في الطابور.",
        ),
      },
      {
        id: "faq",
        type: "faq",
        items: [
          {
            q: t("What happens when it is my turn?", "ماذا يحدث عندما يحين دوري؟"),
            a: t(
              "A button appears. Press it within the time shown to continue.",
              "يظهر زر. اضغط عليه خلال الوقت المعروض للمتابعة.",
            ),
          },
          {
            q: t("Is my place saved?", "هل مكاني محفوظ؟"),
            a: t(
              "Yes, on this device, even if you close the page for a moment.",
              "نعم، على هذا الجهاز، حتى لو أغلقت الصفحة لحظة.",
            ),
          },
        ],
      },
    ],
    aside: [],
    footer: [],
  },
});
