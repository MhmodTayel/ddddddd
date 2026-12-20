import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { b64uEncode, b64uEncodeString } from "../src/base64url.ts";
import type { IdentityHandoffClaims } from "../src/contract.ts";
import { signIdentityHandoff, verifyIdentityHandoff } from "../src/node/index.ts";

const secret = b64uEncode(new Uint8Array(32).fill(9));
const other = b64uEncode(new Uint8Array(32).fill(10));
const keys = new Map([
  [
    "tz-web",
    [
      { kid: "ik-1", secret, status: "active" as const },
      { kid: "ik-0", secret: other, status: "retired" as const },
    ],
  ],
]);
const claims: IdentityHandoffClaims = { v: 1, rid: "r1", sub: "user-42", iat: 1000, exp: 1300 };
const sign = (c: IdentityHandoffClaims = claims, kid = "ik-1", s = secret) =>
  signIdentityHandoff({ iid: "tz-web", kid, secret: s, claims: c });
const verify = (t: string, nowSec = 1100, rid = "r1") =>
  verifyIdentityHandoff(t, { keys, rid, nowSec });

describe("identity hand-off", () => {
  it("matches the documented wire format (independent MAC)", () => {
    const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
    const mac = createHmac("sha256", Buffer.from(secret, "base64url"))
      .update(`flowgate-idt.v1.tz-web.ik-1.${payload}`)
      .digest("base64url");
    expect(sign()).toBe(`tz-web.ik-1.${payload}.${mac}`);
  });
  it("round-trips, including retired keys", () => {
    expect(verify(sign())).toEqual(claims);
    expect(verify(sign(claims, "ik-0", other))).toEqual(claims);
  });
  it("accepts up to exp, rejects after", () => {
    expect(verify(sign(), 1300)).toEqual(claims);
    expect(verify(sign(), 1301)).toBeNull();
  });
  it("rejects a different room, unknown iid/kid and a wrong secret", () => {
    expect(verify(sign(), 1100, "r2")).toBeNull();
    expect(verify(sign(claims, "ik-9"))).toBeNull();
    expect(verify(sign(claims, "ik-1", other))).toBeNull();
    expect(verify(sign().replace("tz-web", "other"))).toBeNull();
  });
  it("rejects tampered claims", () => {
    const [iid, kid, , mac] = sign().split(".");
    const forged = b64uEncodeString(JSON.stringify({ ...claims, sub: "admin" }));
    expect(verify(`${iid}.${kid}.${forged}.${mac}`)).toBeNull();
  });
  it("enforces the maximum lifetime", () => {
    expect(verify(sign({ ...claims, exp: 1600 }))).toEqual({ ...claims, exp: 1600 });
    expect(verify(sign({ ...claims, exp: 1601 }))).toBeNull();
    expect(verify(sign({ ...claims, exp: 1000 }))).toBeNull();
  });
  it("is strict about claim shapes", () => {
    const bad: unknown[] = [
      { ...claims, v: 2 },
      { ...claims, sub: "" },
      { ...claims, sub: 5 },
      { ...claims, iat: 1000.5 },
      { ...claims, exp: "1300" },
      { rid: "r1", sub: "u", iat: 1000 },
      [],
      null,
    ];
    for (const c of bad) expect(verify(sign(c as IdentityHandoffClaims))).toBeNull();
  });
  it("never throws on garbage", () => {
    const [iid, kid, payload, mac] = sign().split(".") as [string, string, string, string];
    const garbage = [
      "",
      "a.b.c",
      "a.b.c.d.e",
      `${iid}.${kid}.${payload}`,
      `${iid}.${kid}.${payload}.${mac}.`,
      `${iid}.${kid}.${payload}.!!!`,
      `${iid}.${kid}.${payload}.${mac.slice(0, -2)}`,
      `${iid}.${kid}.${payload}=.${mac}`,
      `${iid}.${kid}.${"A".repeat(5000)}.${mac}`,
      `${iid}.${kid}.bm90LWpzb24.${mac}`,
    ];
    for (const t of garbage) expect(verify(t)).toBeNull();
    expect(
      verifyIdentityHandoff(undefined as unknown as string, { keys, rid: "r1", nowSec: 1 }),
    ).toBeNull();
  });
  it("refuses to sign unsafe iid/kid", () => {
    expect(() => sign(claims, "a.b")).toThrow();
  });
});
