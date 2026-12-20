import { createHmac, timingSafeEqual } from "node:crypto";
import { b64uDecode, b64uDecodeString, b64uEncode, b64uEncodeString } from "../base64url.ts";
import { IDENTITY_HANDOFF_MAX_TTL_SEC, type IdentityHandoffClaims } from "../contract.ts";
import type { ConnectorSecret } from "./connector-auth.ts";

/**
 * Wave 7 web login hand-off token (review #112). Format (contract.ts, `IdentityHandoffClaims`):
 *
 *   token = iid "." kid "." b64u(JSON claims) "." b64u(HMAC-SHA256(secret, input))
 *   input = "flowgate-idt.v1." iid "." kid "." b64u(JSON claims)
 *
 * `secret` is base64url (the connector keyring format). The MAC covers the claims segment exactly
 * as received: verifiers never re-serialize the JSON.
 */
export const IDENTITY_HANDOFF_DOMAIN = "flowgate-idt.v1.";
/** Upper bound on the whole token; real tokens are about 200 bytes. */
const MAX_TOKEN_LEN = 1024;
const SEGMENT = /^[A-Za-z0-9_-]+$/;

const macOf = (secret: string, iid: string, kid: string, payload: string): Buffer =>
  createHmac("sha256", b64uDecode(secret))
    .update(`${IDENTITY_HANDOFF_DOMAIN}${iid}.${kid}.${payload}`, "utf8")
    .digest();

export function signIdentityHandoff(opts: {
  iid: string;
  kid: string;
  /** Connector key secret, base64url. */
  secret: string;
  claims: IdentityHandoffClaims;
}): string {
  const { iid, kid, secret, claims } = opts;
  if (!SEGMENT.test(iid) || !SEGMENT.test(kid)) throw new Error("invalid iid or kid");
  const payload = b64uEncodeString(JSON.stringify(claims));
  return `${iid}.${kid}.${payload}.${b64uEncode(macOf(secret, iid, kid, payload))}`;
}

export interface VerifyIdentityHandoffOptions {
  /** iid → keys (active, next and retired all verify): the shape of `FRONT_INTEGRATION_KEYS`. */
  keys: ReadonlyMap<string, readonly ConnectorSecret[]>;
  /** The room being entered: the claims' `rid` must equal it. */
  rid: string;
  nowSec: number;
}

const isInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v);

function parseClaims(payload: string): IdentityHandoffClaims | null {
  const c: unknown = JSON.parse(b64uDecodeString(payload));
  if (typeof c !== "object" || c === null || Array.isArray(c)) return null;
  const o = c as Record<string, unknown>;
  if (o.v !== 1 || typeof o.rid !== "string" || typeof o.sub !== "string" || o.sub === "") {
    return null;
  }
  if (!isInt(o.iat) || !isInt(o.exp)) return null;
  return { v: 1, rid: o.rid, sub: o.sub, iat: o.iat, exp: o.exp };
}

/** The claims of a valid hand-off, or null for anything else. Never throws; never says why. */
export function verifyIdentityHandoff(
  token: string,
  opts: VerifyIdentityHandoffOptions,
): IdentityHandoffClaims | null {
  try {
    if (typeof token !== "string" || token.length > MAX_TOKEN_LEN) return null;
    const parts = token.split(".");
    if (parts.length !== 4) return null;
    const [iid, kid, payload, mac] = parts as [string, string, string, string];
    if (!SEGMENT.test(iid) || !SEGMENT.test(kid) || !SEGMENT.test(payload)) return null;
    if (!SEGMENT.test(mac)) return null;
    const entry = opts.keys.get(iid)?.find((k) => k.kid === kid);
    if (!entry) return null;
    const expected = macOf(entry.secret, iid, kid, payload);
    const given = b64uDecode(mac);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    const claims = parseClaims(payload);
    if (!claims || claims.rid !== opts.rid) return null;
    if (claims.exp <= claims.iat || claims.exp - claims.iat > IDENTITY_HANDOFF_MAX_TTL_SEC) {
      return null;
    }
    if (opts.nowSec > claims.exp) return null;
    return claims;
  } catch {
    return null;
  }
}
