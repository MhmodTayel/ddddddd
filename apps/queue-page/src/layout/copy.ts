import type { CopyKey, CopyOverrides, LayoutLocale, LocalizedText } from "@flowgate/protocol";
import type { Copy } from "../i18n/en.ts";

export type CopyVarName = "usersAhead" | "eta" | "eventName" | "startsAt" | "timeLeft" | "queueId";
export type CopyVars = Partial<Record<CopyVarName, string>>;

/** The built-in string behind every overridable key. */
export const DEFAULT_COPY: Record<CopyKey, (c: Copy) => string> = {
  "page.title": (c) => c.pageTitle,
  "event.name": () => "{eventName}",
  "prequeue.title": (c) => c.pre.title,
  "prequeue.body": (c) => c.pre.body,
  "drawing.title": (c) => c.drawing.title,
  "waiting.title": (c) => c.queue.ahead,
  "waiting.body": () => "",
  "waiting.dontClose": (c) => c.queue.save,
  "paused.title": (c) => c.paused.title,
  "paused.body": (c) => c.paused.body,
  "yourTurn.title": (c) => c.turn.title,
  "yourTurn.body": (c) => c.turn.body,
  "yourTurn.cta": (c) => c.turn.cta,
  "expired.title": (c) => c.expired.title,
  "expired.body": (c) => c.expired.body,
  "ended.title": (c) => c.ended.title,
  "ended.body": (c) => c.ended.body,
  "offline.title": (c) => c.offline.title,
  "leave.confirm": (c) => c.leave.confirm,
};

/** `{name}` → value. Known names only; an unknown or unset placeholder becomes "". */
export function fillPlaceholders(text: string, vars: CopyVars, keepUnset = false): string {
  return text.replace(/\{([A-Za-z]+)\}/g, (m, name: string) =>
    Object.hasOwn(vars, name) ? (vars[name as CopyVarName] ?? "") : keepUnset ? m : "",
  );
}

/** Locale fallback chain for customer text: requested → document default → any other. */
export function pickLocalized(
  text: LocalizedText | undefined,
  locale: LayoutLocale,
  defaultLocale: LayoutLocale,
): string | undefined {
  if (!text) return undefined;
  const v = text[locale] ?? text[defaultLocale] ?? text.en ?? text.ar;
  return typeof v === "string" ? v : undefined;
}

export interface CopyContext {
  overrides: CopyOverrides;
  defaultLocale: LayoutLocale;
  strings: Record<LayoutLocale, Copy>;
}

/**
 * Copy override for `key` in `locale` (falling back to the document's default locale), else the
 * built-in i18n string. Placeholders are substituted in both.
 */
export function resolveCopy(
  key: CopyKey,
  locale: LayoutLocale,
  vars: CopyVars,
  ctx: CopyContext,
): string {
  const override = pickLocalized(ctx.overrides[key], locale, ctx.defaultLocale);
  const raw =
    override !== undefined && override.trim() !== ""
      ? override
      : DEFAULT_COPY[key](ctx.strings[locale]);
  return fillPlaceholders(raw, vars);
}
