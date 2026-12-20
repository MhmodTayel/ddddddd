import { describe, expect, it } from "vitest";
import { scopeTemplateCss } from "../src/index.ts";
import { policy } from "./helpers.ts";

const scope = (css: string) => scopeTemplateCss(css, policy);
const A = "https://assets.test.example";

describe("scopeTemplateCss", () => {
  it("prefixes every selector", () => {
    expect(scope(".a, .b > c { color: red }").css).toBe(
      ".fg-custom .a,.fg-custom .b > c{color:red}",
    );
  });

  it("maps :root, html and body to .fg-custom itself", () => {
    expect(scope(":root { --x: 1 }").css).toBe(".fg-custom{--x:1}");
    expect(scope("html { color: red }").css).toBe(".fg-custom{color:red}");
    expect(scope("body .card { color: red }").css).toBe(".fg-custom .card{color:red}");
    expect(scope("body, html, :root { margin: 0 }").css).toBe(
      ".fg-custom,.fg-custom,.fg-custom{margin:0}",
    );
  });

  it("never lets a selector escape the scope", () => {
    for (const sel of ["body + div", "html ~ x", ":root:not(.a)", "html, .x", "* ", "body > *"]) {
      const out = scope(`${sel} { color: red }`).css;
      if (out === "") continue; // dropped entirely is also safe
      for (const s of out.replace(/\{.*$/, "").split(",")) {
        expect(s.startsWith(".fg-custom") || s.startsWith(".dark .fg-custom")).toBe(true);
      }
    }
    expect(scope("body + div { color: red }").css).toBe("");
  });

  it("supports html.dark as an ancestor of the scope", () => {
    expect(scope("html.dark .x { color: red }").css).toBe(".dark .fg-custom .x{color:red}");
    expect(scope(":root.dark { color: red }").css).toBe(".dark .fg-custom{color:red}");
  });

  it("drops @import and other unsupported at-rules", () => {
    const r = scope(
      '@import url("https://evil.example/x.css"); @charset "x"; @namespace svg url(x); .a{color:red}',
    );
    expect(r.css).toBe(".fg-custom .a{color:red}");
    expect(r.removed).toEqual(expect.arrayContaining(["@import", "@charset"]));
  });

  it("drops url() outside the asset origin, keeps asset-origin urls (normalised)", () => {
    expect(scope(".a{background:url(https://evil.example/x.png)}").css).toBe("");
    expect(scope(".a{background:url('//evil.example/x.png')}").css).toBe("");
    expect(scope(".a{background:url(data:image/png;base64,AAAA)}").css).toBe("");
    expect(scope(`.a{background:url("${A}.evil.example/x.png")}`).css).toBe("");
    expect(scope(`.a{background:url(${A}/p/x.webp) no-repeat}`).css).toBe(
      `.fg-custom .a{background:url("${A}/p/x.webp") no-repeat}`,
    );
    expect(scope(`.a{background:url("${A}/x.png"), url(https://evil.example/y.png)}`).css).toBe("");
  });

  it("drops expression(), behavior and -moz-binding", () => {
    expect(scope(".a{width:expression(alert(1))}").css).toBe("");
    expect(scope(".a{behavior:url(x.htc)}").css).toBe("");
    expect(scope(".a{-moz-binding:url(x)}").css).toBe("");
    expect(scope(".a{color:red;width:EXPRESSION (1)}").css).toBe(".fg-custom .a{color:red}");
  });

  it("drops CSS escape tricks and external image functions", () => {
    expect(scope(".a{background:u\\72l(https://evil.example/x)}").css).toBe("");
    expect(scope(".a{background:image-set('https://evil.example/x.png' 1x)}").css).toBe("");
    expect(scope(".a{ba\\63kground:red}").css).toBe("");
    expect(scope('.a{content:"\\2014"}').css).toBe('.fg-custom .a{content:"\\2014"}');
  });

  it("drops position fixed/sticky, keeps others", () => {
    expect(scope(".a{position:fixed;top:0}").css).toBe(".fg-custom .a{top:0}");
    expect(scope(".a{position: STICKY !important}").css).toBe("");
    expect(scope(".a{position:-webkit-sticky}").css).toBe("");
    expect(scope(".a{position:absolute}").css).toBe(".fg-custom .a{position:absolute}");
    expect(scope("@media (min-width:600px){.a{position:fixed}.b{color:red}}").css).toBe(
      "@media (min-width:600px){.fg-custom .b{color:red}}",
    );
  });

  it("keeps @media and @supports, scoping inner rules", () => {
    expect(scope("@media (max-width: 600px) { .a { color: red } }").css).toBe(
      "@media (max-width: 600px){.fg-custom .a{color:red}}",
    );
    expect(
      scope("@media screen and (prefers-reduced-motion: reduce){html{animation:none}}").css,
    ).toContain(".fg-custom{animation:none}");
  });

  it("namespaces @keyframes and the animation references", () => {
    const out = scope(
      "@keyframes spin{from{opacity:0}to{opacity:1}} .a{animation:spin 1s infinite;animation-name:spin}",
    ).css;
    expect(out).toContain("@keyframes fg-custom-spin{from{opacity:0}to{opacity:1}}");
    expect(out).toContain("animation:fg-custom-spin 1s infinite");
    expect(out).toContain("animation-name:fg-custom-spin");
  });

  it("@font-face only with asset-origin sources", () => {
    expect(scope('@font-face{font-family:X;src:url("https://evil.example/f.woff2")}').css).toBe("");
    expect(scope("@font-face{font-family:X;src:local(Arial)}").css).toBe("");
    expect(scope(`@font-face{font-family:X;src:url(${A}/f.woff2) format("woff2")}`).css).toBe(
      `@font-face{font-family:X;src:url("${A}/f.woff2") format("woff2")}`,
    );
  });

  it("refuses to hide the status slot", () => {
    const r = scope("flowgate-slot[name=queue-status]{display:none;color:red}");
    expect(r.css).toBe(".fg-custom flowgate-slot[name=queue-status]{color:red}");
    expect(r.removed).toContain("rule hiding a <flowgate-slot>");
  });

  it("drops nested rules, comments and survives garbage", () => {
    expect(scope(".a{color:red; body{color:blue}} /* @import x */").css).toBe(
      ".fg-custom .a{color:red}",
    );
    expect(scope("}}} {{{ ;;").css).toBe("");
    expect(scope(".a{color:red")).toEqual({ css: "", removed: ["unparseable CSS"] });
    expect(() => scope(undefined as unknown as string)).not.toThrow();
  });

  it("output never contains tokens the page rejects", () => {
    const hostile = `.a{content:"@import"} .b{color:red} </style><script> .c{background:url(javascript:alert(1))}`;
    const out = scope(hostile).css;
    expect(out).not.toMatch(/@import|<\/?style|<script|javascript:/i);
  });
});
