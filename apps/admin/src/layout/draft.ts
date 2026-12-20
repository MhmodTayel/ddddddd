import {
  type AssetRef,
  type BlockPage,
  type CopyKey,
  LAYOUT_LIMITS,
  type LayoutBlock,
  type LayoutBlockType,
  type LayoutDoc,
  type LayoutLocale,
  type LocalizedText,
  REQUIRED_SLOTS,
  type ThemeColors,
  type ValidationIssue,
} from "@flowgate/protocol";
import { contrastLevel, contrastRatio } from "../lib/color.ts";
import { COPY_KEYS, unknownPlaceholders } from "./copyKeys.ts";

export type Region = "header" | "main" | "aside" | "footer";
export const REGIONS: Region[] = ["header", "main", "aside", "footer"];

export const BLOCK_TYPES: { type: LayoutBlockType; label: string; locked?: boolean }[] = [
  { type: "queue-status", label: "Queue status", locked: true },
  { type: "logo", label: "Logo" },
  { type: "heading", label: "Heading" },
  { type: "text", label: "Text" },
  { type: "image", label: "Image" },
  { type: "notice", label: "Notice" },
  { type: "countdown", label: "Countdown" },
  { type: "faq", label: "FAQ" },
  { type: "link-button", label: "Link button" },
  { type: "logo-strip", label: "Logo strip" },
  { type: "divider", label: "Divider" },
  { type: "spacer", label: "Spacer" },
];

export const blockLabel = (type: LayoutBlockType) =>
  BLOCK_TYPES.find((b) => b.type === type)?.label ?? type;

export const allBlocks = (page: BlockPage): LayoutBlock[] => REGIONS.flatMap((r) => page[r]);

export function nextBlockId(page: BlockPage, type: LayoutBlockType): string {
  const ids = new Set(allBlocks(page).map((b) => b.id));
  for (let n = 1; ; n++) {
    const id = `${type}-${n}`;
    if (!ids.has(id)) return id;
  }
}

/** A new block with sensible defaults. Image blocks need an asset, so they start unset (see `NO_ASSET`). */
export function newBlock(type: LayoutBlockType, id: string): LayoutBlock | null {
  switch (type) {
    case "queue-status":
      return {
        id,
        type,
        show: { usersAhead: true, eta: true, progress: true, rate: false, lastUpdated: true },
      };
    case "logo":
      return { id, type, size: "md" };
    case "heading":
      return { id, type, level: 2, text: { en: "Heading", ar: "عنوان" } };
    case "text":
      return { id, type, markdown: { en: "Write something helpful.", ar: "اكتب شيئًا مفيدًا." } };
    case "image":
      return null; // needs an uploaded asset first
    case "notice":
      return {
        id,
        type,
        status: "accent",
        title: { en: "Good to know", ar: "للعلم" },
        body: { en: "Details go here.", ar: "التفاصيل هنا." },
      };
    case "countdown":
      return { id, type, target: "startsAt" };
    case "faq":
      return {
        id,
        type,
        items: [{ q: { en: "Question?", ar: "سؤال؟" }, a: { en: "Answer.", ar: "إجابة." } }],
      };
    case "link-button":
      return {
        id,
        type,
        label: { en: "Learn more", ar: "اعرف المزيد" },
        href: "https://tazkarti.com/",
        variant: "secondary",
      };
    case "logo-strip":
      return null; // needs assets
    case "divider":
      return { id, type };
    case "spacer":
      return { id, type, size: "md" };
  }
}

export function imageBlock(id: string, asset: AssetRef): LayoutBlock {
  return { id, type: "image", asset, rounded: true };
}

const withPage = (doc: LayoutDoc, page: BlockPage): LayoutDoc => ({ ...doc, page });

export function addBlock(
  doc: LayoutDoc,
  region: Region,
  block: LayoutBlock,
  index?: number,
): LayoutDoc {
  if (!doc.page) return doc;
  const list = [...doc.page[region]];
  list.splice(index ?? list.length, 0, block);
  return withPage(doc, { ...doc.page, [region]: list });
}

/** queue-status can never be removed (returns the doc unchanged). */
export function removeBlock(doc: LayoutDoc, id: string): LayoutDoc {
  if (!doc.page) return doc;
  const page = { ...doc.page };
  for (const r of REGIONS) {
    const target = page[r].find((b) => b.id === id);
    if (target?.type === "queue-status") return doc;
    page[r] = page[r].filter((b) => b.id !== id);
  }
  return withPage(doc, page);
}

/** Move a block to `index` of `region` (any region); index counts after removal. */
export function moveBlock(doc: LayoutDoc, id: string, region: Region, index: number): LayoutDoc {
  if (!doc.page) return doc;
  const block = allBlocks(doc.page).find((b) => b.id === id);
  if (!block) return doc;
  const page: BlockPage = { ...doc.page };
  for (const r of REGIONS) page[r] = page[r].filter((b) => b.id !== id);
  const list = [...page[region]];
  list.splice(Math.max(0, Math.min(index, list.length)), 0, block);
  page[region] = list;
  return withPage(doc, page);
}

/** Reorder within a region by a list of ids (React Aria `onReorder`). */
export function reorderRegion(
  doc: LayoutDoc,
  region: Region,
  movedIds: string[],
  targetId: string,
  position: "before" | "after",
): LayoutDoc {
  if (!doc.page) return doc;
  const list = doc.page[region];
  const moved = list.filter((b) => movedIds.includes(b.id));
  const rest = list.filter((b) => !movedIds.includes(b.id));
  let at = rest.findIndex((b) => b.id === targetId);
  if (at < 0) return doc;
  if (position === "after") at += 1;
  rest.splice(at, 0, ...moved);
  return withPage(doc, { ...doc.page, [region]: rest });
}

export function updateBlock(doc: LayoutDoc, block: LayoutBlock): LayoutDoc {
  if (!doc.page) return doc;
  const page = { ...doc.page };
  for (const r of REGIONS) page[r] = page[r].map((b) => (b.id === block.id ? block : b));
  return withPage(doc, page);
}

export function findBlock(
  doc: LayoutDoc,
  id: string,
): { block: LayoutBlock; region: Region } | null {
  if (!doc.page) return null;
  for (const r of REGIONS) {
    const block = doc.page[r].find((b) => b.id === id);
    if (block) return { block, region: r };
  }
  return null;
}

export function setCopy(
  doc: LayoutDoc,
  key: CopyKey,
  locale: LayoutLocale,
  value: string,
): LayoutDoc {
  const cur: LocalizedText = { ...(doc.copy[key] ?? {}) };
  if (value === "") delete cur[locale];
  else cur[locale] = value;
  const copy = { ...doc.copy };
  if (Object.keys(cur).length === 0) delete copy[key];
  else copy[key] = cur;
  return { ...doc, copy };
}

export function setThemeColor(
  doc: LayoutDoc,
  scheme: "light" | "dark",
  key: keyof ThemeColors,
  value: string,
): LayoutDoc {
  const base =
    scheme === "light" ? doc.theme.light : (doc.theme.dark ?? { accent: doc.theme.light.accent });
  return { ...doc, theme: { ...doc.theme, [scheme]: { ...base, [key]: value } } };
}

/** Mode switch keeps shared fields and adds/removes the mode-specific section. */
export function switchMode(
  doc: LayoutDoc,
  mode: LayoutDoc["mode"],
  fallback: { page: BlockPage; template: NonNullable<LayoutDoc["template"]> },
): LayoutDoc {
  if (doc.mode === mode) return doc;
  const { page: _p, template: _t, ...rest } = doc;
  if (mode === "blocks") return { ...rest, mode, page: doc.page ?? fallback.page };
  if (mode === "html") return { ...rest, mode, template: doc.template ?? fallback.template };
  return { ...rest, mode };
}

// ---------- local (client-side) issues; the server's validate result is authoritative ----------

const issue = (
  path: string,
  code: string,
  message: string,
  severity: "error" | "warning" = "error",
): ValidationIssue => ({ path, code, message, severity });

/** Quick checks mirroring the publisher, shown instantly while editing. */
export function localIssues(doc: LayoutDoc): ValidationIssue[] {
  const out: ValidationIssue[] = [];
  if (!doc.name.trim()) out.push(issue("name", "required", "Layout needs a name."));
  for (const k of COPY_KEYS) {
    const t = doc.copy[k.key];
    if (!t) continue;
    for (const loc of ["en", "ar"] as const) {
      const v = t[loc];
      if (!v) continue;
      if (v.length > LAYOUT_LIMITS.textChars) {
        out.push(issue(`copy.${k.key}.${loc}`, "length", "Text is too long."));
      }
      const unknown = unknownPlaceholders(v);
      if (unknown.length) {
        out.push(
          issue(
            `copy.${k.key}.${loc}`,
            "placeholder",
            `Unknown placeholder ${unknown.map((u) => `{${u}}`).join(", ")}.`,
          ),
        );
      }
    }
  }
  for (const scheme of ["light", "dark"] as const) {
    const c = scheme === "light" ? doc.theme.light : doc.theme.dark;
    if (!c) continue;
    const bg = c.background ?? (scheme === "light" ? "#ffffff" : "#18181b");
    for (const [name, fg] of [
      ["foreground", c.foreground],
      ["muted", c.muted],
    ] as const) {
      const r = contrastRatio(fg, bg);
      const lvl = contrastLevel(r);
      if (r !== null && lvl !== "ok") {
        out.push(
          issue(
            `theme.${scheme}.${name}`,
            "contrast",
            `${name} on background is ${r.toFixed(1)}:1 (needs 4.5:1${lvl === "block" ? "; below 3:1 blocks publishing" : ""}).`,
            lvl === "block" ? "error" : "warning",
          ),
        );
      }
    }
    const r = contrastRatio(
      c.accentForeground ?? (scheme === "light" ? "#ffffff" : "#000000"),
      c.accent,
    );
    const lvl = contrastLevel(r);
    if (r !== null && lvl !== "ok") {
      out.push(
        issue(
          `theme.${scheme}.accent`,
          "contrast",
          `Button text on accent is ${r.toFixed(1)}:1 (needs 4.5:1).`,
          lvl === "block" ? "error" : "warning",
        ),
      );
    }
  }
  if (doc.mode === "blocks") {
    if (!doc.page) out.push(issue("page", "required", "Blocks mode needs a page."));
    else {
      const blocks = allBlocks(doc.page);
      const qs = blocks.filter((b) => b.type === "queue-status").length;
      if (qs !== 1) {
        out.push(issue("page", "queue-status", "The queue status block must appear exactly once."));
      }
      if (blocks.length > LAYOUT_LIMITS.blocksTotal) {
        out.push(issue("page", "limit", `At most ${LAYOUT_LIMITS.blocksTotal} blocks.`));
      }
      for (const r of REGIONS) {
        if (doc.page[r].length > LAYOUT_LIMITS.blocksPerRegion) {
          out.push(
            issue(
              `page.${r}`,
              "limit",
              `At most ${LAYOUT_LIMITS.blocksPerRegion} blocks per region.`,
            ),
          );
        }
      }
      const qsBlock = blocks.find((b) => b.type === "queue-status");
      if (qsBlock?.visibleIn && qsBlock.visibleIn.length > 0) {
        out.push(
          issue("page", "queue-status", "The queue status block cannot be hidden in any state."),
        );
      }
    }
  }
  if (doc.mode === "html") {
    if (!doc.template) out.push(issue("template", "required", "HTML mode needs a template."));
    else {
      for (const loc of doc.locales) {
        const html = doc.template.html[loc] ?? "";
        if (html.length > LAYOUT_LIMITS.htmlBytesPerLocale) {
          out.push(issue(`template.html.${loc}`, "length", "HTML is larger than 48 KB."));
        }
        for (const slot of REQUIRED_SLOTS) {
          if (html && !html.includes(`name="${slot}"`)) {
            out.push(
              issue(`template.html.${loc}`, "slot", `Missing <flowgate-slot name="${slot}">.`),
            );
          }
        }
      }
      if (doc.template.css.length > LAYOUT_LIMITS.cssBytes) {
        out.push(issue("template.css", "length", "CSS is larger than 32 KB."));
      }
    }
  }
  return out;
}

export const hasErrors = (issues: ValidationIssue[]) => issues.some((i) => i.severity === "error");
