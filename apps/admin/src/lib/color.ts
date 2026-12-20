import { contrast } from "@flowgate/layout-presets";

const HEX = /^#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?$/;
const OKLCH = /^oklch\(\s*([0-9.]+)(%?)\s+([0-9.]+)\s+([0-9.]+)(?:deg)?\s*(?:\/\s*[0-9.%]+\s*)?\)$/;

const clamp01 = (n: number) => Math.min(1, Math.max(0, n));
const enc = (c: number) => {
  const v = clamp01(c);
  return v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055;
};
const hex2 = (n: number) =>
  Math.round(clamp01(n) * 255)
    .toString(16)
    .padStart(2, "0");

/** `#rrggbb` / `#rrggbbaa` / `oklch(L C H)` → `#rrggbb`; null if not a valid contract colour. */
export function toHex(color: string | undefined): string | null {
  if (!color) return null;
  if (HEX.test(color)) return color.slice(0, 7).toLowerCase();
  const m = OKLCH.exec(color.trim());
  if (!m) return null;
  let L = Number(m[1]);
  if (m[2] === "%") L /= 100;
  const C = Number(m[3]);
  const h = (Number(m[4]) * Math.PI) / 180;
  const a = C * Math.cos(h);
  const b = C * Math.sin(h);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const mm = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const r = 4.0767416621 * l - 3.3077115913 * mm + 0.2309699292 * s;
  const g = -1.2684380046 * l + 2.6097574011 * mm - 0.3413193965 * s;
  const bl = -0.0041960863 * l - 0.7034186147 * mm + 1.707614701 * s;
  return `#${hex2(enc(r))}${hex2(enc(g))}${hex2(enc(bl))}`;
}

/** WCAG contrast ratio between two contract colours, or null if either is unparsable. */
export function contrastRatio(a: string | undefined, b: string | undefined): number | null {
  if (!a || !b || !toHex(a) || !toHex(b)) return null;
  return contrast(a, b);
}

export type ContrastLevel = "ok" | "warn" | "block";

/** doc 45 §9: warn below 4.5:1 (AA), block a publish below 3:1. */
export function contrastLevel(ratio: number | null): ContrastLevel {
  if (ratio === null) return "ok";
  if (ratio < 3) return "block";
  if (ratio < 4.5) return "warn";
  return "ok";
}

/** Linear mix of two `#rrggbb` colours (`t` = 0 → a, 1 → b). */
export function mixHex(a: string, b: string, t: number): string {
  const pa = toHex(a) ?? "#000000";
  const pb = toHex(b) ?? "#000000";
  const ch = (h: string, i: number) => Number.parseInt(h.slice(1 + i * 2, 3 + i * 2), 16);
  return `#${[0, 1, 2]
    .map((i) =>
      Math.round(ch(pa, i) + (ch(pb, i) - ch(pa, i)) * t)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}
