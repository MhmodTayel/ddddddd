import { describe, expect, it } from "vitest";
import { escapeHtml, markDynamicVars, substituteCopy } from "./template.ts";

describe("html template substitution", () => {
  it("escapes substituted copy (no markup injection)", () => {
    const out = substituteCopy(
      "<h1>{{copy.event.name}}</h1>",
      () => '<img src=x onerror=alert(1)>"',
    );
    expect(out).toBe("<h1>&lt;img src=x onerror=alert(1)&gt;&quot;</h1>");
    expect(escapeHtml("a&b")).toBe("a&amp;b");
  });
  it("unknown copy keys become empty", () => {
    expect(substituteCopy("[{{copy.nope}}]", () => null)).toBe("[]");
  });
  it("turns dynamic placeholders into live spans", () => {
    expect(markDynamicVars("Ahead: {usersAhead}, eta {eta}, {other}")).toBe(
      'Ahead: <span data-fg-var="usersAhead"></span>, eta <span data-fg-var="eta"></span>, {other}',
    );
  });
});
