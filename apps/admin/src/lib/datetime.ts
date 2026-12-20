import {
  fromAbsolute,
  now,
  parseAbsolute,
  toZoned,
  type ZonedDateTime,
} from "@internationalized/date";
import { intlLocale } from "../i18n/index.ts";

/** Intl for ar inserts RLM/ALM marks that fight a surrounding dir="ltr" isolate. */
const BIDI_MARKS = /[\u200e\u200f\u061c]/g;

export const DEFAULT_TZ = "Africa/Cairo";

/** ISO instant → ZonedDateTime in `tz` (null-safe). */
export function isoToZoned(iso: string | null, tz: string): ZonedDateTime | null {
  if (!iso) return null;
  try {
    return parseAbsolute(iso, tz);
  } catch {
    return null;
  }
}

/** ZonedDateTime → ISO instant (UTC, `Z`). */
export function zonedToIso(z: ZonedDateTime | null): string | null {
  return z ? new Date(z.toDate()).toISOString() : null;
}

/** Keep the same wall-clock time but change the timezone (used when the room tz changes). */
export function retimezone(iso: string | null, tz: string): string | null {
  const z = isoToZoned(iso, tz);
  return z ? zonedToIso(z) : iso;
}

export { fromAbsolute, now, toZoned };

export function formatDateTime(iso: string | null, tz = DEFAULT_TZ, locale = intlLocale()): string {
  if (!iso) return "—";
  return new Intl.DateTimeFormat(locale, {
    timeZone: tz,
    dateStyle: "medium",
    timeStyle: "short",
  })
    .format(new Date(iso))
    .replace(BIDI_MARKS, "");
}

export function formatTime(iso: string, tz = DEFAULT_TZ, locale = intlLocale()): string {
  return new Intl.DateTimeFormat(locale, {
    timeZone: tz,
    hour: "2-digit",
    minute: "2-digit",
  })
    .format(new Date(iso))
    .replace(BIDI_MARKS, "");
}
