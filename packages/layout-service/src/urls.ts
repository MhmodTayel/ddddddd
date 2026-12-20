import type { LayoutPolicy } from "./types.ts";

/** Same character class the queue page requires of every URL it interpolates (theme.ts). */
const SAFE_URL_CHARS = /^[^\s"'()<>\\]+$/;
const MAX_URL = 2048;

function isLocalhostHost(host: string): boolean {
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
}

/** Normalised origin of the policy, or null when the policy itself is unusable. */
export function policyOrigin(policy: LayoutPolicy): string | null {
  try {
    const u = new URL(policy.assetOrigin);
    if (u.username || u.password) return null;
    if (u.protocol === "https:") return u.origin;
    if (u.protocol === "http:" && isLocalhostHost(u.hostname)) return u.origin;
    return null;
  } catch {
    return null;
  }
}

/** An asset URL: starts with the asset origin followed by `/`, no credentials, URL-safe chars. */
export function isAssetUrl(value: unknown, policy: LayoutPolicy): value is string {
  if (typeof value !== "string" || value.length > MAX_URL || !SAFE_URL_CHARS.test(value)) {
    return false;
  }
  const origin = policyOrigin(policy);
  if (!origin || !value.startsWith(`${origin}/`)) return false;
  try {
    const u = new URL(value);
    return u.origin === origin && !u.username && !u.password;
  } catch {
    return false;
  }
}

/** A link: https only, host on the allowlist, no credentials, URL-safe chars. */
export function isAllowedLink(value: unknown, policy: LayoutPolicy): value is string {
  if (typeof value !== "string" || value.length > MAX_URL || !SAFE_URL_CHARS.test(value)) {
    return false;
  }
  if (!value.startsWith("https://")) return false;
  try {
    const u = new URL(value);
    if (u.protocol !== "https:" || u.username || u.password || !u.hostname) return false;
    const host = u.hostname.toLowerCase();
    return policy.allowedLinkHosts.some((h) => h.toLowerCase() === host);
  } catch {
    return false;
  }
}

const HEX = /^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const NUM = "[0-9]*\\.?[0-9]+";
const OKLCH = new RegExp(
  `^oklch\\(\\s*${NUM}%?\\s+${NUM}\\s+${NUM}(?:deg)?\\s*(?:/\\s*${NUM}%?\\s*)?\\)$`,
);

/** `#rrggbb`, `#rrggbbaa` or `oklch(L C H [/ a])`: identical grammar to the queue page. */
export function isValidColor(value: unknown): value is string {
  return typeof value === "string" && value.length <= 64 && (HEX.test(value) || OKLCH.test(value));
}

/** True when `s` contains a C0 control character (U+0000–U+001F). */
export function hasControlChars(s: string): boolean {
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) < 32) return true;
  return false;
}

export function stripControlChars(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) >= 32) out += s.charAt(i);
  return out;
}
