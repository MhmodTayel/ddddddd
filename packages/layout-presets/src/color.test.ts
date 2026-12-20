import { describe, expect, it } from "vitest";
import { contrast, luminance, parseColor } from "./color.ts";

describe("colour maths", () => {
  it("matches the WCAG reference values", () => {
    expect(contrast("#000000", "#ffffff")).toBeCloseTo(21, 1);
    expect(contrast("#777777", "#ffffff")).toBeCloseTo(4.48, 1);
    expect(luminance("#ffffff")).toBeCloseTo(1, 5);
  });
  it("converts OKLCH", () => {
    expect(luminance("oklch(1 0 0)")).toBeCloseTo(1, 2);
    expect(luminance("oklch(0 0 0)")).toBeCloseTo(0, 3);
    const [r, g, b] = parseColor("oklch(0.628 0.2577 29.23)"); // ≈ sRGB red
    expect(r).toBeGreaterThan(0.98);
    expect(g).toBeLessThan(0.05);
    expect(b).toBeLessThan(0.05);
    expect(contrast("oklch(0.5 0 0)", "#ffffff")).toBeGreaterThan(4);
  });
  it("rejects unsupported formats", () => {
    expect(() => parseColor("red")).toThrow();
  });
});
