import { describe, expect, it } from "vitest";
import { type ComputeTickInput, computeTick, ewmaRate, FlowTracker } from "../src/computeTick.ts";
import { Metrics } from "../src/metrics.ts";
import { parseCommand, parseRoomConfig } from "../src/roomRunner.ts";

const base: ComputeTickInput = {
  advanceDtMs: 250,
  refillDtMs: 250,
  tickMs: 250,
  outflowPerMin: 600, // 10/s
  bucketBurstSec: 10,
  carry: 0,
  noShow: { enabled: true, alpha: 0.5, beta: 0.5 },
  windowTarget: 0,
  windowRedeemed: 0,
  outstandingEligible: 0,
  warm: true,
};

describe("computeTick", () => {
  it("derives refill, cap and rate from the outflow", () => {
    const t = computeTick(base);
    expect(t.ratePerMs).toBeCloseTo(0.01);
    expect(t.bucketCap).toBeCloseTo(100);
    expect(t.refillTokens).toBeCloseTo(2.5);
  });

  it("carries fractions so the long-run advance equals the rate", () => {
    let carry = 0;
    let total = 0;
    for (let i = 0; i < 40; i++) {
      const t = computeTick({ ...base, carry });
      carry = t.carry;
      total += t.advanceN;
      expect(t.advanceN === 2 || t.advanceN === 3).toBe(true);
    }
    expect(total).toBe(100); // 40 ticks x 2.5
    expect(carry).toBeCloseTo(0);
  });

  it("adds no compensation without a deficit", () => {
    const t = computeTick({ ...base, windowTarget: 100, windowRedeemed: 100 });
    expect(t.extra).toBe(0);
    expect(t.advanceN).toBe(2);
  });

  it("compensates by alpha x deficit but caps at beta x outflow-per-tick", () => {
    const small = computeTick({ ...base, windowTarget: 4, advanceDtMs: 1000, tickMs: 1000 });
    expect(small.deficit).toBe(4);
    expect(small.extra).toBeCloseTo(2); // 4 x 0.5, below the cap of 10 x 0.5
    const big = computeTick({ ...base, windowTarget: 10_000, advanceDtMs: 1000, tickMs: 1000 });
    expect(big.extra).toBeCloseTo(5); // beta x 10 per tick
    expect(big.advanceN).toBe(15);
  });

  it("subtracts redeemed and outstanding eligible from the target", () => {
    const t = computeTick({
      ...base,
      windowTarget: 100,
      windowRedeemed: 60,
      outstandingEligible: 40,
    });
    expect(t.deficit).toBe(0);
    expect(t.extra).toBe(0);
  });

  it("never lets compensation exceed the bucket (hard cap)", () => {
    // 6/min with a 10 s burst: the bucket holds 1 token, so compensation cannot widen eligibility beyond it.
    const t = computeTick({
      ...base,
      outflowPerMin: 6,
      bucketBurstSec: 10,
      advanceDtMs: 10_000,
      tickMs: 10_000,
      windowTarget: 1e6,
      noShow: { enabled: true, alpha: 1, beta: 1 },
    });
    expect(t.bucketCap).toBeCloseTo(1);
    expect(t.advanceN).toBeLessThanOrEqual(
      Math.max(Math.floor(t.baseTarget), Math.ceil(t.bucketCap)),
    );
  });

  it("is off when disabled or cold", () => {
    const off = computeTick({
      ...base,
      windowTarget: 1e6,
      noShow: { enabled: false, alpha: 1, beta: 1 },
    });
    expect(off.extra).toBe(0);
    const cold = computeTick({ ...base, windowTarget: 1e6, warm: false });
    expect(cold.extra).toBe(0);
  });

  it("does not advance without queue-phase time", () => {
    expect(computeTick({ ...base, advanceDtMs: 0, windowTarget: 1e6 }).advanceN).toBe(0);
  });
});

describe("FlowTracker", () => {
  it("sums sliding windows and reports outstanding eligible", () => {
    const tr = new FlowTracker(60_000, 120_000);
    for (let i = 1; i <= 240; i++)
      tr.record({ at: i * 1000, target: 10, advanced: 10, redeemed: i % 2 === 0 ? 10 : 0 });
    const s = tr.summary(240_000);
    expect(s.windowTarget).toBe(600); // 60 samples x 10
    expect(s.windowRedeemed).toBe(300);
    expect(s.outstandingEligible).toBe(600); // 120 x (10 advanced - 5 avg redeemed)
    expect(s.warm).toBe(true);
  });

  it("is cold until the validity window has been observed, and reset() clears it", () => {
    const tr = new FlowTracker(60_000, 120_000);
    tr.record({ at: 1000, target: 1, advanced: 1, redeemed: 0 });
    expect(tr.summary(60_000).warm).toBe(false);
    tr.reset();
    expect(tr.summary(500_000).windowTarget).toBe(0);
  });
});

describe("helpers", () => {
  it("ewmaRate converges to the instantaneous rate", () => {
    let r = 0;
    for (let i = 0; i < 400; i++) r = ewmaRate(r, 10, 1000); // 600/min
    expect(r).toBeGreaterThan(590);
    expect(r).toBeLessThanOrEqual(600);
    expect(ewmaRate(5, 10, 0)).toBe(5);
  });

  it("parseCommand accepts the five operator commands and rejects anything else", () => {
    expect(parseCommand('{"cmd":"pause","by":"ops","at":1}')).toEqual({
      cmd: "pause",
      by: "ops",
      at: 1,
    });
    for (const c of ["resume", "post", "queue", "pre"])
      expect(parseCommand(JSON.stringify({ cmd: c }))?.cmd).toBe(c);
    expect(parseCommand("not json")).toBeNull();
    expect(parseCommand('{"cmd":"dormant"}')).toBeNull();
    expect(parseCommand("42")).toBeNull();
    expect(parseCommand("null")).toBeNull();
  });

  it("parseRoomConfig validates rid and rates", () => {
    expect(parseRoomConfig("r", null)).toBeNull();
    expect(() => parseRoomConfig("r", '{"v":1,"rid":"x","tickMs":1,"outflowPerMin":1}')).toThrow();
    expect(() => parseRoomConfig("r", '{"v":1,"rid":"r","tickMs":0,"outflowPerMin":1}')).toThrow();
    expect(parseRoomConfig("r", '{"v":1,"rid":"r","tickMs":250,"outflowPerMin":60}')?.rid).toBe(
      "r",
    );
  });

  it("renders Prometheus text", () => {
    const m = new Metrics();
    m.updateRoom("room-a", { leading: true, theta: 42, tickLagMs: 3, tickDurationMs: 2 });
    m.observeTick(2);
    const text = m.render();
    expect(text).toContain("flowgate_controller_rooms_led 1");
    expect(text).toContain('flowgate_controller_theta{room="room-a"} 42');
    expect(text).toContain("flowgate_controller_ticks_total 1");
  });
});
