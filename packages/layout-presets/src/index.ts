import { PRESET_ASSET_BASE } from "./assets.ts";
import { classic } from "./presets/classic.ts";
import { concert } from "./presets/concert.ts";
import { heroBanner } from "./presets/hero-banner.ts";
import { htmlStarter } from "./presets/html-starter.ts";
import { infoSidebar } from "./presets/info-sidebar.ts";
import { minimal } from "./presets/minimal.ts";
import { partners } from "./presets/partners.ts";
import { stadiumNight } from "./presets/stadium-night.ts";
import type { LayoutPreset } from "./types.ts";

export { ASSET_MANIFEST, asset, PRESET_ASSET_BASE, withAssetOrigin } from "./assets.ts";
export { contrast, luminance } from "./color.ts";
export type { LayoutPreset } from "./types.ts";

const p = (
  id: string,
  doc: LayoutPreset["doc"],
  name: LayoutPreset["name"],
  description: LayoutPreset["description"],
  tags: string[],
): LayoutPreset => ({
  id,
  name,
  description,
  tags,
  mode: doc.mode,
  doc,
  thumbnail: `${PRESET_ASSET_BASE}/thumbnails/${id}.webp`,
});

/** Ready-made, original waiting-room themes. Each is a valid, publishable `LayoutDoc`. */
export const PRESETS: LayoutPreset[] = [
  p(
    "classic",
    classic,
    { en: "Classic", ar: "كلاسيكي" },
    {
      en: "The FlowGate default: calm, neutral, light and dark.",
      ar: "التصميم الافتراضي في FlowGate: هادئ ومحايد، فاتح وداكن.",
    },
    ["default", "neutral", "theme"],
  ),
  p(
    "stadium-night",
    stadiumNight,
    { en: "Stadium night", ar: "ليلة الملعب" },
    {
      en: "Sports events: dark, floodlit pitch background and a bold accent.",
      ar: "للفعاليات الرياضية: داكن بخلفية ملعب مضاء ولون مميز جريء.",
    },
    ["sports", "dark", "background"],
  ),
  p(
    "concert",
    concert,
    { en: "Concert", ar: "حفل موسيقي" },
    {
      en: "Concerts and shows: vivid stage-light gradient, hero heading and FAQ.",
      ar: "للحفلات والعروض: تدرج ألوان نابض بالحياة وعنوان رئيسي وأسئلة شائعة.",
    },
    ["music", "dark", "blocks"],
  ),
  p(
    "minimal",
    minimal,
    { en: "Minimal", ar: "بسيط" },
    {
      en: "White and sparse: only your logo and the queue status.",
      ar: "أبيض وهادئ: شعارك وحالة الطابور فقط.",
    },
    ["light", "minimal", "theme"],
  ),
  p(
    "hero-banner",
    heroBanner,
    { en: "Hero banner", ar: "لافتة رئيسية" },
    {
      en: "A wide banner image on top, then the status, a notice and an FAQ.",
      ar: "صورة لافتة عريضة في الأعلى ثم الحالة وتنبيه وأسئلة شائعة.",
    },
    ["light", "image", "blocks"],
  ),
  p(
    "info-sidebar",
    infoSidebar,
    { en: "Info sidebar", ar: "شريط معلومات جانبي" },
    {
      en: "Status in the main column; how it works, rules and FAQ in a side column.",
      ar: "الحالة في العمود الرئيسي، وطريقة العمل والقواعد والأسئلة في عمود جانبي.",
    },
    ["light", "two-column", "blocks"],
  ),
  p(
    "partners",
    partners,
    { en: "Partners", ar: "الشركاء" },
    {
      en: "A sponsor logo strip in the footer and a link button.",
      ar: "شريط شعارات الرعاة في التذييل وزر رابط.",
    },
    ["light", "sponsors", "blocks"],
  ),
  p(
    "html-starter",
    htmlStarter,
    { en: "HTML starter", ar: "قالب HTML مبدئي" },
    {
      en: "A commented HTML/CSS template using every slot. Copy it for custom designs.",
      ar: "قالب HTML/CSS موثّق يستخدم كل الخانات. انسخه لبناء تصاميم مخصصة.",
    },
    ["html", "developer", "template"],
  ),
];

export const getPreset = (id: string): LayoutPreset | undefined => PRESETS.find((x) => x.id === id);
