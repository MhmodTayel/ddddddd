import { asset } from "../assets.ts";
import { doc, t } from "../helpers.ts";

const colors = {
  accent: "#c6ff3d",
  accentForeground: "#0a1230",
  background: "#070b1a",
  surface: "#101a36",
  foreground: "#f4f7ff",
};

/** Sports: always dark, full-bleed floodlit pitch behind a scrim, bold lime accent. */
export const stadiumNight = doc({
  layoutId: "preset-stadium-night",
  name: "Stadium night",
  mode: "theme",
  theme: { colorScheme: "dark", light: colors, dark: colors, radius: "xl", font: "inter" },
  branding: {
    showPoweredBy: true,
    logo: asset("stadium-night-logo"),
    background: {
      color: "#070b1a",
      image: asset("stadium-night-bg"),
      fit: "cover",
      position: "center",
      overlay: 0.62,
      blur: 0,
    },
  },
  copy: {
    "prequeue.title": t("The gates open soon", "تفتح البوابات قريبًا"),
    "prequeue.body": t(
      "Stay on this page. When the sale starts you will get a random place in line.",
      "ابقَ في هذه الصفحة. عند بدء البيع ستحصل على مكان عشوائي في الطابور.",
    ),
    "waiting.dontClose": t(
      "Do not leave the stadium. Keep this tab open to keep your seat in line.",
      "لا تغادر الملعب. أبقِ هذه الصفحة مفتوحة لتحتفظ بمكانك.",
    ),
    "yourTurn.title": t("Game on! It's your turn", "حان دورك! انطلق الآن"),
    "yourTurn.body": t(
      "Pick your seats before the timer runs out.",
      "اختر مقاعدك قبل انتهاء الوقت.",
    ),
  },
});
