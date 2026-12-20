import { createHmac } from "node:crypto";
import { b64uEncode, type InviteClaims, JWS_TYP } from "@flowgate/protocol";
import { type Keyring, verifyJws } from "@flowgate/protocol/node";

export type InviteKeyType = "code" | "userId" | "token";

/** Normal form of a typed invite code: upper case, spaces and dashes removed (contract `InviteClaims`). */
export const normalizeInviteCode = (code: string): string =>
  code.toUpperCase().replace(/[\s-]+/g, "");

/** `ih` = b64u(HMAC-SHA256(pepper, "inv:" + rid + ":" + type + ":" + key)); the exact contract formula. */
export function inviteHash(
  pepper: Uint8Array | string,
  rid: string,
  type: InviteKeyType,
  key: string,
): string {
  return b64uEncode(
    createHmac("sha256", pepper).update(`inv:${rid}:${type}:${key}`, "utf8").digest(),
  );
}

/**
 * Verifies a `flowgate-inv+jws` token (verify-only keyring): signature, typ, `exp`, `rid`.
 * Returns the `ih` claim, or null for anything wrong with it.
 */
export function verifyInviteToken(
  token: string,
  ring: Keyring | null,
  rid: string,
  nowSec: number,
): string | null {
  if (!ring) return null;
  try {
    const c = verifyJws<InviteClaims>(token, {
      typs: [JWS_TYP.invite],
      keys: ring.verify,
      nowSec,
    });
    if (c.rid !== rid || typeof c.ih !== "string" || c.ih === "") return null;
    // `exp` is optional in checkExp; an invite token without one never expires, so require it.
    if (typeof c.exp !== "number") return null;
    return c.ih;
  } catch {
    return null;
  }
}
