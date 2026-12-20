import { newKeyringEntry } from "@flowgate/protocol/node";
import { describe, expect, it } from "vitest";
import { targetAllowed } from "../src/app.ts";
import { TurnstileVerifier } from "../src/captcha.ts";
import { loadConfig } from "../src/config.ts";
import { JwksIdentityVerifier } from "../src/identity.ts";
import { Outbox } from "../src/outbox.ts";
import { KeyedRateLimiter } from "../src/rateLimit.ts";
import { makeConfig } from "./helpers.ts";
import { fakeJwks, generateKey, type JwtAlg, signJwtWith } from "./jwt.ts";

describe("JwksIdentityVerifier", () => {
  const exp = () => Math.floor(Date.now() / 1000) + 300;
  for (const alg of ["RS256", "ES256", "EdDSA"] as JwtAlg[]) {
    it(`verifies ${alg}, rejects expired / tampered / wrong-key tokens`, async () => {
      const k = fakeJwks(alg);
      const v = new JwksIdentityVerifier("http://jwks.test", Date.now, k.jwks);
      expect(await v.verify(k.sign({ sub: "u1", exp: exp() }))).toEqual({ userId: "u1" });
      expect(await v.verify(k.sign({ sub: "u1", exp: 1 }))).toBeNull();
      expect(await v.verify(k.sign({ exp: exp() }))).toBeNull(); // no sub
      const good = k.sign({ sub: "u1", exp: exp() });
      const [h, , s] = good.split(".") as [string, string, string];
      const forged = `${h}.${Buffer.from(JSON.stringify({ sub: "admin", exp: exp() })).toString("base64url")}.${s}`;
      expect(await v.verify(forged)).toBeNull();
      const other = generateKey(alg);
      expect(
        await v.verify(signJwtWith(alg, other.privateKey, "kid-1", { sub: "u", exp: exp() })),
      ).toBeNull();
      expect(await v.verify("garbage")).toBeNull();
    });
  }

  it("rejects alg=none / HS256 headers and caches the JWKS", async () => {
    const k = fakeJwks("ES256");
    const v = new JwksIdentityVerifier("http://jwks.test", Date.now, k.jwks);
    const none = `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from('{"sub":"x"}').toString("base64url")}.`;
    expect(await v.verify(none)).toBeNull();
    await v.verify(k.sign({ sub: "a", exp: exp() }));
    await v.verify(k.sign({ sub: "b", exp: exp() }));
    expect(k.fetches()).toBe(1);
  });

  it("refetches after 10 minutes", async () => {
    const k = fakeJwks("EdDSA");
    let now = Date.now();
    const v = new JwksIdentityVerifier("http://jwks.test", () => now, k.jwks);
    await v.verify(k.sign({ sub: "a", exp: exp() + 3600 }));
    now += 11 * 60_000;
    await v.verify(k.sign({ sub: "a", exp: exp() + 3600 }));
    expect(k.fetches()).toBe(2);
  });
});

describe("JwksIdentityVerifier iss/aud (H3)", () => {
  const exp = () => Math.floor(Date.now() / 1000) + 300;
  const policy = { issuer: "https://sso.tazkarti.example", audience: "flowgate" };
  const mk = () => {
    const k = fakeJwks("ES256");
    return { k, v: new JwksIdentityVerifier("http://jwks.test", Date.now, k.jwks, policy) };
  };
  it("accepts the exact issuer and an audience string or array member", async () => {
    const { k, v } = mk();
    const base = { sub: "u1", exp: exp(), iss: policy.issuer };
    expect(await v.verify(k.sign({ ...base, aud: "flowgate" }))).toEqual({ userId: "u1" });
    expect(await v.verify(k.sign({ ...base, aud: ["other", "flowgate"] }))).toEqual({
      userId: "u1",
    });
  });
  it("rejects wrong / missing issuer and audience", async () => {
    const { k, v } = mk();
    const ok = { sub: "u1", exp: exp(), iss: policy.issuer, aud: "flowgate" };
    expect(await v.verify(k.sign({ ...ok, iss: "https://evil.example" }))).toBeNull();
    expect(await v.verify(k.sign({ ...ok, iss: `${policy.issuer}/` }))).toBeNull();
    expect(await v.verify(k.sign({ ...ok, iss: undefined }))).toBeNull();
    expect(await v.verify(k.sign({ ...ok, aud: "other" }))).toBeNull();
    expect(await v.verify(k.sign({ ...ok, aud: ["a", "b"] }))).toBeNull();
    expect(await v.verify(k.sign({ ...ok, aud: undefined }))).toBeNull();
  });
  it("rejects HS256 signed with the public key bytes as the secret", async () => {
    const { k, v } = mk();
    const h = Buffer.from('{"alg":"HS256","kid":"kid-1"}').toString("base64url");
    const p = Buffer.from(
      JSON.stringify({ sub: "x", exp: exp(), iss: policy.issuer, aud: "flowgate" }),
    ).toString("base64url");
    expect(await v.verify(`${h}.${p}.AAAA`)).toBeNull();
    expect(k.fetches()).toBeLessThanOrEqual(1);
  });
  it("rejects an RS256 header on an EC key (algorithm pinned to key type)", async () => {
    const { v } = mk();
    const rsa = generateKey("RS256");
    expect(
      await v.verify(
        signJwtWith("RS256", rsa.privateKey, "kid-1", {
          sub: "u",
          exp: exp(),
          iss: policy.issuer,
          aud: "flowgate",
        }),
      ),
    ).toBeNull();
  });
});

describe("config H3 / H4", () => {
  const prod = { NODE_ENV: "production", TAZKARTI_JWKS_URL: "https://sso.example/jwks" };
  it("production with a JWKS URL requires issuer and audience", () => {
    expect(() => makeConfig(prod)).toThrow(/TAZKARTI_JWT_ISSUER[\s\S]*TAZKARTI_JWT_AUDIENCE/);
    expect(() => makeConfig({ ...prod, TAZKARTI_JWT_ISSUER: "i" })).toThrow(
      /TAZKARTI_JWT_AUDIENCE/,
    );
    const c = makeConfig({ ...prod, TAZKARTI_JWT_ISSUER: "i", TAZKARTI_JWT_AUDIENCE: "a" });
    expect(c.jwtIssuer).toBe("i");
    expect(c.jwtAudience).toBe("a");
  });
  it("dev leaves them optional; production without a JWKS URL does not need them", () => {
    expect(makeConfig({ TAZKARTI_JWKS_URL: "https://sso.example/jwks" }).jwtIssuer).toBeNull();
    expect(() => makeConfig({ NODE_ENV: "production" })).not.toThrow();
  });
  it("captcha fail policy defaults to closed and validates", () => {
    expect(makeConfig().captchaFailPolicy).toBe("closed");
    expect(makeConfig({ FRONT_CAPTCHA_FAIL_POLICY: "open" }).captchaFailPolicy).toBe("open");
    expect(() => makeConfig({ FRONT_CAPTCHA_FAIL_POLICY: "maybe" })).toThrow(
      /FRONT_CAPTCHA_FAIL_POLICY/,
    );
    expect(() => makeConfig({ FRONT_CAPTCHA_TIMEOUT_MS: "5" })).toThrow(/FRONT_CAPTCHA_TIMEOUT_MS/);
  });
});

describe("TurnstileVerifier fail policy (H4)", () => {
  const down = (async () => {
    throw new Error("timeout");
  }) as unknown as typeof fetch;
  const http500 = (async () => new Response("x", { status: 500 })) as unknown as typeof fetch;
  const verdict = (success: boolean) =>
    (async () => new Response(JSON.stringify({ success }))) as unknown as typeof fetch;

  it("closed (default) rejects on verifier error, timeout or HTTP 5xx", async () => {
    for (const f of [down, http500])
      expect(await new TurnstileVerifier("s", f).verify("t", "1.1.1.1")).toBe(false);
  });
  it("open lets the visitor through on verifier failure and counts it", async () => {
    let n = 0;
    for (const f of [down, http500]) {
      const v = new TurnstileVerifier("s", f, undefined, {
        failPolicy: "open",
        onFailOpen: () => n++,
      });
      expect(await v.verify("t", "1.1.1.1")).toBe(true);
    }
    expect(n).toBe(2);
  });
  it("a definite negative verdict is rejected under both policies (no fail-open)", async () => {
    let n = 0;
    const v = new TurnstileVerifier("s", verdict(false), undefined, {
      failPolicy: "open",
      onFailOpen: () => n++,
    });
    expect(await v.verify("t", "ip")).toBe(false);
    expect(await new TurnstileVerifier("s", verdict(true)).verify("t", "ip")).toBe(true);
    expect(n).toBe(0);
  });
});

describe("targetAllowed", () => {
  const al = ["https://tazkarti.example/book/"];
  it("enforces scheme, origin and path prefix", () => {
    expect(targetAllowed("https://tazkarti.example/book/e1?x=1", al, false)).toBe(true);
    expect(targetAllowed("https://tazkarti.example/other", al, false)).toBe(false);
    expect(targetAllowed("https://tazkarti.example.evil.com/book/", al, false)).toBe(false);
    expect(targetAllowed("http://tazkarti.example/book/", al, false)).toBe(false);
  });
  it("allows http only for localhost in dev", () => {
    const l = ["http://localhost:3000/"];
    expect(targetAllowed("http://localhost:3000/x", l, true)).toBe(true);
    expect(targetAllowed("http://localhost:3000/x", l, false)).toBe(false);
  });
});

describe("config", () => {
  it("fails fast listing every problem", () => {
    expect(() => loadConfig({})).toThrow(/FLOWGATE_KEYS_TICKET[\s\S]*DATABASE_URL/);
    expect(() => loadConfig({ FRONT_INTEGRATION_KEYS: "{" })).toThrow(/FRONT_INTEGRATION_KEYS/);
  });
  it("parses a valid environment", () => {
    const c = makeConfig();
    expect(c.trustProxy).toBe(true);
    expect(c.integrationKeys.size).toBe(1);
  });
});

describe("KeyedRateLimiter", () => {
  it("allows one hit per window and evicts the oldest key beyond the bound", () => {
    let now = 0;
    const l = new KeyedRateLimiter(30_000, 2, () => now);
    expect(l.hit("a")).toBe(0);
    expect(l.hit("a")).toBe(30_000);
    now = 10_000;
    expect(l.hit("a")).toBe(20_000);
    expect(l.hit("b")).toBe(0);
    expect(l.hit("c")).toBe(0); // evicts "a"
    expect(l.hit("a")).toBe(0);
    now = 31_000;
    expect(l.hit("b")).toBe(0);
  });
});

describe("Outbox", () => {
  const row = (qid: string) => ({
    rid: "r",
    qid,
    status: "redeemed" as const,
    redirects: 1,
    at: 1,
  });
  const log = { warn() {} };
  it("retries a failed batch and drops when the buffer is full", async () => {
    let fail = true;
    const calls: unknown[][] = [];
    const pool = {
      query: async (_sql: string, p: unknown[]) => {
        if (fail) throw new Error("down");
        calls.push(p);
        return { rows: [] };
      },
    };
    const ob = new Outbox(pool as never, log, { maxBuffer: 3 });
    for (const q of ["a", "b", "c", "d"]) ob.push(row(q));
    expect(ob.dropped).toBe(1);
    await ob.flush();
    expect(ob.pending).toBe(3);
    fail = false;
    await ob.flush();
    expect(ob.pending).toBe(0);
    expect(calls[0]?.[1]).toEqual(["a", "b", "c"]);
  });
});

describe("keyring kids (#36)", () => {
  it("rejects a kid that appears in two keyrings", () => {
    const entry = (kid: string) => JSON.stringify([newKeyringEntry(kid)]);
    const shared = entry("shared-1");
    expect(() =>
      makeConfig({ FLOWGATE_KEYS_TICKET: shared, FLOWGATE_KEYS_ADMISSION: shared }),
    ).toThrow(/kid "shared-1" appears in both ticket and admission keyrings/);
    expect(() => makeConfig()).not.toThrow();
  });
});
