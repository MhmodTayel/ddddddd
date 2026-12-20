import { randomBytes } from "node:crypto";
import { b64uEncode, JWS_TYP } from "@flowgate/protocol";
import {
  CONNECTOR_AUTH_HEADERS,
  ed25519FromSeed,
  ipPrefix as nodeIpPrefix,
  publicJwk,
  type SessionCookieFields,
  signAdmission,
  signJws,
} from "@flowgate/protocol/node";
import { describe, expect, it } from "vitest";
import { nodeCrypto } from "../src/crypto-node.ts";
import { ipPrefix, webCrypto } from "../src/index.ts";

const key = ed25519FromSeed(new Uint8Array(32).fill(9), "k1");
const pepper = randomBytes(32);
const ik = randomBytes(32);

const fields: SessionCookieFields = {
  rid: "match-1",
  qid: "q_abc-1",
  iat: 1_800_000_000,
  sv: 20,
  sm: "s",
  rt: "queue",
  idh: "abcDEF_-123",
};

describe("webCrypto parity with nodeCrypto", () => {
  it("session cookies are byte-identical and cross-verify", async () => {
    for (const f of [fields, { ...fields, idh: undefined }]) {
      const a = await nodeCrypto.formatSessionCookie(f, "ik-1", ik);
      const b = await webCrypto.formatSessionCookie(f, "ik-1", ik);
      expect(b).toBe(a);
      const keys = new Map([["ik-1", ik as Uint8Array | string]]);
      const now = f.iat + 5;
      expect(await webCrypto.parseSessionCookie(a, keys, now)).toEqual(
        await nodeCrypto.parseSessionCookie(a, keys, now),
      );
    }
  });

  it("rejects the same bad cookies with the same reason", async () => {
    const good = await nodeCrypto.formatSessionCookie(fields, "ik-1", ik);
    const keys = new Map([["ik-1", ik as Uint8Array | string]]);
    const now = fields.iat + 5;
    const cases = [
      `${good.slice(0, -2)}AA`, // bad mac
      good.replace("v1.", "v2."), // malformed
      good.replace(".ik-1.", ".other."), // unknown kid
      good.replace(".s.queue.", ".x.queue."), // malformed mode
      good.replace(".queue.", ".nope."), // malformed reason
      good.replace(".20.", ".020."), // malformed sv
      `${good}.extra`,
      "",
      "garbage",
    ];
    for (const c of cases) {
      expect(await webCrypto.parseSessionCookie(c, keys, now)).toEqual(
        await nodeCrypto.parseSessionCookie(c, keys, now),
      );
    }
    for (const t of [fields.iat + 20 * 60, fields.iat + 20 * 60 - 1]) {
      expect(await webCrypto.parseSessionCookie(good, keys, t)).toEqual(
        await nodeCrypto.parseSessionCookie(good, keys, t),
      );
    }
  });

  it("format validation matches", async () => {
    const bad: SessionCookieFields[] = [
      { ...fields, rid: "a.b" },
      { ...fields, idh: "a b" },
      { ...fields, iat: -1 },
      { ...fields, sv: 0 },
    ];
    for (const f of bad) {
      const a = await Promise.resolve()
        .then(() => nodeCrypto.formatSessionCookie(f, "ik-1", ik))
        .catch((e: Error) => e.message);
      const b = await Promise.resolve()
        .then(() => webCrypto.formatSessionCookie(f, "ik-1", ik))
        .catch((e: Error) => e.message);
      expect(b).toBe(a);
    }
  });

  it("hashIdentity / hashIpPrefix match (string and byte peppers)", async () => {
    for (const p of [pepper, "text-pepper"]) {
      expect(await webCrypto.hashIdentity(p, "user-42")).toBe(
        await nodeCrypto.hashIdentity(p, "user-42"),
      );
      for (const ip of ["203.0.113.77", "2001:db8:1:2:3:4:5:6", "::ffff:198.51.100.9"]) {
        expect(await webCrypto.hashIpPrefix(p, ip)).toBe(await nodeCrypto.hashIpPrefix(p, ip));
      }
    }
    await expect(webCrypto.hashIpPrefix(pepper, "not-an-ip")).rejects.toThrow();
  });

  it("ipPrefix agrees with node:net-based ipPrefix on valid and invalid input", () => {
    const corpus = [
      "1.2.3.4",
      "255.255.255.255",
      "0.0.0.0",
      "01.2.3.4",
      "1.2.3",
      "1.2.3.4.5",
      "256.1.1.1",
      "::",
      "::1",
      "1::",
      "2001:db8::1",
      "2001:db8:0:0:0:0:0:1",
      "2001:DB8:A:B:C:D:E:F",
      "fe80::1%eth0",
      "fe80::1%",
      "::ffff:1.2.3.4",
      "::FFFF:1.2.3.4",
      "64:ff9b::1.2.3.4",
      "1:2:3:4:5:6:7:8",
      "1:2:3:4:5:6:7::",
      "1:2:3:4:5:6:7:8::",
      "1::2::3",
      ":::",
      "12345::1",
      "g::1",
      "",
      " ",
      "1.2.3.4 ",
      "1:2:3:4:5:6:1.2.3.4",
      "1:2:3:4:5:6:7:1.2.3.4",
      "::1.2.3.4",
      "1.2.3.4::",
      "2001:db8::1.2.3",
      "abc",
    ];
    for (const ip of corpus) {
      const a = (() => {
        try {
          return nodeIpPrefix(ip);
        } catch {
          return "invalid";
        }
      })();
      const b = (() => {
        try {
          return ipPrefix(ip);
        } catch {
          return "invalid";
        }
      })();
      expect({ ip, r: b }).toEqual({ ip, r: a });
    }
  });

  it("Front API request signing headers are identical", async () => {
    const auth = { iid: "tz-web", kid: "ik-1", secret: b64uEncode(ik) };
    const req = { method: "post", pathWithQuery: "/v1/rooms/a%2Fb/try-pass?x=1", body: '{"é":1}' };
    const a = await nodeCrypto.signConnectorRequest(req, auth, 1_800_000_000);
    const b = await webCrypto.signConnectorRequest(req, auth, 1_800_000_000);
    expect(b).toEqual(a);
    expect(Object.keys(b).sort()).toEqual(Object.values(CONNECTOR_AUTH_HEADERS).sort());
  });

  it("signIdentityHandoff: node and web produce the same token", async () => {
    const opts = {
      iid: "tazkarti",
      kid: "k1",
      secret: b64uEncode(new TextEncoder().encode("handoff-secret-0123456789abcdef!")),
      claims: {
        v: 1 as const,
        rid: "room-a",
        sub: "user-7",
        iat: 1_800_000_000,
        exp: 1_800_000_300,
      },
    };
    const a = await nodeCrypto.signIdentityHandoff(opts);
    expect(await webCrypto.signIdentityHandoff(opts)).toBe(a);
    expect(a.split(".")).toHaveLength(4);
  });

  it("verifyJws: accepts valid, rejects bad signature / kid / typ / alg / exp with the same codes", async () => {
    const jwk = publicJwk(key);
    const nodeKeys = new Map([[key.kid, await nodeCrypto.importPublicKey(jwk)]]);
    const webKeys = new Map([[key.kid, await webCrypto.importPublicKey(jwk)]]);
    const claims = { rid: "r", exp: 2000 };
    const good = signAdmission(claims as never, { kid: key.kid, privateKey: key.privateKey });
    const [h, p, s] = good.split(".") as [string, string, string];
    const tampered = `${h}.${b64uEncode(new TextEncoder().encode('{"rid":"x","exp":2000}'))}.${s}`;
    const wrongTyp = signJws(claims, {
      typ: JWS_TYP.ticket,
      kid: key.kid,
      privateKey: key.privateKey,
    });
    const otherKid = signJws(claims, {
      typ: JWS_TYP.admission,
      kid: "zz",
      privateKey: key.privateKey,
    });
    const opts = (keys: typeof nodeKeys, nowSec: number) => ({
      typs: [JWS_TYP.admission],
      keys,
      nowSec,
    });
    const code = async (fn: () => unknown) =>
      Promise.resolve()
        .then(fn)
        .then(
          (v) => ({ ok: v }),
          (e: { code?: string }) => ({ err: e.code }),
        );
    for (const [tok, now] of [
      [good, 1000],
      [good, 2001],
      [tampered, 1000],
      [wrongTyp, 1000],
      [otherKid, 1000],
      [`${h}.${p}`, 1000],
      ["a.b.c", 1000],
    ] as const) {
      expect(await code(() => webCrypto.verifyJws(tok, opts(webKeys as never, now)))).toEqual(
        await code(() => nodeCrypto.verifyJws(tok, opts(nodeKeys as never, now))),
      );
    }
  });
});
