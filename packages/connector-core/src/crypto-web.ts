/**
 * WebCrypto implementation of {@link ConnectorCrypto}: Ed25519 JWS verification, HMAC-SHA256 and
 * SHA-256 through `globalThis.crypto.subtle`. Runs in Cloudflare Workers (no `nodejs_compat`),
 * browsers and Node 22. MUST NOT import `node:*` modules (checked by the Worker bundle test).
 * Behaviour mirrors `@flowgate/protocol/node` byte for byte (cross-checked in test/crypto.test.ts).
 */
import type { webcrypto } from "node:crypto";
import {
  type AdmissionReason,
  b64uDecode,
  b64uEncode,
  checkExp,
  JwsError,
  parseJws,
  type SessionMode,
} from "@flowgate/protocol";
import type { SessionCookieFields, SessionCookieResult } from "@flowgate/protocol/node";
import type { ConnectorCrypto, VerifyKey } from "./crypto.ts";

// Types only (erased at build time): the runtime never imports `node:crypto`.
type CryptoKey = webcrypto.CryptoKey;
type BufferSource = webcrypto.BufferSource;
const subtle = (): webcrypto.SubtleCrypto => globalThis.crypto.subtle;
// WebCrypto wants BufferSource; TS 5.9 distinguishes ArrayBuffer-backed views.
const buf = (u: Uint8Array): BufferSource => u as unknown as BufferSource;
const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);
const bytesOf = (k: Uint8Array | string): Uint8Array => (typeof k === "string" ? utf8(k) : k);

const HMAC = { name: "HMAC", hash: "SHA-256" } as const;
const hmacKey = (key: Uint8Array | string, usage: "sign" | "verify"): Promise<CryptoKey> =>
  subtle().importKey("raw", buf(bytesOf(key)), HMAC, false, [usage]);

async function hmac(key: Uint8Array | string, data: string): Promise<Uint8Array> {
  const k = await hmacKey(key, "sign");
  return new Uint8Array(await subtle().sign("HMAC", k, buf(utf8(data))));
}

async function sha256Hex(data: string): Promise<string> {
  const d = new Uint8Array(await subtle().digest("SHA-256", buf(utf8(data))));
  return Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("");
}

const hash16 = async (pepper: Uint8Array | string, data: string): Promise<string> =>
  b64uEncode((await hmac(pepper, data)).subarray(0, 16));

// ---------- IP prefix (pure JS: no node:net) ----------
const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const HEXTET = /^[0-9a-fA-F]{1,4}$/;

function isIPv6(ip: string): boolean {
  const zone = ip.indexOf("%");
  const bare = zone >= 0 ? ip.slice(0, zone) : ip;
  if (zone >= 0 && zone === ip.length - 1) return false;
  const halves = bare.split("::");
  if (halves.length > 2) return false;
  const groupCount = (part: string, last: boolean): number => {
    if (part === "") return 0;
    const groups = part.split(":");
    let n = 0;
    for (const [i, g] of groups.entries()) {
      if (last && i === groups.length - 1 && g.includes(".")) {
        if (!IPV4.test(g)) return -1;
        n += 2;
      } else if (HEXTET.test(g)) n += 1;
      else return -1;
    }
    return n;
  };
  if (halves.length === 1) return groupCount(halves[0] as string, true) === 8;
  const head = groupCount(halves[0] as string, false);
  const tail = groupCount(halves[1] as string, true);
  return head >= 0 && tail >= 0 && head + tail <= 7;
}

function expandIpv6(ip: string): string[] {
  const bare = ip.split("%")[0] as string;
  const [head = "", tail] = bare.split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const fill = tail === undefined ? [] : new Array(8 - h.length - t.length).fill("0");
  return [...h, ...fill, ...t].map((g) => g.toLowerCase().padStart(4, "0"));
}

/** IPv4 → "a.b.c.0/24"; IPv6 → first 64 bits "/64"; IPv4-mapped IPv6 is treated as IPv4. */
export function ipPrefix(ip: string): string {
  if (IPV4.test(ip)) return `${ip.split(".").slice(0, 3).join(".")}.0/24`;
  if (!isIPv6(ip)) throw new Error("invalid IP address");
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return ipPrefix(mapped[1] as string);
  return `${expandIpv6(ip).slice(0, 4).join(":")}/64`;
}

// ---------- session cookie v1 ----------
const REASONS: readonly string[] = [
  "queue",
  "safetynet",
  "bypass",
  "exempt",
  "idle",
  "after",
  "disabled",
  "timeout",
  "debug",
];
const SEGMENT = /^[A-Za-z0-9_-]+$/;

async function formatSessionCookie(
  f: SessionCookieFields,
  kid: string,
  integrationKey: Uint8Array | string,
): Promise<string> {
  for (const [name, v] of [
    ["kid", kid],
    ["rid", f.rid],
    ["qid", f.qid],
  ] as const) {
    if (!SEGMENT.test(v)) throw new Error(`cookie field ${name} has invalid characters`);
  }
  if (f.idh && !SEGMENT.test(f.idh)) throw new Error("cookie field idh has invalid characters");
  if (!Number.isSafeInteger(f.iat) || f.iat < 0) throw new RangeError("bad iat");
  if (!Number.isSafeInteger(f.sv) || f.sv <= 0) throw new RangeError("bad sv");
  const body = `v1.${kid}.${f.rid}.${f.qid}.${f.iat}.${f.sv}.${f.sm}.${f.rt}.${f.idh ?? ""}`;
  return `${body}.${b64uEncode(await hmac(integrationKey, body))}`;
}

async function parseSessionCookie(
  value: string,
  keys: Map<string, Uint8Array | string>,
  nowSec: number,
): Promise<SessionCookieResult> {
  const fail = (
    reason: "malformed" | "bad_mac" | "expired" | "unknown_kid",
  ): SessionCookieResult => ({
    ok: false,
    reason,
  });
  const parts = value.split(".");
  if (parts.length !== 10 || parts[0] !== "v1") return fail("malformed");
  const [, kid, rid, qid, iatS, svS, sm, rt, idh, mac] = parts as [
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  if (!SEGMENT.test(kid) || !SEGMENT.test(rid) || !SEGMENT.test(qid)) return fail("malformed");
  if (!SEGMENT.test(mac) || (idh !== "" && !SEGMENT.test(idh))) return fail("malformed");
  if (!/^\d{1,15}$/.test(iatS) || !/^[1-9]\d{0,8}$/.test(svS)) return fail("malformed");
  if (sm !== "f" && sm !== "s") return fail("malformed");
  if (!REASONS.includes(rt)) return fail("malformed");
  const key = keys.get(kid);
  if (key === undefined) return fail("unknown_kid");
  const body = value.slice(0, value.lastIndexOf("."));
  let given: Uint8Array;
  try {
    given = b64uDecode(mac);
  } catch {
    return fail("malformed");
  }
  // SubtleCrypto.verify compares MACs in constant time.
  const macOk = await subtle().verify(
    "HMAC",
    await hmacKey(key, "verify"),
    buf(given),
    buf(utf8(body)),
  );
  if (!macOk) return fail("bad_mac");
  const iat = Number(iatS);
  const sv = Number(svS);
  if (nowSec >= iat + sv * 60) return fail("expired");
  const fields: SessionCookieFields = {
    rid,
    qid,
    iat,
    sv,
    sm: sm as SessionMode,
    rt: rt as AdmissionReason,
    ...(idh !== "" ? { idh } : {}),
  };
  return { ok: true, fields, kid };
}

// ---------- Front API request signing (canonical form: protocol/node/connector-auth.ts) ----------
const AUTH_HEADERS = {
  integration: "x-flowgate-integration",
  kid: "x-flowgate-kid",
  timestamp: "x-flowgate-timestamp",
  signature: "x-flowgate-signature",
} as const;

async function signConnectorRequest(
  req: { method: string; pathWithQuery: string; body: string },
  auth: { iid: string; kid: string; secret: string },
  nowSec: number = Math.floor(Date.now() / 1000),
): Promise<Record<string, string>> {
  const canonical = `${req.method.toUpperCase()}\n${req.pathWithQuery}\n${nowSec}\n${await sha256Hex(req.body)}`;
  const mac = await hmac(b64uDecode(auth.secret), canonical);
  return {
    [AUTH_HEADERS.integration]: auth.iid,
    [AUTH_HEADERS.kid]: auth.kid,
    [AUTH_HEADERS.timestamp]: String(nowSec),
    [AUTH_HEADERS.signature]: b64uEncode(mac),
  };
}

/** Mirrors `signIdentityHandoff` in protocol/node (domain "flowgate-idt.v1."). */
async function signIdentityHandoff(
  opts: Parameters<ConnectorCrypto["signIdentityHandoff"]>[0],
): Promise<string> {
  const { iid, kid, secret, claims } = opts;
  if (!SEGMENT.test(iid) || !SEGMENT.test(kid)) throw new Error("invalid iid or kid");
  const payload = b64uEncode(utf8(JSON.stringify(claims)));
  const mac = await hmac(b64uDecode(secret), `flowgate-idt.v1.${iid}.${kid}.${payload}`);
  return `${iid}.${kid}.${payload}.${b64uEncode(mac)}`;
}

export const webCrypto: ConnectorCrypto = {
  importPublicKey: (jwk): Promise<VerifyKey> =>
    subtle().importKey("jwk", { kty: "OKP", crv: "Ed25519", x: jwk.x }, { name: "Ed25519" }, true, [
      "verify",
    ]),

  async verifyJws<T>(token: string, opts: Parameters<ConnectorCrypto["verifyJws"]>[1]): Promise<T> {
    const parsed = parseJws<T>(token, opts.typs);
    const key = opts.keys.get(parsed.header.kid);
    if (!key) throw new JwsError("unknown_kid");
    const ok = await subtle().verify(
      { name: "Ed25519" },
      key as CryptoKey,
      buf(parsed.signature),
      buf(utf8(parsed.signingInput)),
    );
    if (!ok) throw new JwsError("bad_signature");
    checkExp(parsed.payload, opts.nowSec ?? Math.floor(Date.now() / 1000), opts.clockSkewSec ?? 0);
    return parsed.payload;
  },

  formatSessionCookie,
  parseSessionCookie,
  hashIdentity: (pepper, userId) => hash16(pepper, userId),
  hashIpPrefix: async (pepper, ip) => hash16(pepper, ipPrefix(ip)),
  signConnectorRequest,
  signIdentityHandoff,
};
