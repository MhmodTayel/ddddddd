import { describe, expect, it } from "vitest";
import { checkImageFile, sizeLimit } from "./upload.ts";

describe("checkImageFile", () => {
  it("accepts supported images within the limit", () => {
    expect(checkImageFile({ type: "image/png", size: 1000 }, "logo")).toBeNull();
    expect(checkImageFile({ type: "image/svg+xml", size: 10 }, "favicon")).toBeNull();
  });
  it("rejects other types, empty files and oversize files", () => {
    expect(checkImageFile({ type: "application/pdf", size: 10 }, "logo")).toBe("type");
    expect(checkImageFile({ type: "", size: 10 }, "logo")).toBe("type");
    expect(checkImageFile({ type: "image/png", size: 0 }, "logo")).toBe("empty");
    expect(checkImageFile({ type: "image/png", size: sizeLimit("logo") + 1 }, "logo")).toBe("size");
  });
  it("allows bigger backgrounds than logos", () => {
    const size = 500 * 1024;
    expect(checkImageFile({ type: "image/webp", size }, "background")).toBeNull();
    expect(checkImageFile({ type: "image/webp", size }, "image")).toBe("size");
  });
});
