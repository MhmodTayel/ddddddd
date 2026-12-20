import { LAYOUT_SCHEMA_VERSION, type LayoutDoc, type ThemeTokens } from "@flowgate/protocol";

/** The doc-45 look: indigo gate accent, HeroUI success green, 0.75rem radius. */
export const DEFAULT_THEME: ThemeTokens = {
  colorScheme: "system",
  light: {
    accent: "oklch(0.52 0.2 272)",
    accentForeground: "oklch(0.99 0 0)",
    background: "oklch(0.975 0.004 272)",
  },
  dark: {
    accent: "oklch(0.7 0.15 272)",
    accentForeground: "oklch(0.18 0.02 272)",
  },
  radius: "lg",
  font: "default",
};

export const DEFAULT_LAYOUT: LayoutDoc = {
  schema: LAYOUT_SCHEMA_VERSION,
  layoutId: "default",
  version: 1,
  name: "Flowgate default",
  mode: "theme",
  defaultLocale: "en",
  locales: ["en", "ar"],
  theme: DEFAULT_THEME,
  branding: { showPoweredBy: false },
  copy: {},
  publishedAt: "2026-01-01T00:00:00.000Z",
};
