import { leadingZeroBits, powDigest } from "@flowgate/protocol";
import type { PowRequest } from "./pow-types.ts";

/**
 * The PoW loop with periodic progress callbacks: same search as `solvePow` (smallest decimal
 * counter), so the server verifies it identically. Runs inside the worker.
 */
export function solveWithProgress(
  { nonce, diff }: PowRequest,
  onProgress: (tries: number) => void,
  progressEvery = 8,
): string {
  for (let i = 0; i < Number.MAX_SAFE_INTEGER; i++) {
    const s = String(i);
    if (leadingZeroBits(powDigest(nonce, s)) >= diff) return s;
    if (i > 0 && i % progressEvery === 0) onProgress(i);
  }
  throw new Error("PoW not solved");
}
