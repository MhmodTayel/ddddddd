import type { RoomLive, RoomStatsPoint } from "@flowgate/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { controllerHealth, deriveKpis, formatDuration, sparklinePath } from "./live.ts";
import { startPoller } from "./poller.ts";

const live = (o: Partial<RoomLive> = {}): RoomLive => ({
  rid: "r",
  redisInstance: "default",
  statePublished: true,
  phase: "queue",
  theta: 0,
  cohortN: 1000,
  admittedCohort: 250,
  admittedSeq: 0,
  seq: 40,
  waiting: 790,
  redeemed: 240,
  cancelled: 5,
  bucketTokens: 60,
  bucketCap: 100,
  rateTargetPerMin: 100,
  controller: { holder: "c1", epoch: 1 },
  lastTickAt: 1,
  tickAgeMs: 500,
  t0At: 1,
  ...o,
});

describe("controllerHealth", () => {
  it("grades the tick age against the tick interval", () => {
    expect(controllerHealth(live(), 1000)).toBe("ok");
    expect(controllerHealth(live({ tickAgeMs: 5000 }), 1000)).toBe("slow");
    expect(controllerHealth(live({ tickAgeMs: 20000 }), 1000)).toBe("stale");
    expect(controllerHealth(live({ controller: null, tickAgeMs: null }), 1000)).toBe("none");
  });
});

describe("deriveKpis", () => {
  it("derives θ progress, bucket and ETA", () => {
    const stats = [{ outflowEff: 95 }, { outflowEff: null }] as RoomStatsPoint[];
    const k = deriveKpis(live(), stats);
    expect(k.thetaPct).toBe(25);
    expect(k.bucketPct).toBe(60);
    expect(k.admittedPerMin).toBe(95);
    expect(k.cohortWaiting).toBe(750);
    expect(k.fifoWaiting).toBe(40);
    expect(k.clearedInMin).toBeCloseTo(790 / 95);
  });
  it("handles an empty room", () => {
    const k = deriveKpis(
      live({ cohortN: 0, admittedCohort: 0, rateTargetPerMin: 0, bucketCap: 0 }),
      [],
    );
    expect(k.thetaPct).toBe(0);
    expect(k.clearedInMin).toBeNull();
  });
});

describe("format helpers", () => {
  it("formats durations", () => {
    expect(formatDuration(23.9833)).toBe("23:59");
    expect(formatDuration(75)).toBe("1:15:00");
    expect(formatDuration(null)).toBe("—");
  });
  it("builds sparkline paths", () => {
    expect(sparklinePath([1], 10, 10)).toBeNull();
    const p = sparklinePath([1, 2, 3, null, 2], 100, 20);
    expect(p?.line.startsWith("M0.0")).toBe(true);
    expect(p?.area.endsWith("Z")).toBe(true);
  });
});

describe("startPoller", () => {
  afterEach(() => vi.useRealTimers());
  it("polls without overlapping and stops", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const p = startPoller(async () => {
      calls++;
    }, 2000);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(4100);
    expect(calls).toBe(3);
    p.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toBe(3);
  });
  it("keeps polling after an error", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const p = startPoller(async () => {
      calls++;
      throw new Error("x");
    }, 1000);
    await vi.advanceTimersByTimeAsync(2500);
    expect(calls).toBe(3);
    p.stop();
  });
});
