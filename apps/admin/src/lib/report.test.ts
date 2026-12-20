import type { RoomStatsMinute } from "@flowgate/protocol";
import { describe, expect, it } from "vitest";
import { buildReportChart, formatWait, linePath, reportIsEmpty } from "./report.ts";

const row = (i: number, over: Partial<RoomStatsMinute> = {}): RoomStatsMinute => ({
  roomId: "r",
  minute: new Date(Date.UTC(2027, 0, 1, 10, i)).toISOString(),
  enqueued: 0,
  redeemed: 0,
  cancelled: 0,
  completed: 0,
  rejectedPow: 0,
  rejectedCaptcha: 0,
  rejectedRule: 0,
  queueSize: i * 10,
  theta: 0,
  outflowTargetPerMin: 1000 + i,
  outflowEffectivePerMin: 900 + i,
  redeemThrottled: 0,
  waitP50Sec: null,
  waitP95Sec: null,
  ...over,
});

describe("buildReportChart", () => {
  it("is empty for no rows", () => {
    const c = buildReportChart([]);
    expect(c.points).toEqual([]);
    expect(c.maxOutflow).toBe(0);
    expect(c.maxQueue).toBe(0);
  });
  it("sorts by time and keeps every minute when under the limit", () => {
    const c = buildReportChart([row(2), row(0), row(1)]);
    expect(c.bucket).toBe(1);
    expect(c.points.map((p) => p.effective)).toEqual([900, 901, 902]);
    expect(c.maxOutflow).toBe(1002);
    expect(c.maxQueue).toBe(20);
  });
  it("merges minutes into at most `max` points: mean outflow, last queue size", () => {
    const rows = Array.from({ length: 100 }, (_, i) => row(i));
    const c = buildReportChart(rows, 30);
    expect(c.bucket).toBe(4);
    expect(c.points).toHaveLength(25);
    expect(c.points[0]).toMatchObject({
      minutes: 4,
      target: 1001.5,
      effective: 901.5,
      queueSize: 30,
    });
    expect(c.points[0]?.at).toBe(rows[0]?.minute);
  });
  it("handles a last partial group", () => {
    const c = buildReportChart(
      Array.from({ length: 7 }, (_, i) => row(i)),
      3,
    );
    expect(c.bucket).toBe(3);
    expect(c.points.map((p) => p.minutes)).toEqual([3, 3, 1]);
  });
  it("shows a target below the effective outflow when they differ (AIMD)", () => {
    const c = buildReportChart([
      row(0, { outflowTargetPerMin: 700, outflowEffectivePerMin: 1000 }),
    ]);
    expect(c.points[0]).toMatchObject({ target: 700, effective: 1000 });
  });
});

describe("linePath", () => {
  it("maps values into the box, y inverted", () => {
    expect(linePath([0, 50, 100], 200, 100, 100)).toBe("M0.0 100.0L100.0 50.0L200.0 0.0");
  });
  it("draws steps", () => {
    expect(linePath([10, 20], 100, 100, 100, true)).toBe("M0.0 90.0H100.0V80.0");
  });
  it("is flat for a zero max, centred for one point and empty for none", () => {
    expect(linePath([0, 0], 10, 10, 0)).toBe("M0.0 10.0L10.0 10.0");
    expect(linePath([5], 10, 10, 10)).toBe("M5.0 5.0");
    expect(linePath([], 10, 10, 10)).toBe("");
  });
  it("clamps above the max", () => {
    expect(linePath([500], 10, 10, 100)).toBe("M5.0 0.0");
  });
});

describe("formatWait", () => {
  const U = { s: "s", m: "min", h: "h" };
  it("formats seconds, minutes and hours", () => {
    expect(formatWait(null, U)).toBe("—");
    expect(formatWait(42, U)).toBe("42 s");
    expect(formatWait(60, U)).toBe("1 min");
    expect(formatWait(134, U)).toBe("2 min 14 s");
    expect(formatWait(3600, U)).toBe("1 h");
    expect(formatWait(5400, U)).toBe("1 h 30 min");
  });
});

describe("reportIsEmpty", () => {
  it("needs neither rows nor visitors", () => {
    const base = {
      rid: "r",
      from: null,
      to: null,
      waitSec: { p50: null, p95: null, max: null },
      totals: {
        enqueued: 0,
        redeemed: 0,
        cancelled: 0,
        completed: 0,
        rejected: 0,
        peakQueueSize: 0,
      },
    };
    expect(reportIsEmpty({ ...base, minutes: [] })).toBe(true);
    expect(reportIsEmpty({ ...base, minutes: [row(0)] })).toBe(false);
    expect(reportIsEmpty({ ...base, totals: { ...base.totals, enqueued: 5 }, minutes: [] })).toBe(
      false,
    );
  });
});
