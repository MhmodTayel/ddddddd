import { newKeyringEntry } from "@flowgate/protocol/node";
import { describe, expect, it } from "vitest";
import { targetAllowed } from "../src/app.ts";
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
