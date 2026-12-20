import { describe, expect, it } from "vitest";
import { ar } from "./ar.ts";
import { detectLang, formatNumber, pad2 } from "./index.ts";

describe("i18n helpers", () => {
  it("detects the language: query > storage > navigator", () => {
    expect(detectLang(new URLSearchParams("lang=ar"), "en", "en-US")).toBe("ar");
    expect(detectLang(new URLSearchParams(""), "ar", "en-US")).toBe("ar");
    expect(detectLang(new URLSearchParams(""), null, "ar-EG")).toBe("ar");
    expect(detectLang(new URLSearchParams(""), "xx", "fr")).toBe("en");
  });
  it("uses Arabic-Indic digits in Arabic", () => {
    expect(formatNumber("ar", 1284)).toBe("١٬٢٨٤");
    expect(formatNumber("en", 1284)).toBe("1,284");
    expect(pad2("ar", 7)).toBe("٠٧");
    expect(pad2("en", 7)).toBe("07");
  });
  it("Arabic minute plurals", () => {
    expect(ar.queue.minutes(1, "١")).toBe("دقيقة واحدة");
    expect(ar.queue.minutes(2, "٢")).toBe("دقيقتان");
    expect(ar.queue.minutes(6, "٦")).toBe("٦ دقائق");
    expect(ar.queue.minutes(12, "١٢")).toBe("١٢ دقيقة");
  });
});

describe("copy parity", () => {
  const shape = (o: unknown): unknown =>
    typeof o === "object" && o !== null
      ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, shape(v)]))
      : typeof o;
  it("English and Arabic have the same keys (incl. the invite gate)", async () => {
    const { en } = await import("./en.ts");
    expect(shape(ar)).toEqual(shape(en));
    expect(Object.keys(en.invite)).toContain("notify");
  });
});
