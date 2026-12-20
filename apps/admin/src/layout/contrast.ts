import type { ThemeColors } from "@flowgate/protocol";
import { contrastRatio, mixHex, toHex } from "../lib/color.ts";

export type Scheme = "light" | "dark";

/** Defaults the queue page applies when a theme omits a colour (kept in step with `ThemeEditor`). */
export const THEME_DEFAULTS: Record<Scheme, Required<Omit<ThemeColors, "accent">>> = {
  light: {
    background: "#ffffff",
    surface: "#ffffff",
    foreground: "#18181b",
    muted: "#71717a",
    accentForeground: "#ffffff",
    success: "#17c964",
  },
  dark: {
    background: "#18181b",
    surface: "#27272a",
    foreground: "#fafafa",
    muted: "#a1a1aa",
    accentForeground: "#000000",
    success: "#17c964",
  },
};

export type PairId =
  "text" | "textSurface" | "secondary" | "secondarySurface" | "button" | "accent";

export interface ContrastPair {
  id: PairId;
  /** Token the "fix" suggestion changes (the foreground side). */
  fixKey: keyof ThemeColors | null;
  fg: string;
  bg: string;
  ratio: number | null;
  /** WCAG 2.2 AA minimum: 4.5 for text, 3 for UI components (1.4.11). */
  min: number;
  pass: boolean;
}

/** Every text/background (and button/accent) pair of one colour scheme, with its WCAG AA result. */
export function contrastPairs(colors: ThemeColors, scheme: Scheme): ContrastPair[] {
  const d = THEME_DEFAULTS[scheme];
  const bg = colors.background ?? d.background;
  const surface = colors.surface ?? d.surface;
  const fg = colors.foreground ?? d.foreground;
  const muted = colors.muted ?? d.muted;
  const onAccent = colors.accentForeground ?? d.accentForeground;
  const mk = (
    id: PairId,
    fixKey: keyof ThemeColors | null,
    a: string,
    b: string,
    min: number,
  ): ContrastPair => {
    const ratio = contrastRatio(a, b);
    return { id, fixKey, fg: a, bg: b, ratio, min, pass: ratio === null || ratio >= min };
  };
  return [
    mk("text", "foreground", fg, bg, 4.5),
    mk("textSurface", "foreground", fg, surface, 4.5),
    mk("secondary", "muted", muted, bg, 4.5),
    mk("secondarySurface", "muted", muted, surface, 4.5),
    mk("button", "accentForeground", onAccent, colors.accent, 4.5),
    mk("accent", null, colors.accent, bg, 3),
  ];
}

/**
 * Nearest colour to `fg` (mixed towards black or white, whichever reaches the contrast sooner)
 * that meets `min` against `bg`. Null when `fg` or `bg` is not a valid colour.
 */
export function suggestForeground(fg: string, bg: string, min: number): string | null {
  const f = toHex(fg);
  const b = toHex(bg);
  if (!f || !b) return null;
  for (const target of ["#000000", "#ffffff"] as const) {
    if ((contrastRatio(target, b) ?? 0) < min) continue;
    for (let i = 0; i <= 20; i++) {
      const c = mixHex(f, target, i / 20);
      if ((contrastRatio(c, b) ?? 0) >= min) return c;
    }
  }
  // Neither extreme works (mid-grey backgrounds at 4.5): take the better extreme.
  const black = contrastRatio("#000000", b) ?? 0;
  const white = contrastRatio("#ffffff", b) ?? 0;
  return black >= white ? "#000000" : "#ffffff";
}
