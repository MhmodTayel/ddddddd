import { createSign, generateKeyPairSync, type KeyObject, randomBytes } from "node:crypto";
import { newKeyringEntry } from "@flowgate/protocol/node";
import { describe, expect, it } from "vitest";
import { OidcVerifier } from "../src/auth/oidc.ts";
import { loadConfig } from "../src/config.ts";

const ISS = "https://sso.example.com";
const AUD = "flowgate-admin";
const b64u = (v: string | Buffer) => Buffer.from(v).toString("base64url");

interface Signer {
  kid: string;
  alg: "RS256" | "ES256";
  priv: KeyObject;
  jwk: object;
}
function makeSigner(alg: "RS256" | "ES256", kid: string): Signer {
  const { privateKey, publicKey } =
    alg === "RS256"
      ? generateKeyPairSync("rsa", { modulusLength: 2048 })
      : generateKeyPairSync("ec", { namedCurve: "P-256" });
  return {
    kid,
    alg,
    priv: privateKey,
    jwk: { ...publicKey.export({ format: "jwk" }), kid, use: "sig", alg },
  };
}
function sign(s: Signer, claims: Record<string, unknown>): string {
  const h = b64u(JSON.stringify({ alg: s.alg, kid: s.kid, typ: "JWT" }));
  const p = b64u(JSON.stringify(claims));
  const signer = createSign("sha256");
  signer.update(`${h}.${p}`);
  const sig = signer.sign(s.alg === "RS256" ? s.priv : { key: s.priv, dsaEncoding: "ieee-p1363" });
  return `${h}.${p}.${b64u(sig)}`;
}

const claims = (over: Record<string, unknown> = {}) => ({
  iss: ISS,
  aud: AUD,
  sub: "u-1",
  name: "Dana",
  email: "d@example.com",
  exp: Math.floor(Date.now() / 1000) + 600,
  roles: ["operator", "not-a-role"],
  ...over,
});

function setup(keys: () => Signer[]) {
  const calls: string[] = [];
  const fetchFn = async (url: string) => {
    calls.push(url);
    const body =
      url === `${ISS}/.well-known/openid-configuration`
        ? { jwks_uri: `${ISS}/jwks` }
        : { keys: keys().map((k) => k.jwk) };
    return { ok: true, json: async () => body };
  };
  const v = new OidcVerifier({ issuer: ISS, audience: AUD, rolesClaim: "roles" }, fetchFn);
  return { v, calls };
}

describe("OidcVerifier", () => {
  const rs = makeSigner("RS256", "rs1");
  const ec = makeSigner("ES256", "ec1");

  it("accepts RS256 and ES256, filters roles to AdminRole, caches discovery + JWKS", async () => {
    const { v, calls } = setup(() => [rs, ec]);
    const u1 = await v.verifyToken(sign(rs, claims()));
    expect(u1).toEqual({ id: "u-1", name: "Dana", email: "d@example.com", roles: ["operator"] });
    expect(await v.verifyToken(sign(ec, claims({ aud: [AUD, "other"] })))).not.toBeNull();
    expect(calls).toHaveLength(2); // discovery + JWKS once
  });

  it("uses a custom roles claim", async () => {
    const v = new OidcVerifier(
      { issuer: ISS, audience: AUD, rolesClaim: "fg_roles" },
      async (u) => ({
        ok: true,
        json: async () =>
          u.endsWith("openid-configuration") ? { jwks_uri: "x" } : { keys: [rs.jwk] },
      }),
    );
    const u = await v.verifyToken(sign(rs, claims({ fg_roles: ["admin"] })));
    expect(u?.roles).toEqual(["admin"]);
  });

  it("rejects expired, wrong issuer, wrong audience, missing sub", async () => {
    const { v } = setup(() => [rs]);
    expect(
      await v.verifyToken(sign(rs, claims({ exp: Math.floor(Date.now() / 1000) - 5 }))),
    ).toBeNull();
    expect(await v.verifyToken(sign(rs, claims({ iss: "https://evil.example.com" })))).toBeNull();
    expect(await v.verifyToken(sign(rs, claims({ aud: "someone-else" })))).toBeNull();
    expect(await v.verifyToken(sign(rs, claims({ sub: undefined })))).toBeNull();
  });

  it("rejects a bad signature, unknown kid, alg none/HS256 and garbage", async () => {
    const { v } = setup(() => [rs]);
    const forged = makeSigner("RS256", "rs1"); // same kid, different key
    expect(await v.verifyToken(sign(forged, claims()))).toBeNull();
    expect(await v.verifyToken(sign(makeSigner("RS256", "other"), claims()))).toBeNull();
    const none = `${b64u(JSON.stringify({ alg: "none", kid: "rs1" }))}.${b64u(JSON.stringify(claims()))}.`;
    expect(await v.verifyToken(none)).toBeNull();
    const hs = `${b64u(JSON.stringify({ alg: "HS256", kid: "rs1" }))}.${b64u(JSON.stringify(claims()))}.AAAA`;
    expect(await v.verifyToken(hs)).toBeNull();
    expect(await v.verifyToken("not-a-jwt")).toBeNull();
  });

  it("refreshes the JWKS when the issuer rotates keys (unknown kid, after the throttle)", async () => {
    const keys = [rs];
    const calls: string[] = [];
    let now = Date.now();
    const v = new OidcVerifier(
      { issuer: ISS, audience: AUD, rolesClaim: "roles" },
      async (u) => {
        calls.push(u);
        return {
          ok: true,
          json: async () =>
            u.endsWith("openid-configuration")
              ? { jwks_uri: "j" }
              : { keys: keys.map((k) => k.jwk) },
        };
      },
      () => now,
    );
    expect(
      await v.verifyToken(sign(rs, claims({ exp: Math.floor(now / 1000) + 9999 }))),
    ).not.toBeNull();
    keys.push(ec);
    const t = sign(ec, claims({ exp: Math.floor(now / 1000) + 9999 }));
    expect(await v.verifyToken(t)).toBeNull(); // throttled: refreshed < 30 s ago
    now += 31_000;
    expect(await v.verifyToken(t)).not.toBeNull();
  });
});

describe("loadConfig", () => {
  it("refuses dev auth in production", () => {
    expect(() => loadConfig({ NODE_ENV: "production", ADMIN_AUTH_MODE: "dev" })).toThrow(
      /production/,
    );
    expect(() => loadConfig({ NODE_ENV: "production" })).toThrow(/production/);
  });
  it("oidc mode needs an issuer and ignores dev tokens", () => {
    expect(() => loadConfig({ ADMIN_AUTH_MODE: "oidc" })).toThrow(/ISSUER/);
    const prod = {
      NODE_ENV: "production",
      ADMIN_AUTH_MODE: "oidc",
      ADMIN_OIDC_ISSUER: `${ISS}/`,
    };
    expect(() => loadConfig(prod)).toThrow(/FLOWGATE_KEYS_SNAPSHOT/);
    const withSnap = {
      ...prod,
      FLOWGATE_KEYS_SNAPSHOT: JSON.stringify([newKeyringEntry("snap-1")]),
    };
    expect(() => loadConfig(withSnap)).toThrow(/FLOWGATE_HASH_PEPPER/);
    expect(() => loadConfig({ ...withSnap, FLOWGATE_HASH_PEPPER: "AAAA" })).toThrow(/32 bytes/);
    const c = loadConfig({
      ...withSnap,
      FLOWGATE_HASH_PEPPER: randomBytes(32).toString("base64url"),
      ADMIN_DEV_TOKENS: '{"t":{"id":"x","roles":["admin"]}}',
    });
    expect(c.devTokens).toEqual({});
    expect(c.oidc.issuer).toBe(ISS);
  });
  it("parses dev tokens (unknown roles dropped) and lists", () => {
    const c = loadConfig({
      ADMIN_DEV_TOKENS: '{"t":{"id":"x","roles":["admin","bogus"]}}',
      ADMIN_CORS_ORIGINS: "http://a, http://b",
    });
    expect(c.devTokens.t).toMatchObject({ id: "x", name: "x", roles: ["admin"] });
    expect(c.corsOrigins).toEqual(["http://a", "http://b"]);
  });
});
