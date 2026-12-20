import { PRESETS } from "@flowgate/layout-presets";
import type { LayoutDoc } from "@flowgate/protocol";
import { describe, expect, it } from "vitest";
import { contrastRatio } from "../lib/color.ts";
import { contrastPairs, suggestForeground } from "./contrast.ts";
import { allBlocks, localIssues, regionsFor, stepBlock } from "./draft.ts";
import { DEVICE_VIEWPORT, previewDir, previewScale } from "./preview.ts";

const blocksDoc = (): LayoutDoc => {
  const p = PRESETS.find((x) => x.id === "info-sidebar")?.doc as LayoutDoc;
  return structuredClone(p);
};

describe("contrast pairs (WCAG AA)", () => {
  it("passes the defaults and flags a low-contrast secondary text on surface", () => {
    const ok = contrastPairs({ accent: "#0070f0" }, "light");
    expect(ok.find((p) => p.id === "text")?.pass).toBe(true);
    const bad = contrastPairs({ accent: "#0070f0", muted: "#cccccc", surface: "#ffffff" }, "light");
    const sec = bad.find((p) => p.id === "secondarySurface");
    expect(sec?.pass).toBe(false);
    expect(sec?.fixKey).toBe("muted");
    expect(sec?.min).toBe(4.5);
  });
  it("uses 3:1 for the accent against the background (UI components)", () => {
    const p = contrastPairs({ accent: "#e0e0ff" }, "light").find((x) => x.id === "accent");
    expect(p?.min).toBe(3);
    expect(p?.pass).toBe(false);
  });
  it("suggestForeground reaches the requested ratio", () => {
    for (const [fg, bg] of [
      ["#cccccc", "#ffffff"],
      ["#555555", "#18181b"],
      ["#7777ff", "#ffffff"],
    ] as const) {
      const s = suggestForeground(fg, bg, 4.5) as string;
      expect(contrastRatio(s, bg) ?? 0).toBeGreaterThanOrEqual(4.5);
    }
    expect(suggestForeground("nope", "#fff", 4.5)).toBeNull();
  });
  it("adds surface pairs as warnings only (never blocking)", () => {
    const d = blocksDoc();
    d.theme.light = {
      ...d.theme.light,
      muted: "#bbbbbb",
      surface: "#ffffff",
      background: "#000000",
    };
    const issues = localIssues(d).filter((i) => i.path.endsWith("secondarySurface"));
    expect(issues).toHaveLength(1);
    expect(issues[0]?.severity).toBe("warning");
  });
});

describe("keyboard block moves", () => {
  it("steps within a region and flows into the neighbouring region at the edges", () => {
    const doc = blocksDoc();
    const page = doc.page as NonNullable<LayoutDoc["page"]>;
    const regions = regionsFor(page.arrangement);
    const count = allBlocks(page).length;
    const first = regions.find((r) => page[r].length > 0) as (typeof regions)[number];
    const id = (page[first][0] as { id: string }).id;
    // Moving the first block of the page up has nowhere to go.
    if (regions.indexOf(first) === 0) expect(stepBlock(doc, id, -1)).toBeNull();
    const down = stepBlock(doc, id, 1);
    expect(down).not.toBeNull();
    expect(allBlocks(down?.doc.page as NonNullable<LayoutDoc["page"]>)).toHaveLength(count);
    // Up then down returns to the start.
    const back = stepBlock(down?.doc as LayoutDoc, id, -1);
    expect(JSON.stringify(back?.doc.page)).toBe(JSON.stringify(page));
  });
  it("crosses into the next region from the last position", () => {
    const doc = blocksDoc();
    const page = doc.page as NonNullable<LayoutDoc["page"]>;
    const regions = regionsFor(page.arrangement);
    const ri = regions.findIndex((r, i) => page[r].length > 0 && i < regions.length - 1);
    const from = regions[ri] as (typeof regions)[number];
    const last = page[from][page[from].length - 1] as { id: string };
    const res = stepBlock(doc, last.id, 1);
    expect(res?.region).toBe(regions[ri + 1]);
    expect(res?.position).toBe(1);
  });
  it("hides the aside region in a single-column page", () => {
    expect(regionsFor("single")).not.toContain("aside");
    expect(regionsFor("main-aside")).toContain("aside");
  });
});

describe("preview devices", () => {
  it("scales a device into the available width without enlarging", () => {
    expect(previewScale(780, "mobile")).toBe(1);
    expect(previewScale(384, "tablet")).toBeCloseTo(0.5);
    expect(previewScale(640, "desktop")).toBeCloseTo(0.5);
    expect(previewScale(10, "desktop")).toBe(0.25);
    expect(previewScale(0, "desktop")).toBe(1);
    expect(DEVICE_VIEWPORT.desktop.width).toBeGreaterThan(DEVICE_VIEWPORT.tablet.width);
  });
  it("maps the preview language to a direction", () => {
    expect(previewDir("ar")).toBe("rtl");
    expect(previewDir("en")).toBe("ltr");
  });
});
