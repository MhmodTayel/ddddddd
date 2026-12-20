/** Sort key k as an 8-byte big-endian unsigned integer (k < 2^53). */
export function kToBytes(k: number): Uint8Array {
  if (!Number.isSafeInteger(k) || k < 0 || k >= 2 ** 53) {
    throw new RangeError("k must be an integer in [0, 2^53)");
  }
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(k), false);
  return out;
}

export function bytesToK(bytes: Uint8Array): number {
  if (bytes.length !== 8) throw new RangeError("k must be 8 bytes");
  const v = new DataView(bytes.buffer, bytes.byteOffset, 8).getBigUint64(0, false);
  if (v >= 2n ** 53n) throw new RangeError("k out of range");
  return Number(v);
}

export const KE_IV_LEN = 12;
export const KE_TAG_LEN = 16;
export const KE_TOTAL_LEN = KE_IV_LEN + 8 + KE_TAG_LEN;
