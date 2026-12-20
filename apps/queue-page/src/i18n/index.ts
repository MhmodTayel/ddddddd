import type { LayoutLocale } from "@flowgate/protocol";
import { ar } from "./ar.ts";
import { type Copy, en } from "./en.ts";

export type Lang = LayoutLocale;
export type { Copy };
export const COPY: Record<Lang, Copy> = { en, ar };

/** Locale tags: Arabic uses ar-EG so the formatter yields Arabic-Indic digits. */
export const LOCALE: Record<Lang, string> = { en: "en", ar: "ar-EG" };
export const DIR: Record<Lang, "ltr" | "rtl"> = { en: "ltr", ar: "rtl" };

export function detectLang(params: URLSearchParams, stored: string | null, nav: string): Lang {
  const q = params.get("lang");
  if (q === "ar" || q === "en") return q;
  if (stored === "ar" || stored === "en") return stored;
  return nav.toLowerCase().startsWith("ar") ? "ar" : "en";
}

export function formatNumber(lang: Lang, n: number): string {
  return new Intl.NumberFormat(LOCALE[lang]).format(n);
}

/** Two-digit countdown part (`07`), in the language's digits. */
export function pad2(lang: Lang, n: number): string {
  return new Intl.NumberFormat(LOCALE[lang], {
    minimumIntegerDigits: 2,
    useGrouping: false,
  }).format(n);
}
