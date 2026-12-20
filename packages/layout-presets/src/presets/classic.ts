import { doc, t } from "../helpers.ts";

/** The FlowGate default look: calm indigo, soft neutral surfaces, follows the system scheme. */
export const classic = doc({
  layoutId: "preset-classic",
  name: "Classic",
  mode: "theme",
  theme: {
    colorScheme: "system",
    light: {
      accent: "oklch(0.52 0.2 272)",
      accentForeground: "oklch(0.99 0 0)",
      background: "oklch(0.985 0.003 272)",
      surface: "#ffffff",
      foreground: "oklch(0.21 0.006 286)",
    },
    dark: {
      accent: "oklch(0.7 0.15 272)",
      accentForeground: "oklch(0.18 0.02 272)",
      background: "oklch(0.15 0.01 272)",
      surface: "oklch(0.21 0.012 272)",
      foreground: "oklch(0.97 0.003 272)",
    },
    radius: "lg",
    font: "default",
  },
  branding: { showPoweredBy: true },
  copy: {
    "prequeue.body": t(
      "The waiting room opens soon. Everyone who is here at the start has the same chance.",
      "تفتح غرفة الانتظار قريبًا. كل من يكون هنا عند البداية لديه الفرصة نفسها.",
    ),
    "waiting.dontClose": t(
      "Keep this page open. We are holding your place.",
      "أبقِ هذه الصفحة مفتوحة. نحن نحجز مكانك.",
    ),
  },
});
