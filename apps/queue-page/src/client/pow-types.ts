// Light module (no crypto): safe to import from the main bundle.

/**
 * Chance (0..100) that a solution has been found after `tries` attempts at `diff` leading zero
 * bits. The number of tries is geometric (mean 2^diff), so this is an honest progress estimate:
 * it never reaches 100 until the worker reports the solution.
 */
export function powProgressPct(tries: number, diff: number): number {
  if (diff <= 0) return 0;
  const p = 1 - Math.exp(-tries / 2 ** diff);
  return Math.min(99, Math.round(p * 1000) / 10);
}

export interface PowRequest {
  nonce: string;
  diff: number;
}
export type PowMessage =
  | { type: "progress"; tries: number }
  | { type: "done"; solution: string }
  | { type: "error"; message: string };

