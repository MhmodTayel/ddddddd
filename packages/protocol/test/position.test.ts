import { describe, expect, it } from "vitest";
import { COHORT_SPACE, FIFO_BASE, type RoomStateDoc } from "../src/contract.ts";
import { acceptState, pollIntervalSec } from "../src/poll.ts";
import { computePosition } from "../src/position.ts";

const base: RoomStateDoc = {
  v: 1,
  rid: "r",
  phase: "queue",
  startsAt: null,
  theta: 0,
  revealKey: null,
  cohortN: 1000,
  admittedCohort: 100,
  admittedSeq: 0,
  rateTargetPerMin: 600,
  rateObservedPerMin: 0,
  usersAheadCap: null,
  pollAfterSec: 15,
  message: null,
  layoutRef: null,
  issuedAt: 0,
};

describe("computePosition", () => {
  it("pre phase or unknown k → null position", () => {
    expect(computePosition(5, { ...base, phase: "pre" })).toEqual({
      eligible: false,
      usersAhead: null,
      etaSec: null,
    });
    expect(computePosition(null, base)).toEqual({
      eligible: false,
      usersAhead: null,
      etaSec: null,
    });
  });
  it("eligible when k <= theta", () => {
    expect(computePosition(50, { ...base, theta: 50 })).toEqual({
      eligible: true,
      usersAhead: 0,
      etaSec: 0,
    });
  });
  it("cohort ticket: proportional position, ETA from target rate when observed is 0", () => {
    const r = computePosition(COHORT_SPACE / 2, base); // 500 - 100 = 400 ahead
    expect(r).toEqual({ eligible: false, usersAhead: 400, etaSec: 40 });
  });
  it("uses observed rate when available", () => {
    expect(computePosition(COHORT_SPACE / 2, { ...base, rateObservedPerMin: 200 }).etaSec).toBe(
      120,
    );
  });
  it("FIFO ticket: remaining cohort plus FIFO seq", () => {
    const r = computePosition(FIFO_BASE + 10, { ...base, admittedSeq: 3 });
    expect(r.usersAhead).toBe(900 + 6);
  });
  it("applies usersAheadCap", () => {
    expect(computePosition(FIFO_BASE + 10, { ...base, usersAheadCap: 50 }).usersAhead).toBe(50);
  });
  it("no ETA when no rate", () => {
    expect(computePosition(COHORT_SPACE / 2, { ...base, rateTargetPerMin: 0 }).etaSec).toBeNull();
  });
});

describe("poll cadence and state watermark (H16 / H5)", () => {
  it("pollIntervalSec = min(pollAfterSec, max(1, eta/2))", () => {
    expect(pollIntervalSec(5, 4)).toBe(2);
    expect(pollIntervalSec(5, 1)).toBe(1);
    expect(pollIntervalSec(5, 100)).toBe(5);
    expect(pollIntervalSec(5, null)).toBe(5);
    expect(pollIntervalSec(0, undefined)).toBe(1);
  });

  it("acceptState drops a lower v unless issuedAt is newer than the newest seen", () => {
    const a = acceptState(null, { v: 10, issuedAt: 100 });
    expect(a.accept).toBe(true);
    const stale = acceptState(a.watermark, { v: 9, issuedAt: 90 });
    expect(stale.accept).toBe(false);
    expect(stale.watermark).toEqual(a.watermark);
    const restored = acceptState(a.watermark, { v: 3, issuedAt: 200 });
    expect(restored.accept).toBe(true);
    expect(restored.watermark).toEqual({ v: 3, issuedAt: 200 });
    expect(acceptState(restored.watermark, { v: 4, issuedAt: 150 }).accept).toBe(true); // v >= watermark
    expect(acceptState(restored.watermark, { v: 2, issuedAt: 150 }).accept).toBe(false);
  });
});
