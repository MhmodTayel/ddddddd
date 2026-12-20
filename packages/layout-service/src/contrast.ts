import { contrast } from "@flowgate/layout-presets";
import type { LayoutDoc, ThemeColors, ValidationIssue } from "@flowgate/protocol";

type Scheme = "light" | "dark";

/**
 * What the queue page falls back to for an unset token: HeroUI's own palette
 * (accent/accentForeground/background come from the page's default theme).
 */
const FALLBACK: Record<Scheme, Required<Omit<ThemeColors, "success">>> = {
  light: {
    accent: "oklch(0.52 0.2 272)",
    accentForeground: "oklch(0.99 0 0)",
    background: "oklch(0.975 0.004 272)",
    surface: "oklch(1 0 0)",
    foreground: "oklch(0.2103 0.0059 285.89)",
    muted: "oklch(0.5517 0.0138 285.94)",
  },
  dark: {
    accent: "oklch(0.7 0.15 272)",
    accentForeground: "oklch(0.18 0.02 272)",
    background: "oklch(0.12 0.005 285.823)",
    surface: "oklch(0.2103 0.0059 285.885)",
    foreground: "oklch(0.9911 0 0)",
    muted: "oklch(0.705 0.015 286.067)",
  },
};

function schemesShown(doc: LayoutDoc): Scheme[] {
  const s = doc.theme?.colorScheme;
  if (s === "light") return ["light"];
  if (s === "dark") return ["dark"];
  return doc.theme?.dark ? ["light", "dark"] : ["light"];
}

function tokens(doc: LayoutDoc, scheme: Scheme): Required<Omit<ThemeColors, "success">> {
  const useDark = scheme === "dark" && doc.theme.dark !== undefined;
  const own = useDark ? doc.theme.dark : doc.theme.light;
  // Dark requested without dark tokens: the light tokens are what the author wrote.
  const out = { ...FALLBACK[useDark || scheme === "light" ? scheme : "light"] };
  for (const key of Object.keys(out) as (keyof typeof out)[]) {
    const v = own?.[key];
    if (typeof v === "string") out[key] = v;
  }
  return out;
}

function ratio(a: string, b: string): number | null {
  try {
    const r = contrast(a, b);
    return Number.isFinite(r) ? r : null;
  } catch {
    return null; // invalid colour: reported by the format check
  }
}

interface Pair {
  label: string;
  fg: keyof Required<ThemeColors>;
  bg: keyof Required<ThemeColors>;
  text: boolean;
}
const PAIRS: Pair[] = [
  { label: "text on background", fg: "foreground", bg: "background", text: true },
  { label: "text on surface", fg: "foreground", bg: "surface", text: true },
  { label: "muted text on background", fg: "muted", bg: "background", text: true },
  { label: "muted text on surface", fg: "muted", bg: "surface", text: true },
  { label: "accent foreground on accent", fg: "accentForeground", bg: "accent", text: true },
  { label: "accent on background", fg: "accent", bg: "background", text: false },
];

/** WCAG contrast checks for every colour scheme the layout shows. */
export function contrastIssues(doc: LayoutDoc): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (!doc?.theme?.light) return issues;
  for (const scheme of schemesShown(doc)) {
    const t = tokens(doc, scheme) as Record<string, string>;
    for (const p of PAIRS) {
      const r = ratio(t[p.fg] ?? "", t[p.bg] ?? "");
      if (r === null) continue;
      const path = `theme.${scheme}`;
      const shown = `${r.toFixed(2)}:1`;
      if (r < 3) {
        issues.push({
          path,
          code: "CONTRAST_LOW",
          severity: "error",
          message: `${scheme}: ${p.label} is ${shown}, below the 3:1 minimum.`,
        });
      } else if (p.text && r < 4.5) {
        issues.push({
          path,
          code: "CONTRAST_BELOW_AA",
          severity: "warning",
          message: `${scheme}: ${p.label} is ${shown}, below the 4.5:1 recommended for text.`,
        });
      }
    }
  }
  return issues;
}
