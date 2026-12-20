import { leadingZeroBits, POW_PARAMS, powDigest } from "@flowgate/protocol";
import { describe, expect, it } from "vitest";
import { solveWithProgress } from "./pow-solver.ts";
import { powProgressPct } from "./pow-types.ts";

describe("pow progress", () => {
  it("rises monotonically and never reaches 100", () => {
    let prev = -1;
    for (const tries of [0, 1, 8, 64, 512, 4096, 1e6]) {
      const p = powProgressPct(tries, 6);
      expect(p).toBeGreaterThanOrEqual(prev);
      expect(p).toBeLessThanOrEqual(99);
      prev = p;
    }
    expect(powProgressPct(0, 6)).toBe(0);
    expect(powProgressPct(64, 6)).toBeCloseTo(63.2, 0);
    expect(powProgressPct(10, 0)).toBe(0);
  });
});

describe("solveWithProgress", () => {
  it("finds a valid solution and reports progress", () => {
    const seen: number[] = [];
    const sol = solveWithProgress(
      { nonce: "AAAAAAAAAAAAAAAAAAAAAA", diff: 6 },
      (t) => seen.push(t),
      4,
    );
    expect(leadingZeroBits(powDigest("AAAAAAAAAAAAAAAAAAAAAA", sol))).toBeGreaterThanOrEqual(6);
    expect(POW_PARAMS.N).toBe(1024);
    for (let i = 1; i < seen.length; i++) expect(seen[i]).toBeGreaterThan(seen[i - 1] as number);
  });
});
