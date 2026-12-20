import { asset } from "../assets.ts";
import { doc, statusBlock, t } from "../helpers.ts";

const colors = {
  accent: "#fde047",
  accentForeground: "#1a0b2e",
  background: "#14061f",
  surface: "#24103a",
  foreground: "#fff7fb",
};

/** Concerts: dark, vivid stage-light gradient, a big hero heading, the status and an FAQ. */
export const concert = doc({
  layoutId: "preset-concert",
  name: "Concert",
  mode: "blocks",
  theme: { colorScheme: "dark", light: colors, dark: colors, radius: "xl", font: "default" },
  branding: {
    showPoweredBy: true,
    logo: asset("concert-logo"),
    background: {
      color: "#14061f",
      image: asset("concert-bg"),
      fit: "cover",
      position: "center",
      overlay: 0.62,
      blur: 0,
    },
  },
  copy: {
    "waiting.dontClose": t(
      "Stay with us. The show starts when you reach the front.",
      "ابقَ معنا. يبدأ العرض عندما تصل إلى المقدمة.",
    ),
  },
  page: {
    arrangement: "single",
    header: [{ id: "logo", type: "logo", size: "md" }],
    main: [
      {
        id: "hero",
        type: "heading",
        level: 1,
        text: t("One night. One stage. Be there.", "ليلة واحدة. مسرح واحد. كن هناك."),
      },
      {
        id: "lead",
        type: "text",
        markdown: t(
          "You are in the **official waiting room**. Keep this page open and we will let you in when it is your turn.",
          "أنت في **غرفة الانتظار الرسمية**. أبقِ هذه الصفحة مفتوحة وسندخلك عندما يحين دورك.",
        ),
      },
      statusBlock(),
      {
        id: "notice",
        type: "notice",
        status: "accent",
        visibleIn: ["prequeue", "waiting"],
        title: t("Only buy from the official page", "اشترِ من الصفحة الرسمية فقط"),
        body: t(
          "Tickets sold anywhere else may be invalid.",
          "التذاكر المباعة في أي مكان آخر قد تكون غير صالحة.",
        ),
      },
      {
        id: "faq",
        type: "faq",
        items: [
          {
            q: t("Do I lose my place if I refresh?", "هل أفقد مكاني إذا حدّثت الصفحة؟"),
            a: t("No. Your place is saved on this device.", "لا. مكانك محفوظ على هذا الجهاز."),
          },
          {
            q: t("How long will I wait?", "كم سأنتظر؟"),
            a: t(
              "The estimate above updates live. It is a guide, not a promise.",
              "التقدير أعلاه يتحدث مباشرة. هو دليل وليس وعدًا.",
            ),
          },
          {
            q: t("Can I join from two devices?", "هل يمكنني الانضمام من جهازين؟"),
            a: t(
              "It will not help and may cancel your place. Use one device.",
              "لن يفيدك وقد يلغي مكانك. استخدم جهازًا واحدًا.",
            ),
          },
        ],
      },
    ],
    aside: [],
    footer: [
      {
        id: "foot",
        type: "text",
        markdown: t("Need help? Contact the organiser.", "تحتاج مساعدة؟ تواصل مع المنظّم."),
      },
    ],
  },
});
