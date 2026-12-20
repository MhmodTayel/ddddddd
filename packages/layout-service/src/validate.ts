import {
  type AssetRef,
  type BlockPage,
  type Branding,
  type CopyKey,
  type CopyOverrides,
  LAYOUT_LIMITS,
  LAYOUT_SCHEMA_VERSION,
  type LayoutBlock,
  type LayoutDoc,
  type LayoutLocale,
  type LayoutValidationResult,
  type LocalizedText,
  type QueueUiState,
  type ThemeColors,
  type ThemeTokens,
  type ValidationIssue,
} from "@flowgate/protocol";
import {
  COPY_KEYS,
  isSlotName,
  PAGE_CSS_FORBIDDEN,
  PLACEHOLDERS,
  QUEUE_UI_STATES,
  SLOT_NAMES,
} from "./constants.ts";
import { contrastIssues } from "./contrast.ts";
import { scopeTemplateCss } from "./css.ts";
import { sanitizeTemplateHtml } from "./html.ts";
import type { LayoutPolicy } from "./types.ts";
import { isAllowedLink, isAssetUrl, isValidColor, policyOrigin } from "./urls.ts";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);
const bytes = (s: string): number => Buffer.byteLength(s, "utf8");

const MAX_HTML_DEPTH = 64;
const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const BLOCK_ID = /^[A-Za-z0-9_-]{1,64}$/;

class Ctx {
  readonly issues: ValidationIssue[] = [];
  readonly removed: string[] = [];
  readonly blockIds = new Set<string>();
  constructor(readonly policy: LayoutPolicy) {}
  err(path: string, code: string, message: string): void {
    this.issues.push({ path, code, message, severity: "error" });
  }
  warn(path: string, code: string, message: string): void {
    this.issues.push({ path, code, message, severity: "warning" });
  }
}

function oneOf<T extends string>(
  c: Ctx,
  v: unknown,
  allowed: readonly T[],
  path: string,
): T | undefined {
  if (typeof v === "string" && (allowed as readonly string[]).includes(v)) return v as T;
  c.err(path, "INVALID_VALUE", `Must be one of: ${allowed.join(", ")}.`);
  return undefined;
}

function reqString(c: Ctx, v: unknown, path: string, max: number): string | undefined {
  if (typeof v !== "string" || v.trim() === "") {
    c.err(path, "REQUIRED", "A non-empty string is required.");
    return undefined;
  }
  if (v.length > max) {
    c.err(path, "TOO_LONG", `At most ${max} characters.`);
    return undefined;
  }
  return v;
}

// ---------- text, placeholders, links ----------

/** Names inside `{…}` that are not in the allowed placeholder set. */
function badPlaceholders(text: string, allowCopyRefs: boolean): string[] {
  const bad: string[] = [];
  let rest = text;
  if (allowCopyRefs) {
    rest = rest.replace(/\{\{\s*copy\.([A-Za-z]+(?:\.[A-Za-z]+)?)\s*\}\}/g, (m, key: string) => {
      if (!COPY_KEYS.has(key)) bad.push(m);
      return " ";
    });
  }
  for (const m of rest.matchAll(/\{([^{}]*)\}/g)) {
    if (!PLACEHOLDERS.has(m[1] ?? "")) bad.push(m[0]);
  }
  return bad;
}

function checkText(c: Ctx, text: string, path: string, max: number): boolean {
  if (text.length > max) {
    c.err(path, "TOO_LONG", `At most ${max} characters.`);
    return false;
  }
  const bad = badPlaceholders(text, false);
  if (bad.length > 0) {
    c.err(
      path,
      "BAD_PLACEHOLDER",
      `Unknown placeholder ${bad.slice(0, 3).join(", ")}. Allowed: ${[...PLACEHOLDERS].map((p) => `{${p}}`).join(" ")}.`,
    );
    return false;
  }
  return true;
}

function localized(
  c: Ctx,
  v: unknown,
  path: string,
  opts: { markdown?: boolean; max?: number } = {},
): LocalizedText | undefined {
  if (!isObj(v)) {
    c.err(path, "INVALID_TYPE", "Expected an object with en/ar texts.");
    return undefined;
  }
  const out: LocalizedText = {};
  const max = opts.max ?? LAYOUT_LIMITS.textChars;
  for (const [k, val] of Object.entries(v)) {
    if (k !== "en" && k !== "ar") {
      c.warn(`${path}.${k}`, "UNKNOWN_LOCALE", "Unknown locale, removed.");
      continue;
    }
    if (typeof val !== "string") {
      c.err(`${path}.${k}`, "INVALID_TYPE", "Expected a string.");
      continue;
    }
    checkText(c, val, `${path}.${k}`, max);
    if (opts.markdown) checkMarkdownLinks(c, val, `${path}.${k}`);
    out[k] = val;
  }
  return out;
}

function checkMarkdownLinks(c: Ctx, md: string, path: string): void {
  for (const m of md.matchAll(/\[[^\]\n]*\]\(([^)\s]*)\)/g)) {
    if (!isAllowedLink(m[1] ?? "", c.policy)) {
      c.err(
        path,
        "LINK_NOT_ALLOWED",
        `Link "${(m[1] ?? "").slice(0, 60)}" must be https on an allowed host.`,
      );
    }
  }
}

function link(c: Ctx, v: unknown, path: string): string | undefined {
  if (typeof v !== "string" || !isAllowedLink(v, c.policy)) {
    c.err(path, "LINK_NOT_ALLOWED", "Links must be https URLs on an allowed host.");
    return undefined;
  }
  return v;
}

function color(c: Ctx, v: unknown, path: string): string | undefined {
  if (!isValidColor(v)) {
    c.err(path, "BAD_COLOR", "Use #rrggbb, #rrggbbaa or oklch(L C H).");
    return undefined;
  }
  return v;
}

// ---------- assets, theme, branding ----------

const MIMES = ["image/webp", "image/avif", "image/png", "image/jpeg", "image/svg+xml"] as const;

function asset(c: Ctx, v: unknown, path: string, needAlt = false): AssetRef | undefined {
  if (!isObj(v)) {
    c.err(path, "INVALID_TYPE", "Expected an asset reference.");
    return undefined;
  }
  const id = reqString(c, v.id, `${path}.id`, 128);
  let url: string | undefined;
  if (isAssetUrl(v.url, c.policy)) url = v.url;
  else {
    c.err(
      `${path}.url`,
      "ASSET_ORIGIN",
      `Asset URLs must start with ${policyOrigin(c.policy) ?? "the asset origin"}/.`,
    );
  }
  let sha: string | undefined;
  if (typeof v.sha256 === "string" && /^[0-9a-f]{64}$/.test(v.sha256)) sha = v.sha256;
  else c.err(`${path}.sha256`, "INVALID_VALUE", "Expected a lowercase hex sha256.");
  const mime = oneOf(c, v.mime, MIMES, `${path}.mime`);
  const dim = (val: unknown, key: string): number | undefined => {
    if (isInt(val) && val >= 1 && val <= LAYOUT_LIMITS.imageMaxPx) return val;
    c.err(`${path}.${key}`, "INVALID_VALUE", `Expected an integer 1..${LAYOUT_LIMITS.imageMaxPx}.`);
    return undefined;
  };
  const width = dim(v.width, "width");
  const height = dim(v.height, "height");
  let alt: LocalizedText | undefined;
  if (v.alt !== undefined) alt = localized(c, v.alt, `${path}.alt`, { max: 300 });
  else if (needAlt) c.warn(`${path}.alt`, "MISSING_ALT", "Add alternative text for accessibility.");
  if (!id || !url || !sha || !mime || !width || !height) return undefined;
  const out: AssetRef = { id, url, sha256: sha, mime, width, height };
  if (alt) out.alt = alt;
  return out;
}

const COLOR_KEYS = [
  "accent",
  "accentForeground",
  "background",
  "surface",
  "foreground",
  "muted",
  "success",
] as const;

function themeColors(
  c: Ctx,
  v: unknown,
  path: string,
  needAccent: boolean,
): ThemeColors | undefined {
  if (!isObj(v)) {
    c.err(path, "INVALID_TYPE", "Expected a colour object.");
    return undefined;
  }
  const out: Partial<ThemeColors> = {};
  for (const key of COLOR_KEYS) {
    if (v[key] === undefined) {
      if (key === "accent" && needAccent)
        c.err(`${path}.accent`, "REQUIRED", "An accent colour is required.");
      continue;
    }
    const col = color(c, v[key], `${path}.${key}`);
    if (col) out[key] = col;
  }
  return out.accent || !needAccent ? (out as ThemeColors) : undefined;
}

function theme(c: Ctx, v: unknown): ThemeTokens | undefined {
  const path = "theme";
  if (!isObj(v)) {
    c.err(path, "REQUIRED", "theme is required.");
    return undefined;
  }
  const scheme = oneOf(c, v.colorScheme, ["system", "light", "dark"] as const, "theme.colorScheme");
  const radius = oneOf(c, v.radius, ["none", "sm", "md", "lg", "xl"] as const, "theme.radius");
  const font = oneOf(
    c,
    v.font,
    ["default", "inter", "ibm-plex-sans-arabic", "cairo", "tajawal"] as const,
    "theme.font",
  );
  const light = themeColors(c, v.light, "theme.light", true);
  const dark = v.dark === undefined ? undefined : themeColors(c, v.dark, "theme.dark", false);
  if (!scheme || !radius || !font || !light) return undefined;
  const out: ThemeTokens = { colorScheme: scheme, light, radius, font };
  if (dark) out.dark = dark;
  return out;
}

function branding(c: Ctx, v: unknown): Branding | undefined {
  if (!isObj(v)) {
    c.err("branding", "REQUIRED", "branding is required.");
    return undefined;
  }
  const out: Branding = { showPoweredBy: false };
  if (typeof v.showPoweredBy === "boolean") out.showPoweredBy = v.showPoweredBy;
  else c.err("branding.showPoweredBy", "INVALID_TYPE", "Expected a boolean.");
  for (const key of ["logo", "logoDark", "favicon"] as const) {
    if (v[key] === undefined) continue;
    const a = asset(c, v[key], `branding.${key}`, key !== "favicon");
    if (a) out[key] = a;
  }
  if (v.background !== undefined) {
    const b = background(c, v.background);
    if (b) out.background = b;
  }
  return out;
}

function background(c: Ctx, v: unknown): Branding["background"] | undefined {
  const path = "branding.background";
  if (!isObj(v)) {
    c.err(path, "INVALID_TYPE", "Expected an object.");
    return undefined;
  }
  const fit = oneOf(c, v.fit, ["cover", "contain", "tile"] as const, `${path}.fit`);
  const position = oneOf(c, v.position, ["center", "top", "bottom"] as const, `${path}.position`);
  let overlay = 0;
  if (typeof v.overlay === "number" && v.overlay >= 0 && v.overlay <= 0.9) overlay = v.overlay;
  else c.err(`${path}.overlay`, "INVALID_VALUE", "Expected a number between 0 and 0.9.");
  let blur = 0;
  if (typeof v.blur === "number" && Number.isFinite(v.blur) && v.blur >= 0 && v.blur <= 24)
    blur = v.blur;
  else c.err(`${path}.blur`, "INVALID_VALUE", "Expected a number between 0 and 24.");
  if (!fit || !position) return undefined;
  const out: NonNullable<Branding["background"]> = { fit, position, overlay, blur };
  if (v.color !== undefined) {
    const col = color(c, v.color, `${path}.color`);
    if (col) out.color = col;
  }
  for (const key of ["image", "imageDark"] as const) {
    if (v[key] === undefined) continue;
    const a = asset(c, v[key], `${path}.${key}`);
    if (a) out[key] = a;
  }
  return out;
}

function copy(c: Ctx, v: unknown): CopyOverrides {
  const out: CopyOverrides = {};
  if (!isObj(v)) {
    c.err("copy", "INVALID_TYPE", "Expected an object.");
    return out;
  }
  for (const [key, val] of Object.entries(v)) {
    if (!COPY_KEYS.has(key)) {
      c.err(`copy.${key}`, "UNKNOWN_COPY_KEY", "Unknown copy key.");
      continue;
    }
    const t = localized(c, val, `copy.${key}`);
    if (t) out[key as CopyKey] = t;
  }
  return out;
}

// ---------- blocks ----------

const REGIONS = ["header", "main", "aside", "footer"] as const;
const SIZES = ["sm", "md", "lg"] as const;
const STATUS_FLAGS = ["usersAhead", "eta", "progress", "rate", "lastUpdated"] as const;

function visibleIn(c: Ctx, v: unknown, path: string): QueueUiState[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length > QUEUE_UI_STATES.size) {
    c.err(path, "INVALID_VALUE", "Expected a list of queue states.");
    return undefined;
  }
  const out: QueueUiState[] = [];
  v.forEach((s, i) => {
    if (typeof s === "string" && QUEUE_UI_STATES.has(s as QueueUiState))
      out.push(s as QueueUiState);
    else
      c.err(
        `${path}[${i}]`,
        "INVALID_VALUE",
        `Unknown queue state; expected one of ${[...QUEUE_UI_STATES].join(", ")}.`,
      );
  });
  return out;
}

function block(c: Ctx, v: unknown, path: string): LayoutBlock | undefined {
  if (!isObj(v)) {
    c.err(path, "INVALID_TYPE", "Expected a block object.");
    return undefined;
  }
  const id = reqString(c, v.id, `${path}.id`, 64);
  if (id !== undefined) {
    if (!BLOCK_ID.test(id))
      c.err(`${path}.id`, "INVALID_VALUE", "Use letters, digits, _ and - only.");
    if (c.blockIds.has(id)) c.err(`${path}.id`, "DUPLICATE_ID", `Block id "${id}" is used twice.`);
    c.blockIds.add(id);
  }
  const vis = visibleIn(c, v.visibleIn, `${path}.visibleIn`);
  const base = { id: id ?? "", ...(vis ? { visibleIn: vis } : {}) };
  const built = blockBody(c, v, path, base);
  return id !== undefined && built ? built : undefined;
}

function blockBody(
  c: Ctx,
  v: Obj,
  path: string,
  base: { id: string; visibleIn?: QueueUiState[] },
): LayoutBlock | undefined {
  switch (v.type) {
    case "queue-status": {
      const show = isObj(v.show) ? v.show : undefined;
      if (!show) {
        c.err(`${path}.show`, "REQUIRED", "show flags are required.");
        return undefined;
      }
      const flags = {} as Record<(typeof STATUS_FLAGS)[number], boolean>;
      for (const f of STATUS_FLAGS) {
        if (typeof show[f] === "boolean") flags[f] = show[f];
        else {
          c.err(`${path}.show.${f}`, "INVALID_TYPE", "Expected a boolean.");
          flags[f] = false;
        }
      }
      if (base.visibleIn) {
        c.warn(
          `${path}.visibleIn`,
          "VISIBLE_IN_IGNORED",
          "The queue status is always visible; visibleIn removed.",
        );
      }
      return { id: base.id, type: "queue-status", show: flags };
    }
    case "logo": {
      const size = oneOf(c, v.size, SIZES, `${path}.size`);
      return size ? { ...base, type: "logo", size } : undefined;
    }
    case "heading": {
      const text = localized(c, v.text, `${path}.text`, { max: 300 });
      const level = v.level === 1 || v.level === 2 || v.level === 3 ? v.level : undefined;
      if (!level) c.err(`${path}.level`, "INVALID_VALUE", "Expected 1, 2 or 3.");
      return text && level ? { ...base, type: "heading", text, level } : undefined;
    }
    case "text": {
      const markdown = localized(c, v.markdown, `${path}.markdown`, { markdown: true });
      return markdown ? { ...base, type: "text", markdown } : undefined;
    }
    case "image": {
      const a = asset(c, v.asset, `${path}.asset`, true);
      if (typeof v.rounded !== "boolean")
        c.err(`${path}.rounded`, "INVALID_TYPE", "Expected a boolean.");
      const out: LayoutBlock | undefined =
        a && typeof v.rounded === "boolean"
          ? { ...base, type: "image", asset: a, rounded: v.rounded }
          : undefined;
      if (v.href !== undefined) {
        const href = link(c, v.href, `${path}.href`);
        if (out?.type === "image" && href) out.href = href;
      }
      return out;
    }
    case "notice": {
      const status = oneOf(
        c,
        v.status,
        ["default", "accent", "success", "warning", "danger"] as const,
        `${path}.status`,
      );
      const title = localized(c, v.title, `${path}.title`, { max: 300 });
      const body = v.body === undefined ? undefined : localized(c, v.body, `${path}.body`);
      if (!status || !title) return undefined;
      return { ...base, type: "notice", status, title, ...(body ? { body } : {}) };
    }
    case "countdown": {
      if (v.target !== "startsAt") {
        c.err(`${path}.target`, "INVALID_VALUE", 'Must be "startsAt".');
        return undefined;
      }
      return { ...base, type: "countdown", target: "startsAt" };
    }
    case "faq": {
      if (!Array.isArray(v.items) || v.items.length > LAYOUT_LIMITS.faqItems) {
        c.err(
          `${path}.items`,
          "INVALID_VALUE",
          `Expected a list of at most ${LAYOUT_LIMITS.faqItems} items.`,
        );
        return undefined;
      }
      const items: { q: LocalizedText; a: LocalizedText }[] = [];
      v.items.forEach((it: unknown, i) => {
        if (!isObj(it)) {
          c.err(`${path}.items[${i}]`, "INVALID_TYPE", "Expected { q, a }.");
          return;
        }
        const q = localized(c, it.q, `${path}.items[${i}].q`, { max: 300 });
        const a = localized(c, it.a, `${path}.items[${i}].a`, { markdown: true });
        if (q && a) items.push({ q, a });
      });
      return { ...base, type: "faq", items };
    }
    case "link-button": {
      const label = localized(c, v.label, `${path}.label`, { max: 100 });
      const href = link(c, v.href, `${path}.href`);
      const variant = oneOf(
        c,
        v.variant,
        ["primary", "secondary", "tertiary", "ghost"] as const,
        `${path}.variant`,
      );
      return label && href && variant
        ? { ...base, type: "link-button", label, href, variant }
        : undefined;
    }
    case "logo-strip": {
      if (!Array.isArray(v.assets) || v.assets.length > LAYOUT_LIMITS.logoStripAssets) {
        c.err(
          `${path}.assets`,
          "INVALID_VALUE",
          `Expected at most ${LAYOUT_LIMITS.logoStripAssets} assets.`,
        );
        return undefined;
      }
      const assets: AssetRef[] = [];
      v.assets.forEach((a: unknown, i) => {
        const r = asset(c, a, `${path}.assets[${i}]`, true);
        if (r) assets.push(r);
      });
      const title =
        v.title === undefined ? undefined : localized(c, v.title, `${path}.title`, { max: 300 });
      return { ...base, type: "logo-strip", assets, ...(title ? { title } : {}) };
    }
    case "divider":
      return { ...base, type: "divider" };
    case "spacer": {
      const size = oneOf(c, v.size, SIZES, `${path}.size`);
      return size ? { ...base, type: "spacer", size } : undefined;
    }
    default:
      c.err(
        `${path}.type`,
        "UNKNOWN_BLOCK_TYPE",
        `Unknown block type "${String(v.type).slice(0, 40)}".`,
      );
      return undefined;
  }
}

function blockPage(c: Ctx, v: unknown): BlockPage | undefined {
  if (!isObj(v)) {
    c.err("page", "REQUIRED", "page is required in blocks mode.");
    return undefined;
  }
  const arrangement = oneOf(
    c,
    v.arrangement,
    ["single", "main-aside"] as const,
    "page.arrangement",
  );
  const regions = {} as Record<(typeof REGIONS)[number], LayoutBlock[]>;
  let total = 0;
  let statusCount = 0;
  for (const r of REGIONS) {
    const list = v[r];
    regions[r] = [];
    if (!Array.isArray(list)) {
      c.err(`page.${r}`, "REQUIRED", "Expected a list of blocks.");
      continue;
    }
    if (list.length > LAYOUT_LIMITS.blocksPerRegion) {
      c.err(
        `page.${r}`,
        "TOO_MANY_BLOCKS",
        `At most ${LAYOUT_LIMITS.blocksPerRegion} blocks per region.`,
      );
      continue;
    }
    total += list.length;
    list.forEach((b: unknown, i) => {
      const built = block(c, b, `page.${r}[${i}]`);
      if (built) {
        regions[r].push(built);
        if (built.type === "queue-status") statusCount++;
      }
    });
  }
  if (total > LAYOUT_LIMITS.blocksTotal) {
    c.err("page", "TOO_MANY_BLOCKS", `At most ${LAYOUT_LIMITS.blocksTotal} blocks in total.`);
  }
  if (statusCount !== 1) {
    c.err(
      "page",
      "QUEUE_STATUS_COUNT",
      `Exactly one queue-status block is required (found ${statusCount}).`,
    );
  }
  return arrangement ? { arrangement, ...regions } : undefined;
}

// ---------- html template ----------

function htmlDepth(html: string): number {
  let depth = 0;
  let max = 0;
  for (const m of html.matchAll(/<(\/?)([a-z][a-z0-9-]*)[^>]*?(\/?)>/gi)) {
    const name = (m[2] ?? "").toLowerCase();
    if (/^(?:br|hr|img)$/.test(name) || m[3]) continue;
    depth += m[1] ? -1 : 1;
    max = Math.max(max, depth);
  }
  return max;
}

function template(c: Ctx, v: unknown, doc: { defaultLocale: LayoutLocale }): LayoutDoc["template"] {
  if (!isObj(v)) {
    c.err("template", "REQUIRED", "template is required in html mode.");
    return undefined;
  }
  const html: LocalizedText = {};
  const found = new Set<string>();
  if (!isObj(v.html)) c.err("template.html", "REQUIRED", "html per locale is required.");
  else {
    if (typeof v.html[doc.defaultLocale] !== "string") {
      c.err(
        `template.html.${doc.defaultLocale}`,
        "MISSING_DEFAULT_HTML",
        "The default locale needs an HTML template.",
      );
    }
    for (const [loc, raw] of Object.entries(v.html)) {
      const p = `template.html.${loc}`;
      if (loc !== "en" && loc !== "ar") {
        c.warn(p, "UNKNOWN_LOCALE", "Unknown locale, removed.");
        continue;
      }
      if (typeof raw !== "string") {
        c.err(p, "INVALID_TYPE", "Expected an HTML string.");
        continue;
      }
      if (bytes(raw) > LAYOUT_LIMITS.htmlBytesPerLocale) {
        c.err(
          p,
          "TOO_LARGE",
          `HTML is limited to ${LAYOUT_LIMITS.htmlBytesPerLocale} bytes per locale.`,
        );
        continue;
      }
      html[loc] = sanitizeLocale(c, raw, loc, p, found);
    }
  }
  let css = "";
  if (typeof v.css !== "string") c.err("template.css", "INVALID_TYPE", "Expected a CSS string.");
  else if (bytes(v.css) > LAYOUT_LIMITS.cssBytes) {
    c.err("template.css", "TOO_LARGE", `CSS is limited to ${LAYOUT_LIMITS.cssBytes} bytes.`);
  } else {
    const scoped = scopeTemplateCss(v.css, c.policy);
    for (const r of scoped.removed) c.removed.push(`css: ${r}`);
    css = scoped.css;
    if (bytes(css) > LAYOUT_LIMITS.cssBytes || PAGE_CSS_FORBIDDEN.test(css)) {
      c.err(
        "template.css",
        "CSS_REJECTED",
        "The scoped CSS is too large or contains forbidden tokens.",
      );
    }
  }
  const declared = new Set<string>();
  if (!Array.isArray(v.slots))
    c.err("template.slots", "INVALID_TYPE", "Expected a list of slot names.");
  else {
    v.slots.forEach((s: unknown, i) => {
      if (isSlotName(s)) declared.add(s);
      else c.err(`template.slots[${i}]`, "UNKNOWN_SLOT", "Unknown slot name.");
    });
    for (const s of declared) {
      if (!found.has(s))
        c.warn(
          "template.slots",
          "SLOT_NOT_USED",
          `Slot "${s}" is declared but not used in any HTML.`,
        );
    }
  }
  const slots = SLOT_NAMES.filter((s) => found.has(s));
  return { html, css, slots };
}

function sanitizeLocale(
  c: Ctx,
  raw: string,
  loc: string,
  path: string,
  found: Set<string>,
): string {
  const res = sanitizeTemplateHtml(raw, c.policy);
  for (const r of res.removed) c.removed.push(`${r} in ${loc}`);
  if (!res.slots.includes("queue-status")) {
    c.err(
      path,
      "MISSING_SLOT",
      `The ${loc} HTML must contain <flowgate-slot name="queue-status">.`,
    );
  }
  const statusSlots = (res.html.match(/<flowgate-slot name="queue-status"/g) ?? []).length;
  if (statusSlots > 1)
    c.warn(path, "DUPLICATE_SLOT", "queue-status appears more than once; only one is mounted.");
  for (const s of res.slots) found.add(s);
  const bad = badPlaceholders(res.html, true);
  if (bad.length > 0) {
    c.err(path, "BAD_PLACEHOLDER", `Unknown placeholder ${bad.slice(0, 3).join(", ")}.`);
  }
  if (htmlDepth(res.html) > MAX_HTML_DEPTH) {
    c.err(path, "HTML_TOO_DEEP", `Nesting deeper than ${MAX_HTML_DEPTH} levels.`);
  }
  return res.html;
}

// ---------- the document ----------

function fail(c: Ctx): LayoutValidationResult {
  return { ok: false, doc: null, issues: c.issues, removed: c.removed };
}

/**
 * Full publish-time check: structure, LAYOUT_LIMITS, mode consistency, queue-status presence,
 * copy placeholders, colour formats, URL allowlists, asset origin, WCAG contrast.
 * Returns the sanitized, normalised document (`doc` is null only when it is structurally unusable).
 */
export function validateLayout(input: unknown, policy: LayoutPolicy): LayoutValidationResult {
  const c = new Ctx(policy);
  if (policyOrigin(policy) === null) {
    c.err("", "BAD_POLICY", "The asset origin must be https (or http://localhost in development).");
    return fail(c);
  }
  if (!isObj(input)) {
    c.err("", "INVALID_TYPE", "The layout must be a JSON object.");
    return fail(c);
  }
  try {
    if (bytes(JSON.stringify(input)) > LAYOUT_LIMITS.docBytes) {
      c.err(
        "",
        "DOC_TOO_LARGE",
        `The layout document is limited to ${LAYOUT_LIMITS.docBytes} bytes.`,
      );
      return fail(c);
    }
  } catch {
    c.err("", "INVALID_TYPE", "The layout is not serialisable JSON.");
    return fail(c);
  }

  if (input.schema !== LAYOUT_SCHEMA_VERSION)
    c.err("schema", "INVALID_VALUE", `Must be ${LAYOUT_SCHEMA_VERSION}.`);
  const layoutId = reqString(c, input.layoutId, "layoutId", 128);
  if (layoutId && !ID.test(layoutId))
    c.err("layoutId", "INVALID_VALUE", "Use letters, digits and . _ : - only.");
  const version = isInt(input.version) && input.version >= 0 ? input.version : undefined;
  if (version === undefined) c.err("version", "INVALID_VALUE", "Expected a non-negative integer.");
  const name = reqString(c, input.name, "name", 200);
  const mode = oneOf(c, input.mode, ["theme", "blocks", "html"] as const, "mode");
  const defaultLocale = oneOf(c, input.defaultLocale, ["en", "ar"] as const, "defaultLocale");
  const locales = localeList(c, input.locales, defaultLocale);
  let publishedAt: string | undefined;
  if (typeof input.publishedAt === "string" && !Number.isNaN(Date.parse(input.publishedAt))) {
    publishedAt = input.publishedAt;
  } else c.err("publishedAt", "INVALID_VALUE", "Expected an ISO-8601 timestamp.");

  const th = theme(c, input.theme);
  const br = branding(c, input.branding);
  const cp = copy(c, input.copy ?? {});

  let page: BlockPage | undefined;
  let tpl: LayoutDoc["template"];
  if (mode === "blocks") page = blockPage(c, input.page);
  if (mode === "html" && defaultLocale) tpl = template(c, input.template, { defaultLocale });
  if (mode !== "blocks" && input.page !== undefined) {
    c.err("page", "MODE_MISMATCH", "page is only allowed in blocks mode.");
  }
  if (mode !== "html" && input.template !== undefined) {
    c.err("template", "MODE_MISMATCH", "template is only allowed in html mode.");
  }

  if (
    !layoutId ||
    version === undefined ||
    !name ||
    !mode ||
    !defaultLocale ||
    !locales ||
    !publishedAt ||
    !th ||
    !br ||
    (mode === "blocks" && !page) ||
    (mode === "html" && !tpl)
  ) {
    return fail(c);
  }
  const doc: LayoutDoc = {
    schema: LAYOUT_SCHEMA_VERSION,
    layoutId,
    version,
    name,
    mode,
    defaultLocale,
    locales,
    theme: th,
    branding: br,
    copy: cp,
    publishedAt,
  };
  if (page) doc.page = page;
  if (tpl) doc.template = tpl;

  c.issues.push(...contrastIssues(doc));
  if (bytes(JSON.stringify(doc)) > LAYOUT_LIMITS.docBytes) {
    c.err("", "DOC_TOO_LARGE", `The sanitized document exceeds ${LAYOUT_LIMITS.docBytes} bytes.`);
  }
  const ok = !c.issues.some((i) => i.severity === "error");
  return { ok, doc, issues: c.issues, removed: c.removed };
}

function localeList(c: Ctx, v: unknown, def: LayoutLocale | undefined): LayoutLocale[] | undefined {
  if (!Array.isArray(v) || v.length < 1 || v.length > 2) {
    c.err("locales", "INVALID_VALUE", "Expected 1–2 locales (en, ar).");
    return undefined;
  }
  const out: LayoutLocale[] = [];
  v.forEach((l: unknown, i) => {
    if ((l === "en" || l === "ar") && !out.includes(l)) out.push(l);
    else c.err(`locales[${i}]`, "INVALID_VALUE", "Expected a unique locale: en or ar.");
  });
  if (def && !out.includes(def))
    c.err("locales", "INVALID_VALUE", "locales must include the default locale.");
  return out.length > 0 ? out : undefined;
}
