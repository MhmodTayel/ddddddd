import type { AssetRef, Branding, LayoutDoc, ThemeColors, ThemeTokens } from "@flowgate/protocol";
import { DEFAULT_THEME } from "./defaults.ts";

const HEX = /^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const NUM = "[0-9]*\\.?[0-9]+";
const OKLCH = new RegExp(
  `^oklch\\(\\s*${NUM}%?\\s+${NUM}\\s+${NUM}(?:deg)?\\s*(?:/\\s*${NUM}%?\\s*)?\\)$`,
);

/** `#rrggbb`, `#rrggbbaa` or `oklch(L C H [/ a])`: the same formats the publisher accepts. */
export function isValidColor(value: unknown): value is string {
  return typeof value === "string" && value.length <= 64 && (HEX.test(value) || OKLCH.test(value));
}

let localAssetPrefixes: string[] = [];
/** Mock mode only: also accept this exact same-origin prefix (sample assets served by Vite). */
export function allowLocalAssets(prefix: string | string[] | null): void {
  localAssetPrefixes = prefix === null ? [] : Array.isArray(prefix) ? prefix : [prefix];
}

/** Absolute https URL without characters that could break out of `url("…")`. */
export function isSafeHttpsUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2048) return false;
  if (!/^[^\s"'()<>\\]+$/.test(value)) return false;
  if (value.startsWith("https://")) return value.length > 8;
  return localAssetPrefixes.some((p) => value.startsWith(p));
}

const RADIUS: Record<ThemeTokens["radius"], string> = {
  none: "0rem",
  sm: "0.25rem",
  md: "0.5rem",
  lg: "0.75rem",
  xl: "1rem",
};

const FONT_STACKS: Record<ThemeTokens["font"], string> = {
  default: `"Inter", "IBM Plex Sans Arabic", system-ui, sans-serif`,
  inter: `"Inter", "IBM Plex Sans Arabic", system-ui, sans-serif`,
  "ibm-plex-sans-arabic": `"IBM Plex Sans Arabic", "Inter", system-ui, sans-serif`,
  // Not bundled on the first screen yet: fall back to the system stack until self-hosted.
  cairo: `"Cairo", "IBM Plex Sans Arabic", "Inter", system-ui, sans-serif`,
  tajawal: `"Tajawal", "IBM Plex Sans Arabic", "Inter", system-ui, sans-serif`,
};

const COLOR_VARS: [keyof ThemeColors, string][] = [
  ["accent", "--accent"],
  ["accentForeground", "--accent-foreground"],
  ["background", "--background"],
  ["surface", "--surface"],
  ["foreground", "--foreground"],
  ["muted", "--muted"],
  ["success", "--success"],
];

/** Only valid colours survive; invalid ones are dropped so the default shows through. */
export function sanitizeColors(colors: Partial<ThemeColors> | undefined): Partial<ThemeColors> {
  const out: Partial<ThemeColors> = {};
  if (!colors) return out;
  for (const [key] of COLOR_VARS) {
    const v = colors[key];
    if (isValidColor(v)) out[key] = v;
  }
  return out;
}

function colorDecls(colors: Partial<ThemeColors>): string {
  return COLOR_VARS.flatMap(([key, cssVar]) => {
    const v = colors[key];
    return v ? [`${cssVar}:${v};`] : [];
  }).join("");
}

function safeAsset(asset: AssetRef | undefined): string | null {
  return asset && isSafeHttpsUrlAsset(asset) ? asset.url : null;
}
const isSafeHttpsUrlAsset = (a: AssetRef) => isSafeHttpsUrl(a.url);

function bgRule(selector: string, url: string, bg: NonNullable<Branding["background"]>): string {
  const size = bg.fit === "tile" ? "auto" : bg.fit;
  const repeat = bg.fit === "tile" ? "repeat" : "no-repeat";
  return `${selector}{background-image:url("${url}");background-size:${size};background-repeat:${repeat};background-position:${bg.position === "center" ? "center" : `center ${bg.position}`};}`;
}

/**
 * Pure: LayoutDoc → CSS text. Every interpolated value is validated first (colour grammar,
 * https URL without quotes/parens, enum lookups, clamped numbers), so the output is injection-safe.
 */
export function buildThemeCss(doc: Pick<LayoutDoc, "theme" | "branding">): string {
  const theme = doc.theme ?? DEFAULT_THEME;
  const light = { ...sanitizeColors(DEFAULT_THEME.light), ...sanitizeColors(theme.light) };
  const dark = { ...sanitizeColors(DEFAULT_THEME.dark), ...sanitizeColors(theme.dark) };
  const radius = RADIUS[theme.radius] ?? RADIUS.lg;
  const font = FONT_STACKS[theme.font] ?? FONT_STACKS.default;

  let css = `:root{--radius:${radius};--fg-font:${font};}`;
  css += `:root:not(.dark){${colorDecls(light)}}`;
  css += `html.dark{${colorDecls(dark)}}`;

  const bg = doc.branding?.background;
  if (bg) {
    const overlay = Math.min(0.9, Math.max(0, Number(bg.overlay) || 0));
    const blur = Math.min(24, Math.max(0, Math.round(Number(bg.blur) || 0)));
    const bgColor = isValidColor(bg.color) ? bg.color : null;
    const img = safeAsset(bg.image);
    const imgDark = safeAsset(bg.imageDark) ?? img;
    if (bgColor) css += `.fg-bg{background-color:${bgColor};}`;
    if (img) css += bgRule(".fg-bg", img, bg);
    if (imgDark) css += bgRule("html.dark .fg-bg", imgDark, bg);
    css += `.fg-bg{filter:blur(${blur}px);${blur ? "inset:-32px;" : ""}}`;
    css += `.fg-bg-scrim{background:color-mix(in oklab, var(--background) ${Math.round(overlay * 100)}%, transparent);}`;
    css += `.fg-has-bg main,.fg-has-bg header{position:relative;}`;
  }
  return css;
}

export const hasBackground = (doc: Pick<LayoutDoc, "branding">): boolean => {
  const bg = doc.branding?.background;
  return Boolean(bg && (safeAsset(bg.image) || safeAsset(bg.imageDark) || isValidColor(bg.color)));
};

export function resolveScheme(
  theme: ThemeTokens | undefined,
  systemDark: boolean,
): "light" | "dark" {
  const s = theme?.colorScheme ?? "system";
  return s === "system" ? (systemDark ? "dark" : "light") : s === "dark" ? "dark" : "light";
}

const STYLE_ID = "fg-theme";

/** Browser side effect: (re)writes the `<style id="fg-theme">` element and the `dark` class. */
export function applyTheme(
  doc: Pick<LayoutDoc, "theme" | "branding">,
  systemDark: boolean,
  root: HTMLElement = document.documentElement,
): void {
  const scheme = resolveScheme(doc.theme, systemDark);
  root.classList.toggle("dark", scheme === "dark");
  root.dataset.theme = scheme;
  let el = document.getElementById(STYLE_ID) as HTMLStyleElement | null;
  if (!el) {
    el = document.createElement("style");
    el.id = STYLE_ID;
    document.head.appendChild(el);
  }
  el.textContent = buildThemeCss(doc);
}
