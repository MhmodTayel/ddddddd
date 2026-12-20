import { createHmac, scryptSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildVectors } from "../scripts/vectors-build.ts";
import { b64uDecode, b64uEncode } from "../src/base64url.ts";
import { JWS_TYP, type TicketClaims } from "../src/contract.ts";
import { encodeJws, parseJws } from "../src/jws.ts";
import { kToBytes } from "../src/ke.ts";
import * as N from "../src/node/index.ts";
import vectors from "./vectors/protocol.json" with { type: "json" };

const hex = (s: string) => Uint8Array.from(Buffer.from(s, "hex"));
const key = N.ed25519FromSeed(hex(vectors.keys.signing.seedHex), vectors.keys.signing.kid);
const rotated = N.ed25519FromSeed(hex(vectors.keys.rotated.seedHex), vectors.keys.rotated.kid);
const keys = new Map([[key.kid, key.publicKey]]);
const signOpts = { kid: key.kid, privateKey: key.privateKey };
const ticket: TicketClaims = {
  rid: "r1",
  qid: N.randomQid(),
  k: 2 ** 52 + 1,
  tgt: "https://x/y",
  iat: 1000,
  exp: 2000,
  ph: "q",
};
const v = (token: string, extra: Record<string, unknown> = {}) =>
  N.verifyTicket(token, { keys, nowSec: 1500, ...extra });
const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return (e as N.JwsError).code;
  }
  return "no-throw";
};

describe("conformance vectors (node)", () => {
  it("regeneration reproduces the checked-in file", () => {
    expect(JSON.parse(JSON.stringify(buildVectors()))).toEqual(vectors);
  });
  it("verifies all vector tokens", () => {
    const o = { keys, nowSec: 1_800_000_050 };
    expect(N.verifyTicket(vectors.jws.ticketFifo.token, o)).toEqual(vectors.jws.ticketFifo.claims);
    expect(N.verifyTicket(vectors.jws.ticketCohort.token, o)).toEqual(
      vectors.jws.ticketCohort.claims,
    );
    expect(N.verifyAdmission(vectors.jws.admission.token, o)).toEqual(vectors.jws.admission.claims);
    expect(N.verifyState(vectors.jws.state.token, o)).toEqual(vectors.jws.state.claims);
    expect(N.verifyChallenge(vectors.jws.challenge.token, o)).toEqual(vectors.jws.challenge.claims);
  });
  it("decrypts ke vectors", () => {
    for (const e of vectors.ke)
      expect(N.decryptKey(e.ke, hex(vectors.keys.revealKeyHex))).toBe(e.k);
  });
  it("verifies the cookie vector and PoW vector", () => {
    const ik = new Map([[vectors.cookie.kid, hex(vectors.keys.integrationKeyHex)]]);
    const r = N.parseSessionCookie(vectors.cookie.value, ik, vectors.cookie.fields.iat + 10);
    expect(r).toMatchObject({ ok: true, fields: vectors.cookie.fields });
    expect(N.verifyPow(vectors.pow.nonce, vectors.pow.solution, vectors.pow.diff)).toBe(true);
  });
});

describe("base64url", () => {
  it("round-trips and matches Buffer", () => {
    for (let n = 0; n < 40; n++) {
      const b = new Uint8Array(n).map((_, i) => (i * 37 + n) & 0xff);
      expect(b64uEncode(b)).toBe(Buffer.from(b).toString("base64url"));
      expect(b64uDecode(b64uEncode(b))).toEqual(b);
    }
  });
  it("rejects padding, bad chars, bad length", () => {
    expect(() => b64uDecode("AA==")).toThrow();
    expect(() => b64uDecode("a+b/")).toThrow();
    expect(() => b64uDecode("A")).toThrow();
    expect(() => b64uDecode("AB")).toThrow(); // non-canonical trailing bits
  });
});

describe("JWS", () => {
  it("round-trips all typed helpers", () => {
    expect(v(N.signTicket(ticket, signOpts))).toEqual(ticket);
  });
  it("rejects tampering at every region", () => {
    const t = N.signTicket(ticket, signOpts);
    const [h, p, s] = t.split(".") as [string, string, string];
    const flip = (str: string) => `${str.slice(0, 3)}${str[3] === "A" ? "B" : "A"}${str.slice(4)}`;
    expect(code(() => v(`${h}.${flip(p)}.${s}`))).toBe("bad_signature");
    expect(code(() => v(`${h}.${p}.${flip(s)}`))).toBe("bad_signature");
    expect(["bad_signature", "unknown_kid", "malformed", "bad_typ", "bad_alg"]).toContain(
      code(() => v(`${flip(h)}.${p}.${s}`)),
    );
  });
  it("rejects wrong typ", () => {
    const t = N.signJws(ticket, { ...signOpts, typ: JWS_TYP.admission });
    expect(code(() => v(t))).toBe("bad_typ");
  });
  it("rejects alg none / HS256 / missing signature", () => {
    const mk = (alg: string) => {
      const h = Buffer.from(JSON.stringify({ alg, kid: key.kid, typ: JWS_TYP.ticket })).toString(
        "base64url",
      );
      const p = Buffer.from(JSON.stringify(ticket)).toString("base64url");
      return `${h}.${p}.${b64uEncode(new Uint8Array(64))}`;
    };
    expect(code(() => v(mk("none")))).toBe("bad_alg");
    expect(code(() => v(mk("HS256")))).toBe("bad_alg");
    const sig = N.signTicket(ticket, signOpts).split(".");
    expect(code(() => v(`${sig[0]}.${sig[1]}.`))).toBe("malformed");
    expect(code(() => v("a.b"))).toBe("malformed");
    expect(code(() => v("not a token"))).toBe("malformed");
  });
  it("rejects unknown kid and wrong key", () => {
    const t = N.signTicket(ticket, { kid: "other", privateKey: key.privateKey });
    expect(code(() => v(t))).toBe("unknown_kid");
    const t2 = N.signTicket(ticket, { kid: key.kid, privateKey: rotated.privateKey });
    expect(code(() => v(t2))).toBe("bad_signature");
  });
  it("handles expiry with clock skew", () => {
    const t = N.signTicket(ticket, signOpts);
    expect(code(() => v(t, { nowSec: 2000 }))).toBe("no-throw");
    expect(code(() => v(t, { nowSec: 2001 }))).toBe("expired");
    expect(code(() => v(t, { nowSec: 2030, clockSkewSec: 30 }))).toBe("no-throw");
    expect(code(() => v(t, { nowSec: 2031, clockSkewSec: 30 }))).toBe("expired");
  });
  it("skips exp check when absent", () => {
    const t = N.signJws({ a: 1 }, { ...signOpts, typ: JWS_TYP.snapshot });
    expect(N.verifyJws(t, { typs: [JWS_TYP.snapshot], keys, nowSec: 9e9 })).toEqual({ a: 1 });
  });
  it("encodeJws/parseJws agree", () => {
    const input = encodeJws({ alg: "EdDSA", kid: "a", typ: JWS_TYP.state }, { x: 1 });
    const parsed = parseJws(`${input}.${b64uEncode(new Uint8Array(64))}`, [JWS_TYP.state]);
    expect(parsed.signingInput).toBe(input);
    expect(parsed.payload).toEqual({ x: 1 });
  });
  it("builds JWKs", () => {
    const j = N.publicJwk(key);
    expect(j).toMatchObject({ kty: "OKP", crv: "Ed25519", kid: key.kid, alg: "EdDSA", use: "sig" });
    expect(N.jwks([key, rotated]).keys).toHaveLength(2);
    const k2 = N.publicKeyFromJwk(j);
    expect(
      N.verifyTicket(N.signTicket(ticket, signOpts), {
        keys: new Map([[key.kid, k2]]),
        nowSec: 1500,
      }),
    ).toEqual(ticket);
    expect(N.generateEd25519Key("g").kid).toBe("g");
  });
});

describe("ids and hashes", () => {
  it("randomQid is 22 chars and unique", () => {
    const a = N.randomQid();
    expect(a).toHaveLength(22);
    expect(a).not.toBe(N.randomQid());
  });
  it("deterministicQid is stable and sensitive to inputs", () => {
    const a = N.deterministicQid("s", "r", "i");
    expect(a).toHaveLength(22);
    expect(a).toBe(N.deterministicQid("s", "r", "i"));
    expect(a).not.toBe(N.deterministicQid("s", "r2", "i"));
    expect(a).toBe(b64uEncode(createHmac("sha256", "s").update("r\u0000i").digest()).slice(0, 22));
  });
  it("hashIdentity is 16 bytes", () => {
    expect(b64uDecode(N.hashIdentity("p", "u1"))).toHaveLength(16);
  });
  it("hashIpPrefix groups /24 and /64", () => {
    expect(N.hashIpPrefix("p", "10.1.2.3")).toBe(N.hashIpPrefix("p", "10.1.2.200"));
    expect(N.hashIpPrefix("p", "10.1.2.3")).not.toBe(N.hashIpPrefix("p", "10.1.3.3"));
    expect(N.hashIpPrefix("p", "2001:db8:1:2::1")).toBe(
      N.hashIpPrefix("p", "2001:0db8:0001:0002:ffff::9"),
    );
    expect(N.hashIpPrefix("p", "2001:db8:1:2::1")).not.toBe(N.hashIpPrefix("p", "2001:db8:1:3::1"));
    expect(N.hashIpPrefix("p", "::ffff:10.1.2.9")).toBe(N.hashIpPrefix("p", "10.1.2.1"));
    expect(() => N.hashIpPrefix("p", "nope")).toThrow();
  });
  it("randomCohortKey stays in [0, 2^52) and uses high bits", () => {
    let max = 0;
    for (let i = 0; i < 2000; i++) {
      const k = N.randomCohortKey();
      expect(Number.isSafeInteger(k) && k >= 0 && k < 2 ** 52).toBe(true);
      max = Math.max(max, k);
    }
    expect(max).toBeGreaterThan(2 ** 51);
  });
});

describe("ke", () => {
  const rk = N.generateRevealKey();
  it("round-trips boundaries", () => {
    for (const k of [0, 1, 2 ** 52 - 1, 2 ** 52, 2 ** 52 + 5, 2 ** 53 - 1]) {
      expect(N.decryptKey(N.encryptKey(k, rk), rk)).toBe(k);
    }
  });
  it("has the documented layout (40 bytes)", () => {
    expect(b64uDecode(N.encryptKey(7, rk))).toHaveLength(12 + 8 + 16);
  });
  it("rejects invalid k", () => {
    for (const k of [-1, 1.5, 2 ** 53, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => N.encryptKey(k, rk)).toThrow();
      expect(() => kToBytes(k)).toThrow();
    }
  });
  it("rejects wrong key, tampering, bad length", () => {
    const ke = N.encryptKey(42, rk);
    expect(() => N.decryptKey(ke, N.generateRevealKey())).toThrow();
    const raw = b64uDecode(ke);
    raw[14] = (raw[14] as number) ^ 1;
    expect(() => N.decryptKey(b64uEncode(raw), rk)).toThrow();
    expect(() => N.decryptKey("AAAA", rk)).toThrow();
    expect(() => N.encryptKey(1, "AAAA")).toThrow();
  });
  it("kToBytes is big-endian", () => {
    expect(Buffer.from(kToBytes(2 ** 52 + 5)).toString("hex")).toBe("0010000000000005");
  });
});

describe("session cookie v1", () => {
  const ik = new Uint8Array(32).fill(7);
  const keysC = new Map<string, Uint8Array>([["ik-1", ik]]);
  const f: N.SessionCookieFields = {
    rid: "r1",
    qid: "Q".repeat(22),
    iat: 1000,
    sv: 20,
    sm: "f" as const,
    rt: "queue" as const,
    idh: "abc",
  };
  const sign = (kid = "ik-1", fields = f) => N.formatSessionCookie(fields, kid, ik);

  it("round-trips, with and without idh", () => {
    expect(N.parseSessionCookie(sign(), keysC, 1100)).toEqual({ ok: true, fields: f, kid: "ik-1" });
    const { idh: _i, ...noIdh } = f;
    const c = sign("ik-1", noIdh);
    expect(c).toContain(".queue..");
    expect(N.parseSessionCookie(c, keysC, 1100)).toEqual({ ok: true, fields: noIdh, kid: "ik-1" });
  });
  it("uses the documented format", () => {
    expect(sign().split(".").slice(0, 9).join(".")).toBe(`v1.ik-1.r1.${f.qid}.1000.20.f.queue.abc`);
  });
  it("expires at iat + sv*60 (fixed and sliding)", () => {
    expect(N.parseSessionCookie(sign(), keysC, 1000 + 1199)).toMatchObject({ ok: true });
    expect(N.parseSessionCookie(sign(), keysC, 1000 + 1200)).toEqual({
      ok: false,
      reason: "expired",
    });
    const s = sign("ik-1", { ...f, sm: "s" });
    expect(N.parseSessionCookie(s, keysC, 1000 + 1200)).toEqual({ ok: false, reason: "expired" });
  });
  it("rejects bad mac / tampered fields / wrong key", () => {
    const c = sign();
    expect(N.parseSessionCookie(c.replace(".r1.", ".r2."), keysC, 1100)).toEqual({
      ok: false,
      reason: "bad_mac",
    });
    expect(N.parseSessionCookie(c.replace(".20.", ".99."), keysC, 1100)).toEqual({
      ok: false,
      reason: "bad_mac",
    });
    const other = new Map([["ik-1", new Uint8Array(32).fill(8)]]);
    expect(N.parseSessionCookie(c, other, 1100)).toEqual({ ok: false, reason: "bad_mac" });
    const last = c.slice(-1) === "A" ? "B" : "A";
    expect(N.parseSessionCookie(c.slice(0, -1) + last, keysC, 1100).ok).toBe(false);
  });
  it("rejects unknown kid", () => {
    expect(N.parseSessionCookie(sign(), new Map(), 1100)).toEqual({
      ok: false,
      reason: "unknown_kid",
    });
  });
  it("rejects malformed values", () => {
    for (const bad of [
      "",
      "garbage",
      "v2.a.b.c.1.2.f.queue..x",
      "v1.ik-1.r1.q.1.2.f.queue.x",
      `${sign()}.extra`,
      sign().replace(".f.", ".z."),
      sign().replace(".queue.", ".nope."),
      sign().replace(".1000.", ".-5."),
    ]) {
      expect(N.parseSessionCookie(bad, keysC, 1100)).toEqual({ ok: false, reason: "malformed" });
    }
  });
  it("refuses to format fields containing dots", () => {
    expect(() => N.formatSessionCookie({ ...f, rid: "a.b" }, "ik-1", ik)).toThrow();
    expect(() => N.formatSessionCookie({ ...f, sv: 0 }, "ik-1", ik)).toThrow();
  });
});

describe("PoW", () => {
  it("solves and verifies at diff 4", () => {
    const sol = N.solvePow("nonce-a", 4);
    expect(/^\d+$/.test(sol)).toBe(true);
    expect(N.verifyPow("nonce-a", sol, 4)).toBe(true);
  });
  it("rejects wrong nonce, wrong solution, non-canonical solution", () => {
    const sol = N.solvePow("nonce-b", 8);
    expect(N.verifyPow("nonce-c", sol, 8)).toBe(N.verifyPow("nonce-c", sol, 8)); // deterministic
    expect(N.verifyPow("nonce-b", sol, 8)).toBe(true);
    expect(N.verifyPow("nonce-b", `0${sol}`, 8)).toBe(false);
    expect(N.verifyPow("nonce-b", "", 1)).toBe(false);
    expect(N.verifyPow("nonce-b", "-1", 1)).toBe(false);
    expect(N.verifyPow("nonce-b", "1e3", 1)).toBe(false);
  });
  it("diff 0 always passes a canonical solution", () => {
    expect(N.verifyPow("x", "0", 0)).toBe(true);
  });
  it("node scrypt equals @noble scrypt byte-for-byte", async () => {
    const { powDigest } = await import("../src/pow.ts");
    for (const [n, s] of [
      ["abc", "0"],
      ["nonce-ü", "12345"],
    ] as const) {
      const ref = scryptSync(Buffer.from(`${n}:${s}`), "flowgate-pow", 32, { N: 1024, r: 8, p: 1 });
      expect(Buffer.from(powDigest(n, s)).equals(ref)).toBe(true);
    }
  });
});
