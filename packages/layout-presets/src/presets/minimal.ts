import { asset } from "../assets.ts";
import { doc, t } from "../helpers.ts";

const colors = {
  accent: "#111827",
  accentForeground: "#ffffff",
  background: "#ffffff",
  surface: "#fafafa",
  foreground: "#111827",
};

/** Nothing but a logo and the status: white, sparse, square-ish. */
export const minimal = doc({
  layoutId: "preset-minimal",
  name: "Minimal",
  mode: "theme",
  theme: { colorScheme: "light", light: colors, radius: "sm", font: "default" },
  branding: { showPoweredBy: false, logo: asset("minimal-logo") },
  copy: {
    "waiting.dontClose": t("Please keep this page open.", "يرجى إبقاء هذه الصفحة مفتوحة."),
    "prequeue.body": t("We will let you in when the doors open.", "سندخلك عند فتح الأبواب."),
  },
});
