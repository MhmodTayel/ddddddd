import { describe, expect, it } from "vitest";
import {
  clearCookie,
  isNavigationRequest,
  parseCookieHeader,
  serializeSetCookie,
  stripToken,
} from "../src/index.ts";

describe("cookie helpers", () => {
  it("serializes secure attributes", () => {
    expect(serializeSetCookie("a", "b", { domain: ".x.com", maxAgeSec: 60 })).toBe(
      "a=b; Path=/; Max-Age=60; Domain=.x.com; Secure; HttpOnly; SameSite=Lax",
    );
    expect(serializeSetCookie("a", "b", { maxAgeSec: 60 })).not.toContain("Domain");
    expect(clearCookie("a")).toContain("Max-Age=0");
  });
  it("parses Cookie headers", () => {
    expect(parseCookieHeader("a=1; b=2=3; ; c")).toEqual({ a: "1", b: "2=3" });
    expect(parseCookieHeader(undefined)).toEqual({});
  });
  it("detects navigations", () => {
    expect(isNavigationRequest("GET", { accept: "text/html,*/*" })).toBe(true);
    expect(isNavigationRequest("POST", { accept: "text/html" })).toBe(false);
    expect(isNavigationRequest("GET", { accept: "text/html", "x-flowgate-ajax": "u" })).toBe(false);
    expect(isNavigationRequest("GET", {})).toBe(false);
  });
  it("strips only the token", () => {
    expect(stripToken(new URL("https://a.com/p?flowgate_token=x"))).toBe("https://a.com/p");
    expect(stripToken(new URL("https://a.com/p?q=1&flowgate_token=x&r=2#h"))).toBe(
      "https://a.com/p?q=1&r=2#h",
    );
  });
});
