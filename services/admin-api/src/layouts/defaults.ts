import { LAYOUT_SCHEMA_VERSION, type LayoutDoc, type LayoutMode } from "@flowgate/protocol";

/**
 * Minimal default layouts per mode (what the queue page renders when nothing is configured).
 * The queue page's built-in default is the source of truth; this is the smallest valid copy.
 */
export function defaultLayout(mode: LayoutMode, layoutId: string, name: string): LayoutDoc {
  const base: LayoutDoc = {
    schema: LAYOUT_SCHEMA_VERSION,
    layoutId,
    version: 0,
    name,
    mode,
    defaultLocale: "ar",
    locales: ["ar", "en"],
    theme: {
      colorScheme: "system",
      light: {
        accent: "#4338ca",
        accentForeground: "#ffffff",
        background: "#f8fafc",
        surface: "#ffffff",
        foreground: "#0f172a",
        muted: "#475569",
        success: "#15803d",
      },
      dark: {
        accent: "#a5b4fc",
        accentForeground: "#111827",
        background: "#0b1020",
        surface: "#151b30",
        foreground: "#f1f5f9",
        muted: "#aab4c8",
        success: "#4ade80",
      },
      radius: "lg",
      font: "default",
    },
    branding: { showPoweredBy: true },
    copy: {},
    publishedAt: new Date(0).toISOString(),
  };
  if (mode === "blocks") {
    base.page = {
      arrangement: "single",
      header: [{ id: "logo", type: "logo", size: "md" }],
      main: [
        {
          id: "status",
          type: "queue-status",
          show: { usersAhead: true, eta: true, progress: true, rate: false, lastUpdated: true },
        },
      ],
      aside: [],
      footer: [],
    };
  }
  if (mode === "html") {
    const slot = '<main><flowgate-slot name="queue-status"></flowgate-slot></main>';
    base.template = { html: { en: slot, ar: slot }, css: "", slots: ["queue-status"] };
  }
  return base;
}
