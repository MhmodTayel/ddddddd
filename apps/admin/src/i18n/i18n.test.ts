import { describe, expect, it } from "vitest";
import { ar } from "./ar.ts";
import { en } from "./en.ts";
import { getLang, intlLocale, isRtl, localized, setLang, t } from "./index.ts";

type Tree = { [k: string]: unknown };

/** Every dotted path of en with the kind of leaf, to compare with ar. */
function paths(o: Tree, prefix = ""): string[] {
  return Object.entries(o).flatMap(([k, v]) => {
    const p = prefix ? `${prefix}.${k}` : k;
    return typeof v === "object" && v !== null ? paths(v as Tree, p) : [`${p}:${typeof v}`];
  });
}

const leaves = (o: Tree): unknown[] =>
  Object.values(o).flatMap((v) => (typeof v === "object" && v !== null ? leaves(v as Tree) : [v]));

describe("ar mirrors en", () => {
  it("has exactly the same keys and leaf kinds", () => {
    expect(paths(ar as unknown as Tree).sort()).toEqual(paths(en as unknown as Tree).sort());
  });
  it("has no empty strings and keeps the Latin product name", () => {
    for (const v of leaves(ar as unknown as Tree)) {
      if (typeof v === "string" && v !== "—") expect(v.trim()).not.toBe("");
    }
    expect(ar.brand).toBe("FlowGate");
  });
  it("uses Western digits only (no Arabic-Indic digits)", () => {
    const text = JSON.stringify(ar, (_k, v) => (typeof v === "function" ? String(v) : v));
    expect(text).not.toMatch(/[٠-٩۰-۹]/);
  });
  it("function strings render with Western digits", () => {
    expect(ar.rooms.summary(1, 10, 42)).toBe("عرض 1–10 من 42");
    expect(ar.fields.redisRooms(3)).toContain("3");
  });
  it("translates every enum-like table completely", () => {
    for (const k of Object.keys(en.blocks.types)) {
      expect(ar.blocks.types[k as keyof typeof ar.blocks.types]).toBeTruthy();
    }
    for (const k of Object.keys(en.rooms.phase)) {
      expect(ar.rooms.phase[k as keyof typeof ar.rooms.phase]).toBeTruthy();
    }
  });
});

describe("language state", () => {
  it("switches `t`, direction and Intl locale, and picks bilingual text", () => {
    expect(getLang()).toBe("en");
    expect(t.nav.rooms).toBe("Rooms");
    expect(localized({ en: "Derby", ar: "الديربي" })).toBe("Derby");
    setLang("ar");
    expect(getLang()).toBe("ar");
    expect(isRtl()).toBe(true);
    expect(t.nav.rooms).toBe("الغرف");
    expect(intlLocale()).toBe("ar-EG-u-nu-latn");
    expect(localized({ en: "Derby", ar: "الديربي" })).toBe("الديربي");
    expect(localized({ en: "Only English", ar: " " })).toBe("Only English");
    expect(localized(null)).toBe("");
    setLang("en");
    expect(t.nav.rooms).toBe("Rooms");
  });
  it("formats Arabic dates and numbers with Western digits", () => {
    const loc = "ar-EG-u-nu-latn";
    const d = new Intl.DateTimeFormat(loc, {
      dateStyle: "medium",
      timeZone: "Africa/Cairo",
    }).format(new Date("2027-01-09T19:00:00Z"));
    expect(d).toMatch(/2027/);
    expect(d).not.toMatch(/[٠-٩]/);
    expect(new Intl.NumberFormat(loc).format(1234567)).not.toMatch(/[٠-٩]/);
  });
});
