import { PRESETS, withAssetOrigin } from "@flowgate/layout-presets";
import { describe, expect, it } from "vitest";
import { validateLayout } from "../src/index.ts";
import { policy } from "./helpers.ts";

describe("presets", () => {
  for (const p of PRESETS) {
    it(`${p.id} validates with no errors`, () => {
      const res = validateLayout(withAssetOrigin(p.doc, policy.assetOrigin), policy);
      const errors = res.issues.filter((i) => i.severity === "error");
      expect(errors).toEqual([]);
      expect(res.ok).toBe(true);
      expect(res.doc?.layoutId).toBe(p.doc.layoutId);
    });
  }

  it("the html starter keeps its slots and rewrites nothing harmful", () => {
    const p = PRESETS.find((x) => x.id === "html-starter");
    const res = validateLayout(withAssetOrigin(p?.doc, policy.assetOrigin), policy);
    expect(res.doc?.template?.slots).toContain("queue-status");
    expect(res.doc?.template?.html.en).toContain('<flowgate-slot name="queue-status">');
    expect(res.doc?.template?.css).toContain(".fg-custom");
  });

  it("presets with off-origin assets are rejected", () => {
    const p = PRESETS.find((x) => x.doc.branding.logo);
    const res = validateLayout(p?.doc, policy);
    expect(res.ok).toBe(false);
    expect(res.issues.some((i) => i.code === "ASSET_ORIGIN")).toBe(true);
  });
});
