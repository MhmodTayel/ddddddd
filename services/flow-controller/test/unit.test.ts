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
    const raw = '{"cmd":"pause","by":"ops","at":1}';
    // `raw` keeps the exact list entry so a fenced command can be pushed back unchanged (H7).
    expect(parseCommand(raw)).toEqual({ cmd: "pause", by: "ops", at: 1, raw });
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

  it("renders the contract metrics (doc 60 §5.1)", async () => {
    const m = new Metrics();
    m.updateRoom("room-a", {
      leading: true,
      theta: 42,
      waiting: 7,
      outflowTargetPerMin: 600,
      outflowEffectivePerMin: 590.5,
      noshowRatio: 0.25,
      tickLagMs: 1500,
    });
    m.observeTick(2);
    await m.timeScript("default", "tick", async () => 1);
    await expect(
      m.timeScript("second", "tick", async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    m.updateRoom("room-a", { leading: false });
    m.updateRoom("room-a", { leading: true });
    const text = m.render();
    for (const line of [
      'flowgate_room_theta{rid="room-a"} 42',
      'flowgate_room_waiting{rid="room-a"} 7',
      'flowgate_room_outflow_target_per_min{rid="room-a"} 600',
      'flowgate_room_outflow_effective_per_min{rid="room-a"} 590.5',
      'flowgate_room_noshow_ratio{rid="room-a"} 0.25',
      'flowgate_controller_tick_lag_seconds{rid="room-a"} 1.5',
      'flowgate_controller_leading{rid="room-a"} 1',
      'flowgate_controller_lease_changes_total{rid="room-a"} 3',
      "flowgate_checkpoint_failures_total 0",
      'flowgate_redis_command_duration_seconds_count{instance="default",script="tick"} 1',
      'flowgate_redis_command_duration_seconds_bucket{instance="default",script="tick",le="+Inf"} 1',
      'flowgate_redis_errors_total{instance="second",script="tick"} 1',
      "flowgate_controller_rooms_led 1",
      "flowgate_controller_ticks_total 1",
    ])
      expect(text.split("\n")).toContain(line);
    expect(text).toContain("# TYPE flowgate_redis_command_duration_seconds histogram");
    expect(text).toContain("# TYPE flowgate_controller_lease_changes_total counter");
    // A follower renders no per-room gauges.
    m.updateRoom("room-a", { leading: false });
    expect(m.render()).not.toContain('flowgate_room_theta{rid="room-a"}');
  });
});
