import {
  type ZonedDateTime,
  parseAbsolute,
  toZoned,
  now,
  fromAbsolute,
} from "@internationalized/date";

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

export { toZoned, now, fromAbsolute };

export function formatDateTime(iso: string | null, tz = DEFAULT_TZ, locale = "en-GB"): string {
  if (!iso) return "—";
  return new Intl.DateTimeFormat(locale, {
    timeZone: tz,
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(iso));
}

export function formatTime(iso: string, tz = DEFAULT_TZ): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(iso));
}
