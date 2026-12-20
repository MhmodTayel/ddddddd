import type { Bilingual } from "@flowgate/protocol";
import { ar } from "./ar.ts";
import { en, type Strings } from "./en.ts";

export type Lang = "en" | "ar";
export type { Strings };

const LANG_KEY = "flowgate:admin:lang";
const TABLES: Record<Lang, Strings> = { en, ar };

function initialLang(): Lang {
  try {
    const q = new URLSearchParams(location.search).get("lang");
    if (q === "ar" || q === "en") return q;
    const s = localStorage.getItem(LANG_KEY);
    if (s === "ar" || s === "en") return s;
  } catch {
    // no storage / no location (tests): fall through
  }
  return "en";
}

let current: Lang = initialLang();
const listeners = new Set<() => void>();

/** Applies `<html lang dir>` (also used on first paint). */
export function applyDocumentLang(l: Lang = current): void {
  if (typeof document === "undefined") return;
  document.documentElement.lang = l;
  document.documentElement.dir = l === "ar" ? "rtl" : "ltr";
}

export const getLang = (): Lang => current;
export const isRtl = (): boolean => current === "ar";

export function setLang(l: Lang): void {
  if (l === current) return;
  current = l;
  try {
    localStorage.setItem(LANG_KEY, l);
  } catch {
    // ignore: the choice then lasts for this page load
  }
  applyDocumentLang(l);
  for (const fn of listeners) fn();
}

export function subscribeLang(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/**
 * The current language's strings. A live view: `t.rooms.title` is resolved on every access, so
 * the App remounts its tree on a language change (see `App.tsx`) and nothing stale remains. Do not
 * cache `t.x` in module-level constants.
 */
export const t: Strings = new Proxy({} as Strings, {
  get: (_target, key) => TABLES[current][key as keyof Strings],
});

/** The text of a bilingual pair in the UI language (falls back to the other when empty). */
export function localized(b: Bilingual | null | undefined): string {
  if (!b) return "";
  const [a, o] = current === "ar" ? [b.ar, b.en] : [b.en, b.ar];
  return a.trim() ? a : o;
}

/**
 * Locale for Intl and react-aria. Digits stay Western (0-9) in Arabic: the `-u-nu-latn` extension
 * (operations staff read ticket counts, ids and times in the same digits as the data plane logs).
 */
export const intlLocale = (): string => (current === "ar" ? "ar-EG-u-nu-latn" : "en-GB");

applyDocumentLang();
