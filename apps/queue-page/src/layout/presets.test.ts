import { PRESETS } from "@flowgate/layout-presets";
import { beforeEach, describe, expect, it } from "vitest";
import { allBlocks } from "./blocks.ts";
import { DEFAULT_LAYOUT } from "./defaults.ts";
import { presetLayout } from "./presets.ts";
import { allowLocalAssets, buildThemeCss, hasBackground, isValidColor } from "./theme.ts";
import { parseLayout, safeLayout } from "./validate.ts";

beforeEach(() => allowLocalAssets(null));

describe.each(PRESETS)("preset $id in the queue page", (preset) => {
  it("passes parseLayout / safeLayout unchanged", () => {
    const parsed = parseLayout(preset.doc);
    expect(parsed).not.toBeNull();
    expect(safeLayout(preset.doc)).not.toBe(DEFAULT_LAYOUT);
    expect(safeLayout(preset.doc).layoutId).toBe(preset.doc.layoutId);
    expect(parsed?.mode).toBe(preset.mode);
    if (parsed?.page) {
      // no block was dropped as "unknown"
      expect(allBlocks(parsed.page)).toHaveLength(allBlocks(preset.doc.page as never).length);
      expect(allBlocks(parsed.page).filter((b) => b.type === "queue-status")).toHaveLength(1);
    }
  });

  it("has only valid colours and renders its theme CSS with its background", () => {
    for (const set of [preset.doc.theme.light, preset.doc.theme.dark]) {
      for (const v of Object.values(set ?? {})) expect(isValidColor(v)).toBe(true);
    }
    const css = buildThemeCss(preset.doc);
    expect(css).toContain(preset.doc.theme.light.accent);
    expect(hasBackground(preset.doc)).toBe(Boolean(preset.doc.branding.background));
    if (preset.doc.branding.background?.image) expect(css).toContain("background-image");
  });

  it("serves its assets from the mock origin", () => {
    allowLocalAssets("http://localhost:4179/presets/");
    const local = presetLayout(preset.id, "http://localhost:4179");
    expect(local).not.toBeNull();
    expect(JSON.stringify(local)).not.toContain("assets.flowgate.example");
    expect(hasBackground(local as never)).toBe(Boolean(preset.doc.branding.background));
  });
});

it("presetLayout returns null for an unknown id", () => {
  expect(presetLayout("nope", "http://x")).toBeNull();
});
