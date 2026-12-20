import { describe, expect, it } from "vitest";
import { sanitizeTemplateHtml } from "../src/index.ts";
import { policy } from "./helpers.ts";

const clean = (html: string) => sanitizeTemplateHtml(html, policy);

/** Nothing executable may survive in any output. */
function assertInert(html: string) {
  expect(html).not.toMatch(/<script|<iframe|<object|<embed|<form|<svg|<math|<base|<meta|<style/i);
  expect(html).not.toMatch(/\son\w+\s*=/i);
  expect(html).not.toMatch(/javascript:|vbscript:|data:text|style\s*=/i);
}

describe("sanitizeTemplateHtml", () => {
  it("keeps structural and text markup", () => {
    const r = clean(
      '<section class="a b" id="intro" lang="ar" dir="rtl"><h1>Hi</h1><p>x <strong>y</strong></p><ul><li>1</li></ul></section>',
    );
    expect(r.html).toBe(
      '<section class="a b" id="intro" lang="ar" dir="rtl"><h1>Hi</h1><p>x <strong>y</strong></p><ul><li>1</li></ul></section>',
    );
    expect(r.removed).toEqual([]);
  });

  const corpus: Record<string, string> = {
    script: "<p>a</p><script>alert(1)</script>",
    "script in svg": "<svg><script>alert(1)</script></svg>",
    "svg onload": "<svg onload=alert(1)><circle/></svg>",
    "img onerror": "<img src=x onerror=alert(1)>",
    "img onerror on-origin": '<img src="https://assets.test.example/a.webp" onerror="alert(1)">',
    "js href": '<a href="javascript:alert(1)">x</a>',
    "js href entity": '<a href="jav&#x61;script:alert(1)">x</a>',
    "js href entity2":
      '<a href="&#106;&#97;&#118;&#97;&#115;&#99;&#114;&#105;&#112;&#116;&#58;alert(1)">x</a>',
    "js href tab": '<a href="java\tscript:alert(1)">x</a>',
    "js href colon entity": '<a href="javascript&colon;alert(1)">x</a>',
    "js href case": '<a href="JaVaScRiPt:alert(1)">x</a>',
    "js href leading ctrl": '<a href="\u0001javascript:alert(1)">x</a>',
    "data href": '<a href="data:text/html,<script>alert(1)</script>">x</a>',
    "vbscript href": '<a href="vbscript:msgbox(1)">x</a>',
    "nested broken":
      "<div><<script>alert(1)//<</script>/script><b onmouseover=alert(1)>x</b></div>",
    "unclosed tags": '<div><p><a href="javascript:x"><b>x',
    "bad slot": '<flowgate-slot name="evil" onclick="x"></flowgate-slot>',
    "style attr": '<p style="background:url(javascript:alert(1))">x</p>',
    "style tag": "<style>*{x:y}</style>",
    base: '<base href="https://evil.example/">',
    "meta refresh": '<meta http-equiv="refresh" content="0;url=https://evil.example">',
    iframe: '<iframe src="https://evil.example"></iframe>',
    object: '<object data="x"></object><embed src="x">',
    form: '<form action="https://evil.example"><input name=a><button>go</button></form>',
    math: '<math><mi xlink:href="javascript:alert(1)">x</mi></math>',
    "comment trick": "<!--><script>alert(1)</script>-->",
    srcset: '<img srcset="https://evil.example/a.png 1x" src="https://assets.test.example/a.webp">',
    "link tag": '<link rel="stylesheet" href="https://evil.example/x.css">',
    template: "<template><script>alert(1)</script></template>",
    "noscript trick": '<noscript><p title="</noscript><img src=x onerror=alert(1)>"></noscript>',
  };
  for (const [name, html] of Object.entries(corpus)) {
    it(`neutralises: ${name}`, () => {
      const r = clean(html);
      assertInert(r.html);
      expect(r.html).not.toContain("alert(1)");
      expect(r.html).not.toContain("evil.example");
    });
  }

  it("records what it removed", () => {
    const r = clean('<script>x</script><p onclick="y" style="z">t</p>');
    expect(r.removed).toContain("<script>");
    expect(r.removed.some((x) => x.startsWith("onclick"))).toBe(true);
    expect(r.removed.some((x) => x.startsWith("style"))).toBe(true);
  });

  it("images: only from the asset origin", () => {
    expect(clean('<img src="https://assets.test.example/p/a.webp" alt="x">').html).toContain(
      "<img",
    );
    for (const bad of [
      "https://evil.example/a.png",
      "https://assets.test.example.evil.example/a.png",
      "https://assets.test.example@evil.example/a.png",
      "http://assets.test.example/a.png",
      "//assets.test.example/a.png",
      "data:image/png;base64,AAAA",
      "/relative.png",
    ]) {
      expect(clean(`<p>a</p><img src="${bad}">`).html).toBe("<p>a</p>");
    }
  });

  it("links: https + allowed host, rel added", () => {
    const ok = clean('<a href="https://tazkarti.com/help" class="x">Help</a>').html;
    expect(ok).toBe(
      '<a href="https://tazkarti.com/help" class="x" rel="noopener noreferrer">Help</a>',
    );
    expect(clean('<a href="https://evil.example/">x</a>').html).toBe("<a>x</a>");
    expect(clean('<a href="http://tazkarti.com/">x</a>').html).toBe("<a>x</a>");
    expect(clean('<a href="https://tazkarti.com@evil.example/">x</a>').html).toBe("<a>x</a>");
    expect(clean('<a href="https://user:pw@tazkarti.com/">x</a>').html).toBe("<a>x</a>");
    expect(clean('<a href="#top">x</a>').html).toBe("<a>x</a>");
  });

  it("slots: valid names kept, invalid dropped, self-closing tolerated", () => {
    const r = clean(
      '<flowgate-slot name="queue-status"/><p>after</p><flowgate-slot name="countdown"></flowgate-slot><flowgate-slot name="bogus"></flowgate-slot><flowgate-slot></flowgate-slot>',
    );
    expect(r.slots.sort()).toEqual(["countdown", "queue-status"]);
    expect(r.html).toBe(
      '<flowgate-slot name="queue-status"></flowgate-slot><p>after</p><flowgate-slot name="countdown"></flowgate-slot>',
    );
  });

  it("drops DOM-clobbering ids and odd class names", () => {
    const r = clean('<p id="cookie" class="a;b">x</p><p id="ok-1" class="good">y</p>');
    expect(r.html).toBe('<p>x</p><p id="ok-1" class="good">y</p>');
  });

  it("drops data-* attributes and keeps aria-*", () => {
    const r = clean('<p data-x="1" aria-label="hello" role="button">x</p>');
    expect(r.html).toBe('<p aria-label="hello">x</p>');
  });

  it("never throws", () => {
    expect(() => clean("<<<>>>&&&\u0000")).not.toThrow();
    expect(() => clean(undefined as unknown as string)).not.toThrow();
    expect(clean("x".repeat(100_000)).html.length).toBeGreaterThan(0);
  });
});
