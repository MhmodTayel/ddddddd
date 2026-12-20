import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { b64uDecode, b64uEncode, utf8Encode } from "../base64url.ts";

/**
 * Key-encryption of per-room secrets stored in PostgreSQL (`room_secret.reveal_key_enc`, finding #40).
 * Format: base64url(iv[12] || AES-256-GCM(plain32) || tag[16]) under the KEK; AAD = room id (UTF-8),
 * so a ciphertext copied to another room's row does not decrypt.
 */
const IV_LEN = 12;
const TAG_LEN = 16;
const PLAIN_LEN = 32;

function checkKek(kek: Uint8Array): Buffer {
  if (kek.length !== 32) throw new RangeError("KEK must be 32 bytes");
  return Buffer.from(kek);
}

/** `iv` is for tests only; production callers omit it. */
export function encryptSecret(
  plain32: Uint8Array,
  kek: Uint8Array,
  aad: string,
  iv?: Uint8Array,
): string {
  if (plain32.length !== PLAIN_LEN) throw new RangeError("secret must be 32 bytes");
  const ivb = iv ? Buffer.from(iv) : randomBytes(IV_LEN);
  if (ivb.length !== IV_LEN) throw new RangeError("iv must be 12 bytes");
  const c = createCipheriv("aes-256-gcm", checkKek(kek), ivb);
  c.setAAD(Buffer.from(utf8Encode(aad)));
  const ct = Buffer.concat([c.update(plain32), c.final()]);
  return b64uEncode(Buffer.concat([ivb, ct, c.getAuthTag()]));
}

/** Throws when the KEK, the AAD or the ciphertext is wrong. */
export function decryptSecret(enc: string, kek: Uint8Array, aad: string): Uint8Array {
  const raw = Buffer.from(b64uDecode(enc));
  if (raw.length !== IV_LEN + PLAIN_LEN + TAG_LEN) throw new RangeError("bad secret length");
  const d = createDecipheriv("aes-256-gcm", checkKek(kek), raw.subarray(0, IV_LEN));
  d.setAAD(Buffer.from(utf8Encode(aad)));
  d.setAuthTag(raw.subarray(raw.length - TAG_LEN));
  return new Uint8Array(
    Buffer.concat([d.update(raw.subarray(IV_LEN, raw.length - TAG_LEN)), d.final()]),
  );
}
