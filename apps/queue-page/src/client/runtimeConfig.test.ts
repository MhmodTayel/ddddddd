import { describe, expect, it } from "vitest";
import { envConfig, loadRuntimeConfig, parseRuntimeConfig } from "./runtimeConfig.ts";

const fb = { frontApiUrl: "https://dev.example", assetsBaseUrl: "https://dev-assets.example" };
const reply = (body: string, status = 200) =>
  (async () => new Response(body, { status })) as typeof fetch;

describe("envConfig", () => {
  it("reads the VITE_* values and defaults assets to the API", () => {
    expect(envConfig({ VITE_FRONT_API_URL: "https://a" })).toEqual({
      frontApiUrl: "https://a",
      assetsBaseUrl: "https://a",
    });
    expect(envConfig({})).toEqual({ frontApiUrl: "", assetsBaseUrl: "" });
  });
});

describe("parseRuntimeConfig", () => {
  it("overrides both fields and trims trailing slashes", () => {
    expect(
      parseRuntimeConfig(
        { frontApiUrl: "https://q.tazkarti.com/", assetsBaseUrl: "https://a.q/" },
        fb,
      ),
    ).toEqual({ frontApiUrl: "https://q.tazkarti.com", assetsBaseUrl: "https://a.q" });
  });
  it("assets follow an overridden API when not given", () => {
    expect(parseRuntimeConfig({ frontApiUrl: "https://q" }, fb)).toEqual({
      frontApiUrl: "https://q",
      assetsBaseUrl: "https://q",
    });
  });
  it("accepts empty (same origin) and absolute paths", () => {
    expect(parseRuntimeConfig({ frontApiUrl: "", assetsBaseUrl: "/assets-proxy" }, fb)).toEqual({
      frontApiUrl: "",
      assetsBaseUrl: "/assets-proxy",
    });
  });
  it("ignores invalid values and non-objects", () => {
    expect(
      parseRuntimeConfig({ frontApiUrl: "javascript:alert(1)", assetsBaseUrl: 5 }, fb),
    ).toEqual(fb);
    expect(parseRuntimeConfig("x", fb)).toBe(fb);
    expect(parseRuntimeConfig(null, fb)).toBe(fb);
  });
});

describe("loadRuntimeConfig", () => {
  it("uses config.json when served", async () => {
    const cfg = await loadRuntimeConfig(
      reply('{"frontApiUrl":"https://q","assetsBaseUrl":"https://a"}'),
      fb,
    );
    expect(cfg).toEqual({ frontApiUrl: "https://q", assetsBaseUrl: "https://a" });
  });
  it("falls back on 404, HTML (dev server SPA fallback) and network errors", async () => {
    expect(await loadRuntimeConfig(reply("nope", 404), fb)).toBe(fb);
    expect(await loadRuntimeConfig(reply("<!doctype html><html>"), fb)).toBe(fb);
    expect(
      await loadRuntimeConfig(
        (async () => {
          throw new TypeError("offline");
        }) as typeof fetch,
        fb,
      ),
    ).toBe(fb);
  });
  it("requests /config.json uncached", async () => {
    let seen: { url: string; cache?: RequestCache } | null = null;
    await loadRuntimeConfig(
      (async (u: string, init?: RequestInit) => {
        seen = { url: u, cache: init?.cache };
        return new Response("{}");
      }) as unknown as typeof fetch,
      fb,
    );
    expect(seen).toEqual({ url: "/config.json", cache: "no-store" });
  });
});
