import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  randomInt,
  scryptSync,
  sign,
  timingSafeEqual,
  verify,
} from "node:crypto";
import { isIP } from "node:net";
import { b64uDecode, b64uEncode, utf8Encode } from "../base64url.ts";
import {
  type AdmissionClaims,
  type AdmissionReason,
  type ChallengeClaims,
  type FlowGateKeyUse,
  JWS_TYP,
  type JwsHeader,
  type JwsTyp,
  POW_PARAMS,
  type RoomStateDoc,
  type SessionMode,
  type TicketClaims,
} from "../contract.ts";
import { checkExp, encodeJws, JwsError, parseJws } from "../jws.ts";
import { bytesToK, KE_IV_LEN, KE_TAG_LEN, KE_TOTAL_LEN, kToBytes } from "../ke.ts";
import { isValidSolutionFormat, leadingZeroBits, POW_SALT, powPassword, solvePow } from "../pow.ts";

export type { JwsErrorCode } from "../jws.ts";
export { JwsError, leadingZeroBits, solvePow };

// ---------- Keys ----------
export interface Ed25519Jwk {
  kty: "OKP";
  crv: "Ed25519";
  x: string;
  kid: string;
  alg: "EdDSA";
  use: "sig";
  /** Review H13: the one JWS purpose this key may sign (see `FlowGateKeyUse`). Absent in legacy JWKS. */
  fg_use?: FlowGateKeyUse;
}

export interface Ed25519Key {
  kid: string;
  privateKey: KeyObject;
  publicKey: KeyObject;
}

const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

/** Deterministic key from a 32-byte seed (used by conformance vectors). */
export function ed25519FromSeed(seed: Uint8Array, kid: string): Ed25519Key {
  if (seed.length !== 32) throw new RangeError("seed must be 32 bytes");
  const privateKey = createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]),
    format: "der",
    type: "pkcs8",
  });
  return { kid, privateKey, publicKey: createPublicKey(privateKey) };
}

export function generateEd25519Key(kid: string): Ed25519Key {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return { kid, privateKey, publicKey };
}

/** `fgUse` (Review H13) tags the key with the JWS purpose it signs; omit it for the legacy untagged form. */
export function publicJwk(
  key: Pick<Ed25519Key, "kid" | "publicKey">,
  fgUse?: FlowGateKeyUse,
): Ed25519Jwk {
  const jwk = key.publicKey.export({ format: "jwk" });
  return {
    kty: "OKP",
    crv: "Ed25519",
    x: jwk.x as string,
    kid: key.kid,
    alg: "EdDSA",
    use: "sig",
    ...(fgUse ? { fg_use: fgUse } : {}),
  };
}

export function jwks(
  keys: Pick<Ed25519Key, "kid" | "publicKey">[],
  fgUse?: FlowGateKeyUse,
): { keys: Ed25519Jwk[] } {
  return { keys: keys.map((k) => publicJwk(k, fgUse)) };
}

export function publicKeyFromJwk(jwk: Pick<Ed25519Jwk, "x">): KeyObject {
  return createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: jwk.x }, format: "jwk" });
}

// ---------- JWS ----------
export interface SignOptions {
  typ: JwsTyp;
  kid: string;
  privateKey: KeyObject;
}

export function signJws(payload: unknown, opts: SignOptions): string {
  const header: JwsHeader = { alg: "EdDSA", kid: opts.kid, typ: opts.typ };
  const input = encodeJws(header, payload);
  const sig = sign(null, Buffer.from(input, "utf8"), opts.privateKey);
  return `${input}.${b64uEncode(sig)}`;
}

export interface VerifyOptions {
  typs: JwsTyp[];
  keys: Map<string, KeyObject>;
  nowSec?: number;
  clockSkewSec?: number;
}

export function verifyJws<T>(token: string, opts: VerifyOptions): T {
  const parsed = parseJws<T>(token, opts.typs);
  const key = opts.keys.get(parsed.header.kid);
  if (!key) throw new JwsError("unknown_kid");
  if (!verify(null, Buffer.from(parsed.signingInput, "utf8"), key, parsed.signature)) {
    throw new JwsError("bad_signature");
  }
  checkExp(parsed.payload, opts.nowSec ?? Math.floor(Date.now() / 1000), opts.clockSkewSec ?? 0);
  return parsed.payload;
}

export interface TypedSignOptions {
  kid: string;
  privateKey: KeyObject;
}
export type TypedVerifyOptions = Omit<VerifyOptions, "typs">;

export const signTicket = (c: TicketClaims, o: TypedSignOptions): string =>
  signJws(c, { ...o, typ: JWS_TYP.ticket });
export const verifyTicket = (t: string, o: TypedVerifyOptions): TicketClaims =>
  verifyJws<TicketClaims>(t, { ...o, typs: [JWS_TYP.ticket] });
export const signAdmission = (c: AdmissionClaims, o: TypedSignOptions): string =>
  signJws(c, { ...o, typ: JWS_TYP.admission });
export const verifyAdmission = (t: string, o: TypedVerifyOptions): AdmissionClaims =>
  verifyJws<AdmissionClaims>(t, { ...o, typs: [JWS_TYP.admission] });
export const signState = (c: RoomStateDoc, o: TypedSignOptions): string =>
  signJws(c, { ...o, typ: JWS_TYP.state });
export const verifyState = (t: string, o: TypedVerifyOptions): RoomStateDoc =>
  verifyJws<RoomStateDoc>(t, { ...o, typs: [JWS_TYP.state] });
export const signChallenge = (c: ChallengeClaims, o: TypedSignOptions): string =>
  signJws(c, { ...o, typ: JWS_TYP.challenge });
export const verifyChallenge = (t: string, o: TypedVerifyOptions): ChallengeClaims =>
  verifyJws<ChallengeClaims>(t, { ...o, typs: [JWS_TYP.challenge] });

// ---------- IDs and hashes ----------
export const randomQid = (): string => b64uEncode(randomBytes(16));

const hmac = (key: Uint8Array | string, data: string): Buffer =>
  createHmac("sha256", key).update(data, "utf8").digest();

export function deterministicQid(
  roomSecret: Uint8Array | string,
  rid: string,
  idh: string,
): string {
  return b64uEncode(hmac(roomSecret, `${rid}\u0000${idh}`)).slice(0, 22);
}

const hash16 = (pepper: Uint8Array | string, data: string): string =>
  b64uEncode(hmac(pepper, data).subarray(0, 16));

export const hashIdentity = (pepper: Uint8Array | string, userId: string): string =>
  hash16(pepper, userId);

/** IPv4 → "a.b.c.0/24"; IPv6 → first 64 bits as 4 hextets "/64". IPv4-mapped IPv6 is treated as IPv4. */
export function ipPrefix(ip: string): string {
  const v = isIP(ip);
  if (v === 0) throw new Error("invalid IP address");
  if (v === 4) return `${ip.split(".").slice(0, 3).join(".")}.0/24`;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return ipPrefix(mapped[1] as string);
  return `${expandIpv6(ip).slice(0, 4).join(":")}/64`;
}

function expandIpv6(ip: string): string[] {
  const bare = ip.split("%")[0] as string;
  const [head = "", tail] = bare.split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const fill = tail === undefined ? [] : new Array(8 - h.length - t.length).fill("0");
  return [...h, ...fill, ...t].map((g) => g.toLowerCase().padStart(4, "0"));
}

export const hashIpPrefix = (pepper: Uint8Array | string, ip: string): string =>
  hash16(pepper, ipPrefix(ip));

/** Uniform integer in [0, 2^52): 52 random bits, no modulo bias. */
export function randomCohortKey(): number {
  const b = randomBytes(7);
  const hi = (b[0] as number) & 0x0f; // top 4 bits of the 52
  return hi * 2 ** 48 + b.readUIntBE(1, 6);
}

export { randomInt };

// ---------- ke (commit-reveal) ----------
export const generateRevealKey = (): string => b64uEncode(randomBytes(32));

function revealKeyBytes(revealKey32: Uint8Array | string): Buffer {
  const k = Buffer.from(typeof revealKey32 === "string" ? b64uDecode(revealKey32) : revealKey32);
  if (k.length !== 32) throw new RangeError("reveal key must be 32 bytes");
  return k;
}

/** `iv` is for conformance vectors only; production calls omit it. */
export function encryptKey(k: number, revealKey32: Uint8Array | string, iv?: Uint8Array): string {
  const plain = kToBytes(k);
  const ivb = iv ? Buffer.from(iv) : randomBytes(KE_IV_LEN);
  if (ivb.length !== KE_IV_LEN) throw new RangeError("iv must be 12 bytes");
  const c = createCipheriv("aes-256-gcm", revealKeyBytes(revealKey32), ivb);
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return b64uEncode(Buffer.concat([ivb, ct, c.getAuthTag()]));
}

export function decryptKey(ke: string, revealKey32: Uint8Array | string): number {
  const raw = Buffer.from(b64uDecode(ke));
  if (raw.length !== KE_TOTAL_LEN) throw new RangeError("bad ke length");
  const d = createDecipheriv(
    "aes-256-gcm",
    revealKeyBytes(revealKey32),
    raw.subarray(0, KE_IV_LEN),
  );
  d.setAuthTag(raw.subarray(raw.length - KE_TAG_LEN));
  const plain = Buffer.concat([
    d.update(raw.subarray(KE_IV_LEN, raw.length - KE_TAG_LEN)),
    d.final(),
  ]);
  return bytesToK(plain);
}

// ---------- Session cookie v1 ----------
export interface SessionCookieFields {
  rid: string;
  qid: string;
  iat: number; // epoch seconds
  sv: number; // minutes
  sm: SessionMode;
  rt: AdmissionReason;
  idh?: string;
}

export type SessionCookieFailure = "malformed" | "bad_mac" | "expired" | "unknown_kid";
export type SessionCookieResult =
  | { ok: true; fields: SessionCookieFields; kid: string }
  | { ok: false; reason: SessionCookieFailure };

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

export function formatSessionCookie(
  f: SessionCookieFields,
  kid: string,
  integrationKey: Uint8Array | string,
): string {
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
  return `${body}.${b64uEncode(hmac(integrationKey, body))}`;
}

export function parseSessionCookie(
  value: string,
  keys: Map<string, Uint8Array | string>,
  nowSec: number,
): SessionCookieResult {
  const fail = (reason: SessionCookieFailure): SessionCookieResult => ({ ok: false, reason });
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
  const expected = hmac(key, body);
  let given: Uint8Array;
  try {
    given = b64uDecode(mac);
  } catch {
    return fail("malformed");
  }
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return fail("bad_mac");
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

// ---------- PoW ----------
/** Server-side verify via node:crypto scrypt (output is identical to @noble; see tests). */
export function verifyPow(nonce: string, solution: string, diff: number): boolean {
  if (!isValidSolutionFormat(solution)) return false;
  const out = scryptSync(
    Buffer.from(powPassword(nonce, solution)),
    utf8Encode(POW_SALT),
    POW_PARAMS.dkLen,
    {
      N: POW_PARAMS.N,
      r: POW_PARAMS.r,
      p: POW_PARAMS.p,
    },
  );
  return leadingZeroBits(out) >= diff;
}

export * from "./connector-auth.ts";
export * from "./identity-handoff.ts";
export { type InviteKeyType, inviteHash, normalizeInviteCode } from "./invite.ts";
export * from "./kek.ts";
export { type Keyring, type KeyringEntry, newKeyringEntry, parseKeyring } from "./keyring.ts";
export { POW_PARAMS };
