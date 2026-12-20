import type { CopyOverrides, LayoutBlock, LayoutDoc } from "@flowgate/protocol";
import { beforeEach, describe, expect, it } from "vitest";
import { ar } from "../i18n/ar.ts";
import { en } from "../i18n/en.ts";
import { visibleBlocks } from "./blocks.ts";
import { type CopyContext, fillPlaceholders, resolveCopy } from "./copy.ts";
import { DEFAULT_LAYOUT } from "./defaults.ts";
import { parseInline, parseMarkdown, safeLinkHref } from "./markdown.ts";
import { blocksSample, htmlSample } from "./samples/index.ts";
import {
  allowLocalAssets,
  buildThemeCss,
  isSafeHttpsUrl,
  isValidColor,
  resolveScheme,
} from "./theme.ts";
import { isSafeCss, parseLayout, safeLayout } from "./validate.ts";

const ORIGIN = "https://assets.example";
beforeEach(() => allowLocalAssets(null));

describe("colour and URL validation", () => {
  it("accepts hex and oklch only", () => {
    for (const ok of ["#0b6e4f", "#0b6e4fcc", "oklch(0.52 0.2 272)", "oklch(70% 0.15 272 / 0.5)"]) {
      expect(isValidColor(ok), ok).toBe(true);
    }
    for (const bad of [
      "red",
      "#fff",
      "rgb(0,0,0)",
      "#12345g",
      "oklch(0.5 0.2 272); background:url(x)",
      "var(--x)",
      "url(https://x)",
      "oklch(0.5 0.2)",
      "",
      42,
      null,
    ]) {
      expect(isValidColor(bad), String(bad)).toBe(false);
    }
  });
  it("https URLs only, with no quote/paren breakouts", () => {
    expect(isSafeHttpsUrl("https://a.example/x.png")).toBe(true);
    expect(isSafeHttpsUrl("http://a.example/x.png")).toBe(false);
    expect(isSafeHttpsUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeHttpsUrl('https://a.example/x.png");color:red')).toBe(false);
    expect(isSafeHttpsUrl("https://a.example/a b")).toBe(false);
    expect(isSafeHttpsUrl("https://")).toBe(false);
  });
  it("mock mode may allow one same-origin sample prefix", () => {
    expect(isSafeHttpsUrl("http://localhost:5173/samples/a.svg")).toBe(false);
    allowLocalAssets("http://localhost:5173/samples/");
    expect(isSafeHttpsUrl("http://localhost:5173/samples/a.svg")).toBe(true);
    expect(isSafeHttpsUrl("http://localhost:5173/other.svg")).toBe(false);
  });
});

describe("buildThemeCss (applyTheme validation)", () => {
  it("emits validated light and dark variables, radius and font", () => {
    const css = buildThemeCss(blocksSample(ORIGIN));
    expect(css).toContain("--accent:#0b6e4f;");
    expect(css).toContain("html.dark{");
    expect(css).toContain("--accent:#34d399;");
    expect(css).toContain("--radius:1rem;");
    expect(css).toContain(`url("${ORIGIN}/samples/stadium-bg.svg")`);
  });
  it("falls back to defaults for invalid colours (no injection)", () => {
    const doc: LayoutDoc = {
      ...DEFAULT_LAYOUT,
      theme: {
        ...DEFAULT_LAYOUT.theme,
        light: { accent: "red; } body{display:none", background: "#ZZZZZZ", foreground: "#111111" },
      },
    };
    const css = buildThemeCss(doc);
    expect(css).not.toContain("display:none");
    expect(css).toContain("--accent:oklch(0.52 0.2 272);");
    expect(css).toContain("--foreground:#111111;");
    expect(css).not.toContain("ZZZZZZ");
  });
  it("drops unsafe background images and clamps overlay/blur", () => {
    const doc: LayoutDoc = {
      ...DEFAULT_LAYOUT,
      branding: {
        showPoweredBy: false,
        background: {
          image: {
            id: "x",
            url: 'javascript:alert(1)")',
            sha256: "",
            mime: "image/png",
            width: 1,
            height: 1,
          },
          fit: "cover",
          position: "center",
          overlay: 5,
          blur: 999,
        },
      },
    };
    const css = buildThemeCss(doc);
    expect(css).not.toContain("javascript");
    expect(css).not.toContain("background-image");
    expect(css).toContain("blur(24px)");
    expect(css).toContain("90%");
  });
  it("unknown radius/font enums fall back", () => {
    const doc = {
      ...DEFAULT_LAYOUT,
      theme: { ...DEFAULT_LAYOUT.theme, radius: "huge", font: "comic" },
    } as unknown as LayoutDoc;
    const css = buildThemeCss(doc);
    expect(css).toContain("--radius:0.75rem;");
    expect(css).toContain('"Inter"');
  });
  it("resolves the colour scheme", () => {
    expect(resolveScheme({ ...DEFAULT_LAYOUT.theme, colorScheme: "system" }, true)).toBe("dark");
    expect(resolveScheme({ ...DEFAULT_LAYOUT.theme, colorScheme: "light" }, true)).toBe("light");
    expect(resolveScheme({ ...DEFAULT_LAYOUT.theme, colorScheme: "dark" }, false)).toBe("dark");
  });
});

describe("resolveCopy", () => {
  const strings = { en, ar };
  const ctx = (overrides: CopyOverrides, defaultLocale: "en" | "ar" = "en"): CopyContext => ({
    overrides,
    defaultLocale,
    strings,
  });
  it("falls back to the built-in i18n string", () => {
    expect(resolveCopy("yourTurn.title", "en", {}, ctx({}))).toBe(en.turn.title);
    expect(resolveCopy("yourTurn.title", "ar", {}, ctx({}))).toBe(ar.turn.title);
  });
  it("uses the override for the locale, then the default locale", () => {
    const o: CopyOverrides = { "yourTurn.title": { en: "Go go go!", ar: "هيا!" } };
    expect(resolveCopy("yourTurn.title", "ar", {}, ctx(o))).toBe("هيا!");
    const onlyEn: CopyOverrides = { "yourTurn.title": { en: "Go go go!" } };
    expect(resolveCopy("yourTurn.title", "ar", {}, ctx(onlyEn))).toBe("Go go go!");
    expect(resolveCopy("yourTurn.title", "ar", {}, ctx(onlyEn, "ar"))).toBe("Go go go!");
  });
  it("substitutes placeholders and blanks unknown ones", () => {
    const o: CopyOverrides = {
      "waiting.title": { en: "{usersAhead} ahead, about {eta} ({nope})" },
    };
    expect(resolveCopy("waiting.title", "en", { usersAhead: "1,284", eta: "6 min" }, ctx(o))).toBe(
      "1,284 ahead, about 6 min ()",
    );
  });
  it("ignores blank overrides and does not execute prototype keys", () => {
    const o: CopyOverrides = { "ended.title": { en: "   " } };
    expect(resolveCopy("ended.title", "en", {}, ctx(o))).toBe(en.ended.title);
    expect(fillPlaceholders("{constructor}{toString}", {})).toBe("");
  });
  it("event.name defaults to the room title via {eventName}", () => {
    expect(resolveCopy("event.name", "en", { eventName: "Final" }, ctx({}))).toBe("Final");
  });
});

describe("visibleBlocks", () => {
  const b = (id: string, visibleIn?: LayoutBlock["visibleIn"]): LayoutBlock => ({
    id,
    type: "divider",
    visibleIn,
  });
  it("filters by visibleIn and shows blocks without it everywhere", () => {
    const blocks = [b("all"), b("w", ["waiting"]), b("p", ["prequeue", "paused"])];
    expect(visibleBlocks(blocks, "waiting").map((x) => x.id)).toEqual(["all", "w"]);
    expect(visibleBlocks(blocks, "paused").map((x) => x.id)).toEqual(["all", "p"]);
    expect(visibleBlocks(blocks, "ended").map((x) => x.id)).toEqual(["all"]);
  });
  it("never hides queue-status", () => {
    const qs: LayoutBlock = {
      id: "qs",
      type: "queue-status",
      visibleIn: ["ended"],
      show: { usersAhead: true, eta: true, progress: true, rate: true, lastUpdated: true },
    };
    expect(visibleBlocks([qs], "waiting")).toHaveLength(1);
  });
});

describe("restricted markdown", () => {
  it("parses paragraphs, bold, italic, lists and https links", () => {
    const md = parseMarkdown(
      "Hello **bold** and _it_ [x](https://a.example/p)\n\n- one\n- two\n\n1. a\n2. b",
    );
    expect(md.map((x) => x.t)).toEqual(["p", "ul", "ol"]);
    const p = md[0];
    expect(p?.t === "p" && p.c.map((i) => i.t)).toEqual([
      "text",
      "bold",
      "text",
      "italic",
      "text",
      "link",
    ]);
  });
  it("drops javascript:, data:, http: and relative links but keeps the label", () => {
    for (const href of [
      "javascript:alert(1)",
      "data:text/html,x",
      "http://a.example",
      "/x",
      "//evil",
    ]) {
      const inl = parseInline(`[click](${href})`);
      expect(inl.every((n) => n.t === "text")).toBe(true);
      const joined = inl.map((n) => (n.t === "text" ? n.v : "")).join("");
      expect(joined.startsWith("click")).toBe(true);
      expect(joined).not.toMatch(/javascript|data:|evil/);
      expect(safeLinkHref(href)).toBeNull();
    }
    expect(safeLinkHref("https://user:pw@a.example/")).toBeNull();
  });
  it("treats HTML as literal text (React escapes it)", () => {
    const md = parseMarkdown("<img src=x onerror=alert(1)> <script>alert(1)</script>");
    expect(md).toEqual([
      { t: "p", c: [{ t: "text", v: "<img src=x onerror=alert(1)> <script>alert(1)</script>" }] },
    ]);
  });
  it("bounds the input and nesting", () => {
    expect(
      parseMarkdown("a".repeat(10_000)).flatMap((b) => (b.t === "p" ? b.c : []))[0],
    ).toMatchObject({
      v: "a".repeat(4000),
    });
    expect(() => parseInline(`${"**".repeat(500)}x`)).not.toThrow();
  });
  it("unclosed markers stay literal", () => {
    expect(parseInline("**bold _it")).toEqual([{ t: "text", v: "**bold _it" }]);
  });
});

describe("parseLayout / safeLayout fallback rules", () => {
  it("accepts the default and both samples", () => {
    expect(parseLayout(DEFAULT_LAYOUT)).not.toBeNull();
    expect(parseLayout(blocksSample(ORIGIN))).not.toBeNull();
    expect(parseLayout(htmlSample(ORIGIN))).not.toBeNull();
  });
  it("garbage, wrong schema or unknown mode → DEFAULT_LAYOUT", () => {
    for (const bad of [
      null,
      42,
      "x",
      [],
      {},
      { ...DEFAULT_LAYOUT, schema: 2 },
      { ...DEFAULT_LAYOUT, mode: "wat" },
    ]) {
      expect(safeLayout(bad)).toBe(DEFAULT_LAYOUT);
    }
  });
  it("blocks mode without exactly one queue-status → default", () => {
    const doc = blocksSample(ORIGIN);
    const none = {
      ...doc,
      page: { ...doc.page, main: doc.page?.main.filter((b) => b.type !== "queue-status") },
    };
    expect(safeLayout(none)).toBe(DEFAULT_LAYOUT);
    const qs = doc.page?.main.find((b) => b.type === "queue-status") as LayoutBlock;
    const twice = {
      ...doc,
      page: { ...doc.page, aside: [...(doc.page?.aside ?? []), { ...qs, id: "qs2" }] },
    };
    expect(safeLayout(twice)).toBe(DEFAULT_LAYOUT);
  });
  it("blocks mode skips unknown block types instead of failing", () => {
    const doc = blocksSample(ORIGIN);
    const withUnknown = {
      ...doc,
      page: { ...doc.page, footer: [{ id: "z", type: "hologram" }, ...(doc.page?.footer ?? [])] },
    };
    const parsed = parseLayout(withUnknown);
    expect(parsed?.page?.footer.map((b) => b.type)).toEqual(["text"]);
  });
  it("blocks mode: too many blocks or malformed region → default", () => {
    const doc = blocksSample(ORIGIN);
    const many = Array.from({ length: 21 }, (_, i) => ({ id: `d${i}`, type: "divider" }));
    expect(safeLayout({ ...doc, page: { ...doc.page, footer: many } })).toBe(DEFAULT_LAYOUT);
    expect(safeLayout({ ...doc, page: { ...doc.page, header: "nope" } })).toBe(DEFAULT_LAYOUT);
    expect(safeLayout({ ...doc, page: undefined })).toBe(DEFAULT_LAYOUT);
  });
  it("html mode: needs a queue-status slot in the html of every locale", () => {
    const doc = htmlSample(ORIGIN);
    const noSlot = {
      ...doc,
      template: { ...doc.template, html: { en: "<p>hi</p>", ar: doc.template?.html.ar } },
    };
    expect(safeLayout(noSlot)).toBe(DEFAULT_LAYOUT);
    const noDeclared = { ...doc, template: { ...doc.template, slots: ["countdown"] } };
    expect(safeLayout(noDeclared)).toBe(DEFAULT_LAYOUT);
  });
  it("html mode: unsafe CSS → default", () => {
    const doc = htmlSample(ORIGIN);
    for (const css of [
      "@import url(https://evil.example/x.css);",
      ".a{background:url(http://evil.example/x.png)}",
      ".a{background:url(data:image/png;base64,AAAA)}",
      ".a{width:expression(alert(1))}",
      "</style><script>alert(1)</script>",
    ]) {
      expect(safeLayout({ ...doc, template: { ...doc.template, css } }), css).toBe(DEFAULT_LAYOUT);
    }
    expect(isSafeCss(".a{background:url(https://assets.example/a.png)}")).toBe(true);
  });
});
