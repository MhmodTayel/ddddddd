import {
  LAYOUT_LIMITS,
  LAYOUT_SCHEMA_VERSION,
  type LayoutBlock,
  type LayoutDoc,
  type SlotName,
} from "@flowgate/protocol";
import { countQueueStatus, REGIONS } from "./blocks.ts";
import { DEFAULT_LAYOUT } from "./defaults.ts";
import { isSafeHttpsUrl } from "./theme.ts";

const BLOCK_TYPES = new Set([
  "queue-status",
  "logo",
  "heading",
  "text",
  "image",
  "notice",
  "countdown",
  "faq",
  "link-button",
  "logo-strip",
  "divider",
  "spacer",
]);
const SLOTS = new Set<SlotName>([
  "queue-status",
  "countdown",
  "notice",
  "language-switch",
  "leave-button",
  "queue-id",
]);

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Client-side re-check of the publisher's CSS rules (defence in depth). */
export function isSafeCss(css: unknown): css is string {
  if (typeof css !== "string" || css.length > LAYOUT_LIMITS.cssBytes) return false;
  if (
    /@import|expression\s*\(|javascript:|<\/?style|<script|behavior\s*:|-moz-binding/i.test(css)
  ) {
    return false;
  }
  for (const m of css.matchAll(/url\(\s*(['"]?)(.*?)\1\s*\)/gi)) {
    if (!isSafeHttpsUrl(m[2] ?? "")) return false;
  }
  return true;
}

function cleanBlocks(list: unknown): LayoutBlock[] | null {
  if (!Array.isArray(list) || list.length > LAYOUT_LIMITS.blocksPerRegion) return null;
  const out: LayoutBlock[] = [];
  for (const b of list) {
    if (!isObj(b) || typeof b.type !== "string" || typeof b.id !== "string") return null;
    // Unknown block types (newer publisher) are skipped, not fatal.
    if (BLOCK_TYPES.has(b.type)) out.push(b as unknown as LayoutBlock);
  }
  return out;
}

/** The HTML for `locale` must host the status widget: a slot element must exist in it. */
function htmlHasStatusSlot(html: string): boolean {
  return /<flowgate-slot\b[^>]*\bname\s*=\s*["']queue-status["']/i.test(html);
}

/**
 * Structural validation of an untrusted layout document. Returns the (cleaned) document or `null`.
 * Colour formats are validated later by `buildThemeCss` (invalid colours fall back individually).
 */
export function parseLayout(input: unknown): LayoutDoc | null {
  if (!isObj(input) || input.schema !== LAYOUT_SCHEMA_VERSION) return null;
  if (typeof input.layoutId !== "string" || typeof input.version !== "number") return null;
  if (!isObj(input.theme) || !isObj(input.theme.light)) return null;
  if (input.defaultLocale !== "en" && input.defaultLocale !== "ar") return null;
  const doc = input as unknown as LayoutDoc;
  const base = {
    ...doc,
    branding: isObj(doc.branding) ? doc.branding : { showPoweredBy: false },
    copy: isObj(doc.copy) ? doc.copy : {},
  };

  if (doc.mode === "theme") return base;

  if (doc.mode === "blocks") {
    if (!isObj(doc.page)) return null;
    const page = { ...doc.page };
    if (page.arrangement !== "single" && page.arrangement !== "main-aside") return null;
    let total = 0;
    for (const region of REGIONS) {
      const cleaned = cleanBlocks(page[region]);
      if (!cleaned) return null;
      page[region] = cleaned;
      total += cleaned.length;
    }
    if (total > LAYOUT_LIMITS.blocksTotal) return null;
    if (countQueueStatus(page) !== 1) return null;
    return { ...base, page };
  }

  if (doc.mode === "html") {
    const t = doc.template;
    if (!isObj(t) || !isObj(t.html) || !isSafeCss(t.css) || !Array.isArray(t.slots)) return null;
    const slots = t.slots.filter((s): s is SlotName => SLOTS.has(s as SlotName));
    if (!slots.includes("queue-status")) return null;
    const html = t.html as Record<string, unknown>;
    const texts = Object.values(html);
    if (texts.length === 0) return null;
    for (const h of texts) {
      if (typeof h !== "string" || h.length > LAYOUT_LIMITS.htmlBytesPerLocale) return null;
      if (!htmlHasStatusSlot(h)) return null;
    }
    return { ...base, template: { ...t, slots } };
  }
  return null;
}

/** Any problem → the built-in default layout. The queue status must always be visible. */
export function safeLayout(input: unknown): LayoutDoc {
  try {
    return parseLayout(input) ?? DEFAULT_LAYOUT;
  } catch {
    return DEFAULT_LAYOUT;
  }
}
