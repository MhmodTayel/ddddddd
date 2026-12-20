import { scrypt } from "@noble/hashes/scrypt.js";
import { utf8Encode } from "./base64url.ts";
import { POW_PARAMS } from "./contract.ts";

export const POW_SALT = "flowgate-pow";

export function powPassword(nonce: string, solution: string): Uint8Array {
  return utf8Encode(`${nonce}:${solution}`);
}

/** Leading zero bits of `bytes`. */
export function leadingZeroBits(bytes: Uint8Array): number {
  let n = 0;
  for (const b of bytes) {
    if (b === 0) {
      n += 8;
      continue;
    }
    n += Math.clz32(b) - 24;
    break;
  }
  return n;
}

/** Pure-JS scrypt (@noble): byte-identical in browser and server. */
export function powDigest(nonce: string, solution: string): Uint8Array {
  return scrypt(powPassword(nonce, solution), utf8Encode(POW_SALT), { ...POW_PARAMS });
}

/** Finds the smallest decimal counter whose digest has >= diff leading zero bits. */
export function solvePow(
  nonce: string,
  diff: number,
  maxIterations = Number.MAX_SAFE_INTEGER,
): string {
  for (let i = 0; i < maxIterations; i++) {
    const s = String(i);
    if (leadingZeroBits(powDigest(nonce, s)) >= diff) return s;
  }
  throw new Error("PoW not solved within maxIterations");
}

/** Solution must be a canonical decimal counter string. */
export const isValidSolutionFormat = (s: string): boolean => /^(0|[1-9][0-9]{0,15})$/.test(s);
