import { LAYOUT_LIMITS, type LayoutDoc } from "@flowgate/protocol";
import { describe, expect, it } from "vitest";
import { contrastIssues, validateLayout } from "../src/index.ts";
import { blocksDoc, clone, htmlDoc, policy, preset } from "./helpers.ts";

const run = (d: unknown) => validateLayout(d, policy);
const codes = (d: unknown) => run(d).issues.map((i) => `${i.severity}:${i.code}@${i.path}`);
const errorCodes = (d: unknown) =>
  run(d)
    .issues.filter((i) => i.severity === "error")
    .map((i) => i.code);

describe("validateLayout: structure", () => {
  it("rejects non-objects and oversize documents", () => {
    for (const bad of [null, 1, "x", [], undefined]) {
      const r = run(bad);
      expect(r.ok).toBe(false);
      expect(r.doc).toBeNull();
    }
    const big = blocksDoc();
    big.name = "x".repeat(10);
    big.page?.main.push({
      id: "t",
      type: "text",
      markdown: { en: "y".repeat(LAYOUT_LIMITS.textChars) },
    });
    for (let i = 0; i < 20; i++) {
      big.page?.footer.push({
        id: `t${i}`,
        type: "text",
        markdown: { en: "y".repeat(LAYOUT_LIMITS.textChars) },
      });
    }
    const r = run(big);
    expect(r.ok).toBe(false);
    expect(r.issues.map((i) => i.code)).toContain("DOC_TOO_LARGE");
  });

  it("reports precise paths and strips unknown properties", () => {
    const d = blocksDoc() as unknown as Record<string, unknown>;
    d.evil = "<script>";
    (d.theme as Record<string, unknown>).extra = 1;
    const r = run(d);
    expect(r.ok).toBe(true);
    expect(JSON.stringify(r.doc)).not.toContain("evil");
    expect(JSON.stringify(r.doc)).not.toContain("extra");
  });

  it("is idempotent", () => {
    const first = run(preset("concert"));
    const second = run(first.doc);
    expect(second.doc).toEqual(first.doc);
    expect(second.ok).toBe(true);
  });

  it("mode consistency", () => {
    const a = blocksDoc();
    a.mode = "theme";
    expect(errorCodes(a)).toContain("MODE_MISMATCH");
    const b = blocksDoc();
    b.mode = "html";
    expect(errorCodes(b)).toEqual(expect.arrayContaining(["MODE_MISMATCH", "REQUIRED"]));
    const c = htmlDoc();
    c.page = blocksDoc().page;
    expect(errorCodes(c)).toContain("MODE_MISMATCH");
    const d = blocksDoc();
    d.mode = "blocks";
    d.page = undefined;
    expect(run(d).ok).toBe(false);
    const e = clone(preset("classic"));
    e.template = htmlDoc().template;
    expect(errorCodes(e)).toContain("MODE_MISMATCH");
  });

  it("locales", () => {
    const d = blocksDoc();
    d.locales = ["en"];
    d.defaultLocale = "ar";
    expect(run(d).ok).toBe(false);
    d.locales = ["fr" as "en"];
    expect(run(d).ok).toBe(false);
  });
});

describe("validateLayout: blocks", () => {
  it("requires exactly one queue-status", () => {
    const none = blocksDoc();
    if (none.page) none.page.main = [];
    expect(codes(none)).toContain("error:QUEUE_STATUS_COUNT@page");

    const two = blocksDoc();
    two.page?.aside.push({
      id: "status2",
      type: "queue-status",
      show: { usersAhead: true, eta: true, progress: true, rate: false, lastUpdated: true },
    });
    expect(codes(two)).toContain("error:QUEUE_STATUS_COUNT@page");
  });

  it("block ids are unique", () => {
    const d = blocksDoc();
    d.page?.footer.push({ id: "status", type: "divider" });
    const r = run(d);
    expect(r.issues.find((i) => i.code === "DUPLICATE_ID")?.path).toBe("page.footer[0].id");
  });

  it("enforces region and total limits", () => {
    const d = blocksDoc();
    for (let i = 0; i < LAYOUT_LIMITS.blocksPerRegion; i++)
      d.page?.main.push({ id: `d${i}`, type: "divider" });
    expect(codes(d)).toContain("error:TOO_MANY_BLOCKS@page.main");
    const e = blocksDoc();
    const fill = (region: "header" | "aside" | "footer", n: number, p: string) => {
      for (let i = 0; i < n; i++) e.page?.[region].push({ id: `${p}${i}`, type: "divider" });
    };
    fill("header", 20, "h");
    fill("aside", 20, "a");
    fill("footer", 1, "f");
    expect(codes(e)).toContain("error:TOO_MANY_BLOCKS@page");
  });

  it("visibleIn values are checked; queue-status ignores it", () => {
    const d = blocksDoc();
    d.page?.main.push({ id: "t", type: "divider", visibleIn: ["waiting", "nope" as "waiting"] });
    expect(codes(d)).toContain("error:INVALID_VALUE@page.main[1].visibleIn[1]");
    const e = blocksDoc();
    if (e.page?.main[0]) e.page.main[0].visibleIn = ["waiting"];
    const r = run(e);
    expect(r.ok).toBe(true);
    expect(r.issues.map((i) => i.code)).toContain("VISIBLE_IN_IGNORED");
    expect(r.doc?.page?.main[0]?.visibleIn).toBeUndefined();
  });

  it("rejects unknown block types and bad fields with exact paths", () => {
    const d = blocksDoc();
    d.page?.main.push({ id: "x", type: "carousel" } as never);
    d.page?.main.push({ id: "h", type: "heading", level: 7, text: { en: "a" } } as never);
    const c = codes(d);
    expect(c).toContain("error:UNKNOWN_BLOCK_TYPE@page.main[1].type");
    expect(c).toContain("error:INVALID_VALUE@page.main[2].level");
  });

  it("link-button and image hrefs must be https on allowed hosts", () => {
    for (const href of [
      "http://tazkarti.com/x",
      "https://evil.example/x",
      "javascript:alert(1)",
      "https://tazkarti.com.evil.example/",
      "https://tazkarti.com@evil.example/",
      "//tazkarti.com/x",
      "https://tazkarti.com/x y",
    ]) {
      const d = blocksDoc();
      d.page?.main.push({
        id: "b",
        type: "link-button",
        label: { en: "Go" },
        href,
        variant: "primary",
      });
      expect(codes(d), href).toContain("error:LINK_NOT_ALLOWED@page.main[1].href");
    }
    const ok = blocksDoc();
    ok.page?.main.push({
      id: "b",
      type: "link-button",
      label: { en: "Go" },
      href: "https://www.tazkarti.com/help?a=1",
      variant: "ghost",
    });
    expect(run(ok).ok).toBe(true);
  });

  it("markdown links are checked", () => {
    const d = blocksDoc();
    d.page?.main.push({
      id: "t",
      type: "text",
      markdown: {
        en: "ok [a](https://tazkarti.com/x) bad [b](https://evil.example/) [c](javascript:alert(1))",
      },
    });
    const r = run(d);
    expect(r.issues.filter((i) => i.code === "LINK_NOT_ALLOWED").map((i) => i.path)).toEqual([
      "page.main[1].markdown.en",
      "page.main[1].markdown.en",
    ]);
  });

  it("assets must live on the asset origin", () => {
    for (const url of [
      "https://evil.example/a.webp",
      "https://assets.test.example.evil.example/a.webp",
      "https://assets.test.example@evil.example/a.webp",
      "http://assets.test.example/a.webp",
      "data:image/png;base64,AAAA",
      'https://assets.test.example/a".webp',
    ]) {
      const d = preset("hero-banner");
      if (d.branding.logo) d.branding.logo.url = url;
      expect(codes(d), url).toContain("error:ASSET_ORIGIN@branding.logo.url");
    }
  });

  it("http://localhost assets only when the origin itself is localhost", () => {
    const local = { assetOrigin: "http://localhost:4000", allowedLinkHosts: [] };
    const d = preset("hero-banner");
    if (d.branding.logo) d.branding.logo.url = "http://localhost:4000/a.webp";
    const cleaned = JSON.stringify(d)
      .split("https://assets.test.example")
      .join("http://localhost:4000");
    expect(validateLayout(JSON.parse(cleaned), local).ok).toBe(true);
    expect(validateLayout(JSON.parse(cleaned), policy).ok).toBe(false);
    expect(
      validateLayout(d, { assetOrigin: "http://evil.example", allowedLinkHosts: [] }).issues[0]
        ?.code,
    ).toBe("BAD_POLICY");
  });

  it("asset reference fields are validated", () => {
    const d = preset("hero-banner");
    const logo = d.branding.logo;
    if (logo) {
      logo.sha256 = "xyz";
      logo.width = 99999;
      logo.mime = "text/html" as "image/png";
    }
    const c = codes(d);
    expect(c).toContain("error:INVALID_VALUE@branding.logo.sha256");
    expect(c).toContain("error:INVALID_VALUE@branding.logo.width");
    expect(c).toContain("error:INVALID_VALUE@branding.logo.mime");
  });
});

describe("validateLayout: copy and colours", () => {
  it("copy placeholders: only the allowed set", () => {
    const d = blocksDoc();
    d.copy = { "waiting.title": { en: "{usersAhead} ahead, eta {eta}, {queueId}" } };
    expect(run(d).ok).toBe(true);
    d.copy = { "waiting.title": { en: "Hello {userName}" } };
    expect(codes(d)).toContain("error:BAD_PLACEHOLDER@copy.waiting.title.en");
    d.copy = { "waiting.title": { en: "{{copy.x}}" } };
    expect(errorCodes(d)).toContain("BAD_PLACEHOLDER");
  });

  it("unknown copy keys and too-long text", () => {
    const d = blocksDoc();
    d.copy = { "nope.key": { en: "x" } } as never;
    expect(codes(d)).toContain("error:UNKNOWN_COPY_KEY@copy.nope.key");
    d.copy = { "page.title": { en: "x".repeat(LAYOUT_LIMITS.textChars + 1) } };
    expect(codes(d)).toContain("error:TOO_LONG@copy.page.title.en");
  });

  it("colour formats", () => {
    for (const bad of [
      "red",
      "#fff",
      "rgb(0,0,0)",
      "#12345g",
      "url(x)",
      "oklch(0.5 0.1 100); background:url(x)",
      "var(--x)",
      "#ff0000; x:y",
    ]) {
      const d = blocksDoc();
      d.theme.light.accent = bad;
      expect(codes(d), bad).toContain("error:BAD_COLOR@theme.light.accent");
    }
    for (const good of [
      "#4f46e5",
      "#4f46e5cc",
      "oklch(0.52 0.2 272)",
      "oklch(52% 0.2 272 / 0.5)",
    ]) {
      const d = blocksDoc();
      d.theme.light.accent = good;
      expect(errorCodes(d), good).not.toContain("BAD_COLOR");
    }
  });

  it("background fields", () => {
    const d = preset("stadium-night");
    if (d.branding.background) {
      d.branding.background.overlay = 0.95;
      d.branding.background.blur = 40;
      d.branding.background.color = "javascript:1";
    }
    const c = codes(d);
    expect(c).toContain("error:INVALID_VALUE@branding.background.overlay");
    expect(c).toContain("error:INVALID_VALUE@branding.background.blur");
    expect(c).toContain("error:BAD_COLOR@branding.background.color");
  });
});

describe("validateLayout: html mode", () => {
  const SLOT = '<flowgate-slot name="queue-status"></flowgate-slot>';

  it("accepts a minimal template and normalises slots", () => {
    const r = run(htmlDoc(`<p>Hi</p>${SLOT}`));
    expect(r.ok).toBe(true);
    expect(r.doc?.template?.slots).toEqual(["queue-status"]);
  });

  it("missing slot in any locale is an error (after sanitisation)", () => {
    const d = htmlDoc(`<p>no slot</p>`);
    const r = run(d);
    expect(r.ok).toBe(false);
    expect(r.issues.map((i) => i.path)).toEqual(
      expect.arrayContaining(["template.html.en", "template.html.ar"]),
    );
    const e = htmlDoc(SLOT);
    if (e.template) e.template.html.ar = `<script>${SLOT}</script>`;
    expect(codes(e)).toContain("error:MISSING_SLOT@template.html.ar");
    const f = htmlDoc(`<flowgate-slot name="queue-status-x"></flowgate-slot>`);
    expect(errorCodes(f)).toContain("MISSING_SLOT");
    const g = htmlDoc(`<!-- ${SLOT} -->`);
    expect(errorCodes(g)).toContain("MISSING_SLOT");
  });

  it("slot inside an attribute value is not a slot", () => {
    expect(errorCodes(htmlDoc(`<p title='${SLOT}'>x</p>`))).toContain("MISSING_SLOT");
  });

  it("requires the default locale and lists removals", () => {
    const d = htmlDoc(SLOT);
    if (d.template) d.template.html = { ar: `<script>x</script>${SLOT}` };
    const r = run(d);
    expect(r.issues.map((i) => i.code)).toContain("MISSING_DEFAULT_HTML");
    expect(r.removed).toContain("<script> in ar");
  });

  it("duplicate queue-status slot warns", () => {
    const r = run(htmlDoc(SLOT + SLOT));
    expect(r.ok).toBe(true);
    expect(r.issues.map((i) => i.code)).toContain("DUPLICATE_SLOT");
  });

  it("placeholders in html", () => {
    expect(run(htmlDoc(`<h1>{{copy.event.name}}</h1><p>{usersAhead} {eta}</p>${SLOT}`)).ok).toBe(
      true,
    );
    expect(errorCodes(htmlDoc(`<h1>{{copy.bogus}}</h1>${SLOT}`))).toContain("BAD_PLACEHOLDER");
    expect(errorCodes(htmlDoc(`<h1>{secret}</h1>${SLOT}`))).toContain("BAD_PLACEHOLDER");
  });

  it("html and css size limits", () => {
    const big = htmlDoc(SLOT);
    if (big.template)
      big.template.html.en = `${SLOT}<p>${"a".repeat(LAYOUT_LIMITS.htmlBytesPerLocale)}</p>`;
    expect(codes(big)).toContain("error:TOO_LARGE@template.html.en");
    const css = htmlDoc(SLOT, `.a{color:red}${" ".repeat(LAYOUT_LIMITS.cssBytes)}`);
    expect(codes(css)).toContain("error:TOO_LARGE@template.css");
  });

  it("deep nesting is rejected", () => {
    const deep = `${"<div>".repeat(100)}${SLOT}${"</div>".repeat(100)}`;
    expect(errorCodes(htmlDoc(deep))).toContain("HTML_TOO_DEEP");
  });

  it("sanitises html and scopes css in the returned document", () => {
    const d = htmlDoc(
      `<script>alert(1)</script><a href="javascript:alert(1)" onclick="x">x</a><img src="https://evil.example/x.png">${SLOT}`,
      `body{color:red}.a{background:url(https://evil.example/x.png);position:fixed}@import "x";`,
    );
    const r = run(d);
    expect(r.ok).toBe(true);
    expect(r.doc?.template?.html.en).toBe(`<a>x</a>${SLOT}`);
    expect(r.doc?.template?.css).toBe(".fg-custom{color:red}");
    expect(r.removed).toEqual(expect.arrayContaining(["<script> in en", "css: @import"]));
  });

  it("template with unknown declared slots", () => {
    const d = htmlDoc(SLOT);
    if (d.template) d.template.slots = ["queue-status", "evil" as "countdown"];
    expect(codes(d)).toContain("error:UNKNOWN_SLOT@template.slots[1]");
  });
});

describe("contrast", () => {
  const base = (): LayoutDoc => {
    const d = blocksDoc();
    d.theme = {
      colorScheme: "light",
      light: {
        accent: "#4338ca",
        accentForeground: "#ffffff",
        background: "#ffffff",
        surface: "#ffffff",
        foreground: "#111111",
      },
      radius: "md",
      font: "default",
    };
    return d;
  };

  it("a good palette has no issues", () => {
    expect(contrastIssues(base())).toEqual([]);
  });

  it("below 3:1 is an error", () => {
    const d = base();
    d.theme.light.foreground = "#dddddd";
    const issues = contrastIssues(d);
    expect(issues.some((i) => i.severity === "error" && i.code === "CONTRAST_LOW")).toBe(true);
    expect(run(d).ok).toBe(false);
  });

  it("between 3:1 and 4.5:1 is a warning for text", () => {
    const d = base();
    d.theme.light.foreground = "#8a8a8a"; // ≈3.4:1 on white
    const issues = contrastIssues(d);
    expect(issues.length).toBeGreaterThan(0);
    expect(issues.every((i) => i.severity === "warning")).toBe(true);
    expect(run(d).ok).toBe(true);
  });

  it("muted text defaults to HeroUI muted and is checked on background and surface", () => {
    const d = base();
    d.theme.light.background = "#777777";
    d.theme.light.surface = "#777777";
    d.theme.light.foreground = "#000000";
    expect(contrastIssues(d).some((i) => /muted/.test(i.message))).toBe(true);
    d.theme.light.muted = "#ffffff";
    d.theme.light.background = "#ffffff";
    d.theme.light.surface = "#ffffff";
    expect(contrastIssues(d).some((i) => /muted/.test(i.message))).toBe(true);
  });

  it("accent foreground on accent and accent on background", () => {
    const d = base();
    d.theme.light.accent = "#ffffff";
    d.theme.light.accentForeground = "#fefefe";
    const msgs = contrastIssues(d).map((i) => i.message);
    expect(msgs.some((m) => m.includes("accent foreground on accent"))).toBe(true);
    expect(msgs.some((m) => m.includes("accent on background"))).toBe(true);
  });

  it("checks dark tokens when the layout can show dark", () => {
    const d = base();
    d.theme.colorScheme = "system";
    d.theme.dark = {
      accent: "#222222",
      accentForeground: "#2a2a2a",
      background: "#111111",
      surface: "#161616",
      foreground: "#1a1a1a",
    };
    const issues = contrastIssues(d);
    expect(issues.some((i) => i.message.startsWith("dark:"))).toBe(true);
    d.theme.colorScheme = "light";
    expect(contrastIssues(d).some((i) => i.message.startsWith("dark:"))).toBe(false);
  });

  it("tolerates invalid colours (reported elsewhere)", () => {
    const d = base();
    d.theme.light.foreground = "nope";
    expect(() => contrastIssues(d)).not.toThrow();
  });

  it("oklch colours are supported", () => {
    const d = base();
    d.theme.light.foreground = "oklch(0.9 0 0)";
    expect(contrastIssues(d).some((i) => i.severity === "error")).toBe(true);
  });
});
