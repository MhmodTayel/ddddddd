import { type InviteClaims, JWS_TYP } from "@flowgate/protocol";
import { type Keyring, verifyJws } from "@flowgate/protocol/node";

export { type InviteKeyType, inviteHash, normalizeInviteCode } from "@flowgate/protocol/node";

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
