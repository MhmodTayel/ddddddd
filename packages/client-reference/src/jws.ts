import {
  checkExp,
  JWS_TYP,
  JwsError,
  type JwsTyp,
  parseJws,
  type RoomStateDoc,
  type TicketClaims,
} from "@flowgate/protocol";
import { importStateKey, keysForUse, type WebJwk } from "@flowgate/protocol/web";

const subtle = (): SubtleCrypto => globalThis.crypto.subtle;
const buf = (u: Uint8Array): BufferSource => u as unknown as BufferSource;

export interface Jwks {
  keys: WebJwk[];
}

export type KeyMap = Map<string, CryptoKey>;

export async function importJwks(jwks: Jwks): Promise<KeyMap> {
  const map: KeyMap = new Map();
  // Review H13: state docs are verified only with "state" keys (all keys if the JWKS is legacy).
  for (const jwk of keysForUse(jwks.keys, "state").keys) {
    if (jwk.kty === "OKP" && jwk.crv === "Ed25519")
      map.set(jwk.kid ?? "", await importStateKey(jwk));
  }
  return map;
}

/** Verifies alg (EdDSA only), typ (allowlist of one), kid, signature and exp. */
export async function verifyJwsWeb<T>(
  token: string,
  typ: JwsTyp,
  keys: KeyMap,
  nowSec: number,
): Promise<T> {
  const parsed = parseJws<T>(token, [typ]);
  const key = keys.get(parsed.header.kid);
  if (!key) throw new JwsError("unknown_kid");
  const ok = await subtle().verify(
    { name: "Ed25519" },
    key,
    buf(parsed.signature),
    buf(new TextEncoder().encode(parsed.signingInput)),
  );
  if (!ok) throw new JwsError("bad_signature");
  checkExp(parsed.payload, nowSec, 0);
  return parsed.payload;
}

export const verifyTicketJws = (t: string, keys: KeyMap, nowSec: number) =>
  verifyJwsWeb<TicketClaims>(t, JWS_TYP.ticket, keys, nowSec);
export const verifyStateJws = (t: string, keys: KeyMap, nowSec: number) =>
  verifyJwsWeb<RoomStateDoc>(t, JWS_TYP.state, keys, nowSec);
