import { randomBytes } from "node:crypto";
import { b64uEncode } from "@flowgate/protocol";

export { inviteHash, normalizeInviteCode as normalizeCode } from "@flowgate/protocol/node";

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
