/** Browser implementation (WebCrypto). Must not import node:* modules. */
import { b64uDecode } from "../base64url.ts";
import { JWS_TYP, type RoomStateDoc, type TicketClaims } from "../contract.ts";
import { checkExp, JwsError, parseJws } from "../jws.ts";
import { bytesToK, KE_IV_LEN, KE_TOTAL_LEN } from "../ke.ts";
import { solvePow } from "../pow.ts";

export { JwsError, solvePow };

export interface WebJwk {
  kty: "OKP";
  crv: "Ed25519";
  x: string;
  kid?: string;
}

const subtle = (): SubtleCrypto => globalThis.crypto.subtle;
// WebCrypto wants BufferSource; TS 5.9 distinguishes ArrayBuffer-backed views.
const buf = (u: Uint8Array): BufferSource => u as unknown as BufferSource;

export function importStateKey(jwk: WebJwk): Promise<CryptoKey> {
  return subtle().importKey(
    "jwk",
    { kty: "OKP", crv: "Ed25519", x: jwk.x },
    { name: "Ed25519" },
    true,
    ["verify"],
  );
}

export async function verifyState(
  token: string,
  keys: Map<string, CryptoKey>,
  opts: { nowSec?: number; clockSkewSec?: number } = {},
): Promise<RoomStateDoc> {
  const parsed = parseJws<RoomStateDoc>(token, [JWS_TYP.state]);
  const key = keys.get(parsed.header.kid);
  if (!key) throw new JwsError("unknown_kid");
  const ok = await subtle().verify(
    { name: "Ed25519" },
    key,
    buf(parsed.signature),
    buf(new TextEncoder().encode(parsed.signingInput)),
  );
  if (!ok) throw new JwsError("bad_signature");
  checkExp(parsed.payload, opts.nowSec ?? Math.floor(Date.now() / 1000), opts.clockSkewSec ?? 0);
  return parsed.payload;
}

/** Reads the page's own ticket WITHOUT verifying the signature (the server verifies it at redeem). */
export function verifyTicketLocal(token: string): TicketClaims {
  return parseJws<TicketClaims>(token, [JWS_TYP.ticket]).payload;
}

export async function decryptKey(ke: string, revealKeyB64url: string): Promise<number> {
  const raw = b64uDecode(ke);
  if (raw.length !== KE_TOTAL_LEN) throw new RangeError("bad ke length");
  const rk = b64uDecode(revealKeyB64url);
  if (rk.length !== 32) throw new RangeError("reveal key must be 32 bytes");
  const key = await subtle().importKey("raw", buf(rk), { name: "AES-GCM" }, false, ["decrypt"]);
  const plain = await subtle().decrypt(
    { name: "AES-GCM", iv: buf(raw.subarray(0, KE_IV_LEN)), tagLength: 128 },
    key,
    buf(raw.subarray(KE_IV_LEN)),
  );
  return bytesToK(new Uint8Array(plain));
}
