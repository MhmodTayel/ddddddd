import { createHmac, randomBytes } from "node:crypto";
import type { InviteListType } from "@flowgate/protocol";
import { b64uEncode } from "@flowgate/protocol";

/**
 * `ih` per contract.ts InviteClaims: b64u(HMAC-SHA256(pepper, "inv:" + rid + ":" + type + ":" + key)).
 * Same formula as the Front API (it hashes what the visitor presents).
 */
export function inviteHash(
  pepper: Uint8Array,
  rid: string,
  type: InviteListType,
  key: string,
): string {
  return b64uEncode(
    createHmac("sha256", pepper).update(`inv:${rid}:${type}:${key}`, "utf8").digest(),
  );
}

/** A code as typed by a visitor: upper-cased, spaces and dashes removed. */
export const normalizeCode = (code: string): string => code.toUpperCase().replace(/[\s-]/g, "");

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const CODE_LENGTH = 10;

/** 10 chars of Crockford base32 from the CSPRNG (5 random bits each: 256 % 32 = 0, no bias). */
export function generateCode(): string {
  const bytes = randomBytes(CODE_LENGTH);
  let out = "";
  for (const b of bytes) out += CROCKFORD[b & 31];
  return out;
}

/** The random per-token key of a `token` entry (16 random bytes). */
export const newTokenKey = (): string => b64uEncode(randomBytes(16));
