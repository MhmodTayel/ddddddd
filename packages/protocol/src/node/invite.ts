import { createHmac } from "node:crypto";
import { b64uEncode } from "../base64url.ts";

/** Invite list key types (contract.ts InviteClaims). */
export type InviteKeyType = "code" | "userId" | "token";

/** Normal form of a typed invite code: upper case, spaces and dashes removed. */
export const normalizeInviteCode = (code: string): string =>
  code.toUpperCase().replace(/[\s-]+/g, "");

/**
 * `ih` = b64u(HMAC-SHA256(pepper, "inv:" + rid + ":" + type + ":" + key)) (contract.ts InviteClaims).
 * The single implementation shared by admin-api (writes) and front-api (checks), review #115.
 */
export function inviteHash(
  pepper: Uint8Array,
  rid: string,
  type: InviteKeyType,
  key: string,
): string {
  return b64uEncode(
    createHmac("sha256", pepper).update(`inv:${rid}:${type}:${key}`, "utf8").digest(),
  );
}
