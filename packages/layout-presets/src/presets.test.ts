import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import {
  type AssetRef,
  LAYOUT_LIMITS,
  type LayoutBlock,
  type LayoutDoc,
  type ThemeColors,
} from "@flowgate/protocol";
import { describe, expect, it } from "vitest";
import { ASSET_MANIFEST, PRESET_ASSET_BASE } from "./assets.ts";
import { contrast } from "./color.ts";
import { PRESETS } from "./index.ts";

const assetsDir = new URL("../assets/", import.meta.url);

/** HeroUI's own `--muted` (not themable through LayoutDoc), used for secondary text. */
const MUTED = { light: "oklch(0.5517 0.0138 285.94)", dark: "oklch(0.705 0.015 286.067)" };

function schemes(doc: LayoutDoc): ("light" | "dark")[] {
  const s = doc.theme.colorScheme;
  return s === "system" ? ["light", "dark"] : [s];
}
function colorsFor(doc: LayoutDoc, scheme: "light" | "dark"): ThemeColors {
  return (scheme === "dark" ? doc.theme.dark : doc.theme.light) ?? doc.theme.light;
}
function blocks(doc: LayoutDoc): LayoutBlock[] {
  const p = doc.page;
  return p ? [...p.header, ...p.main, ...p.aside, ...p.footer] : [];
}
function assetsOf(doc: LayoutDoc): AssetRef[] {
  const b = doc.branding;
  const list: (AssetRef | undefined)[] = [
    b.logo,
    b.logoDark,
    b.favicon,
    b.background?.image,
    b.background?.imageDark,
  ];
  for (const bl of blocks(doc)) {
    if (bl.type === "image") list.push(bl.asset);
    if (bl.type === "logo-strip") list.push(...bl.assets);
  }
  return list.filter((a): a is AssetRef => a !== undefined);
}

describe("preset catalogue", () => {
  it("has the 8 required presets with unique ids and bilingual metadata", () => {
    expect(PRESETS.map((p) => p.id)).toEqual([
      "classic",
      "stadium-night",
      "concert",
      "minimal",
      "hero-banner",
      "info-sidebar",
      "partners",
      "html-starter",
    ]);
    expect(new Set(PRESETS.map((p) => p.id)).size).toBe(PRESETS.length);
    for (const p of PRESETS) {
      expect(p.name.en && p.name.ar && p.description.en && p.description.ar).toBeTruthy();
      expect(p.tags.length).toBeGreaterThan(0);
      expect(p.mode).toBe(p.doc.mode);
      expect(p.thumbnail).toBe(`${PRESET_ASSET_BASE}/thumbnails/${p.id}.webp`);
      expect(p.doc.locales).toEqual(["en", "ar"]);
    }
  });

  it("uses the modes the brief asks for", () => {
    const mode = Object.fromEntries(PRESETS.map((p) => [p.id, p.mode]));
    expect(mode).toMatchObject({
      classic: "theme",
      "stadium-night": "theme",
      concert: "blocks",
      minimal: "theme",
      "hero-banner": "blocks",
      "info-sidebar": "blocks",
      partners: "blocks",
      "html-starter": "html",
    });
    expect(PRESETS.find((p) => p.id === "info-sidebar")?.doc.page?.arrangement).toBe("main-aside");
  });
});

describe.each(PRESETS)("preset $id", ({ doc }) => {
  it("has exactly one queue-status (blocks) or the status slot (html)", () => {
    if (doc.mode === "blocks") {
      expect(blocks(doc).filter((b) => b.type === "queue-status")).toHaveLength(1);
      const ids = blocks(doc).map((b) => b.id);
      expect(new Set(ids).size).toBe(ids.length);
    }
    if (doc.mode === "html") {
      for (const html of Object.values(doc.template?.html ?? {})) {
        expect(html.match(/<flowgate-slot\s+name="queue-status"/g)).toHaveLength(1);
      }
    }
  });

  it("is within the document limits", () => {
    expect(JSON.stringify(doc).length).toBeLessThan(LAYOUT_LIMITS.docBytes);
    if (doc.page) {
      for (const r of ["header", "main", "aside", "footer"] as const) {
        expect(doc.page[r].length).toBeLessThanOrEqual(LAYOUT_LIMITS.blocksPerRegion);
      }
      expect(blocks(doc).length).toBeLessThanOrEqual(LAYOUT_LIMITS.blocksTotal);
    }
    for (const html of Object.values(doc.template?.html ?? {})) {
      expect(html.length).toBeLessThan(LAYOUT_LIMITS.htmlBytesPerLocale);
    }
    expect(doc.template?.css.length ?? 0).toBeLessThan(LAYOUT_LIMITS.cssBytes);
  });

  it("has Arabic and English for every customer text", () => {
    const missing: string[] = [];
    const check = (where: string, v: { en?: string; ar?: string } | undefined) => {
      if (v && (!v.en?.trim() || !v.ar?.trim())) missing.push(where);
    };
    for (const [k, v] of Object.entries(doc.copy)) check(`copy.${k}`, v);
    for (const b of blocks(doc)) {
      if (b.type === "heading") check(b.id, b.text);
      if (b.type === "text") check(b.id, b.markdown);
      if (b.type === "notice") {
        check(b.id, b.title);
        check(b.id, b.body);
      }
      if (b.type === "link-button") check(b.id, b.label);
      if (b.type === "logo-strip") check(b.id, b.title);
      if (b.type === "faq") {
        for (const [i, it] of b.items.entries()) {
          check(`${b.id}.${i}.q`, it.q);
          check(`${b.id}.${i}.a`, it.a);
        }
      }
    }
    for (const a of assetsOf(doc)) if (a.alt) check(a.id, a.alt);
    if (doc.template) expect(Object.keys(doc.template.html).sort()).toEqual(["ar", "en"]);
    expect(missing).toEqual([]);
  });

  it("meets WCAG AA contrast for text, accent buttons and UI colour", () => {
    for (const scheme of schemes(doc)) {
      const c = colorsFor(doc, scheme);
      const { accent, accentForeground, background, surface, foreground } = c;
      expect(accent && accentForeground && background && surface && foreground).toBeTruthy();
      const label = `${doc.layoutId}/${scheme}`;
      const ratio = (a: string | undefined, b: string | undefined) =>
        contrast(a as string, b as string);
      // Text on the page and on cards (AA normal text: 4.5).
      expect(ratio(foreground, background), `${label} fg/bg`).toBeGreaterThanOrEqual(4.5);
      expect(ratio(foreground, surface), `${label} fg/surface`).toBeGreaterThanOrEqual(4.5);
      expect(ratio(MUTED[scheme], background), `${label} muted/bg`).toBeGreaterThanOrEqual(4.5);
      expect(ratio(MUTED[scheme], surface), `${label} muted/surface`).toBeGreaterThanOrEqual(4.5);
      // Primary buttons and chips.
      expect(ratio(accentForeground, accent), `${label} accent text`).toBeGreaterThanOrEqual(4.5);
      // Progress ring / focus: non-text UI (3:1).
      expect(ratio(accent, background), `${label} accent/bg`).toBeGreaterThanOrEqual(3);
      expect(ratio(accent, surface), `${label} accent/surface`).toBeGreaterThanOrEqual(3);
    }
  });

  it("only references manifest assets, with real files and matching hashes", () => {
    for (const a of assetsOf(doc)) {
      const m = ASSET_MANIFEST[a.id as keyof typeof ASSET_MANIFEST];
      expect(m, a.id).toBeDefined();
      expect(a.url).toBe(`${PRESET_ASSET_BASE}/${m.file}`);
      expect(a.sha256).toBe(m.sha256);
      expect([a.width, a.height]).toEqual([m.width, m.height]);
      expect(a.mime).toBe("image/webp");
    }
    const bg = doc.branding.background?.image;
    if (bg) expect(bg.width).toBeLessThanOrEqual(LAYOUT_LIMITS.imageMaxPx);
  });
});

describe("assets on disk", () => {
  it("match the manifest (sha256), stay under the size limits and are under 2560 px", () => {
    for (const [id, m] of Object.entries(ASSET_MANIFEST)) {
      const url = new URL(m.file, assetsDir);
      expect(existsSync(url), id).toBe(true);
      const bytes = readFileSync(url);
      expect(createHash("sha256").update(bytes).digest("hex"), id).toBe(m.sha256);
      expect(statSync(url).size).toBe(m.bytes);
      const limit = id.endsWith("-bg") ? LAYOUT_LIMITS.backgroundBytes : LAYOUT_LIMITS.imageBytes;
      expect(m.bytes, id).toBeLessThanOrEqual(limit);
      expect(Math.max(m.width, m.height)).toBeLessThanOrEqual(LAYOUT_LIMITS.imageMaxPx);
      expect(bytes.subarray(0, 4).toString("latin1")).toBe("RIFF");
      expect(bytes.subarray(8, 12).toString("latin1")).toBe("WEBP");
    }
  });

  it("includes a thumbnail per preset once the gallery was generated", () => {
    for (const p of PRESETS) {
      const url = new URL(`thumbnails/${p.id}.webp`, assetsDir);
      expect(existsSync(url), p.id).toBe(true);
      expect(statSync(url).size).toBeLessThanOrEqual(LAYOUT_LIMITS.imageBytes);
    }
  });

  it("uses only generic partner names", () => {
    const text = JSON.stringify(PRESETS.map((p) => p.doc));
    expect(text).toMatch(/Partner [ABC]|partner-[abc]/);
  });
});
