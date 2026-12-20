import { describe, expect, it } from "vitest";
import { acceptableNonces, PlayIntegrityVerifier, parseServiceAccount } from "../src/index.ts";
import { fakeGoogle, fakeServiceAccount, integrityPayload } from "../src/testing.ts";

const PKG = "com.tazkarti.app";
const NOW = Date.now();
const [NONCE] = acceptableNonces("room-1", "ipp", NOW) as [string];

function make(payload: unknown, over: { timeoutMs?: number } = {}) {
  const google = fakeGoogle(payload);
  const { account } = fakeServiceAccount();
  const v = new PlayIntegrityVerifier({
    credentials: account,
    packageName: PKG,
    fetch: google.fetch,
    now: () => NOW,
    ...over,
  });
  return { google, v };
}
const good = (over: Partial<Parameters<typeof integrityPayload>[0]> = {}) =>
  integrityPayload({
    packageName: PKG,
    nonce: NOW ? NONCE : "",
    timestampMillis: NOW - 2000,
    ...over,
  });

describe("Play Integrity", () => {
  it("accepts a good verdict and caches the access token", async () => {
    const { v, google } = make(good());
    expect(await v.verify("tok", [NONCE])).toEqual({ ok: true });
    expect(await v.verify("tok", [NONCE])).toEqual({ ok: true });
    expect(google.calls.filter((c) => c.url.includes("oauth2")).length).toBe(1);
    expect(google.calls.filter((c) => c.url.includes("decodeIntegrityToken")).length).toBe(2);
    expect(google.calls.find((c) => c.url.includes("decode"))?.url).toContain(
      `/${PKG}:decodeIntegrityToken`,
    );
  });

  it("sends a signed RS256 JWT assertion to the token endpoint", async () => {
    const { v, google } = make(good());
    await v.verify("tok", [NONCE]);
    const body = new URLSearchParams(google.calls[0]?.body);
    expect(body.get("grant_type")).toContain("jwt-bearer");
    const [h, p] = (body.get("assertion") as string).split(".") as [string, string];
    expect(JSON.parse(Buffer.from(h, "base64url").toString()).alg).toBe("RS256");
    expect(JSON.parse(Buffer.from(p, "base64url").toString()).scope).toBe(
      "https://www.googleapis.com/auth/playintegrity",
    );
  });

  it.each([
    ["wrong package", good({ packageName: "evil.app" }), "bad_package"],
    ["wrong nonce", good({ nonce: "nope" }), "bad_nonce"],
    ["stale", good({ timestampMillis: NOW - 10 * 60_000 }), "stale"],
    ["future", good({ timestampMillis: NOW + 5 * 60_000 }), "stale"],
    ["unrecognized app", good({ app: "UNRECOGNIZED_VERSION" }), "app_not_recognized"],
    ["basic integrity only", good({ device: ["MEETS_BASIC_INTEGRITY"] }), "device_not_trusted"],
    ["no device verdict", good({ device: [] }), "device_not_trusted"],
  ])("rejects: %s", async (_n, payload, reason) => {
    const { v } = make(payload);
    expect(await v.verify("tok", [NONCE])).toEqual({ ok: false, reason });
  });

  it("treats Google errors as not attested, never throws", async () => {
    const { v } = make(null);
    expect(await v.verify("tok", [NONCE])).toEqual({ ok: false, reason: "api_error" });
  });

  it("times out quickly", async () => {
    const { v, google } = make(good(), { timeoutMs: 50 });
    google.hang = true;
    const t0 = Date.now();
    expect(await v.verify("tok", [NONCE])).toEqual({ ok: false, reason: "api_error" });
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it("rejects empty / oversized tokens without calling Google", async () => {
    const { v, google } = make(good());
    expect((await v.verify("", [NONCE])).ok).toBe(false);
    expect((await v.verify("x".repeat(40_000), [NONCE])).ok).toBe(false);
    expect(google.calls).toHaveLength(0);
  });

  it("parses service account JSON", () => {
    const { account } = fakeServiceAccount();
    expect(parseServiceAccount(JSON.stringify(account)).client_email).toBe(account.client_email);
    expect(() => parseServiceAccount("{}")).toThrow();
  });
});
