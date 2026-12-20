import type { AbuseReport } from "@flowgate/protocol";
import { describe, expect, it } from "vitest";
import { abuseRange, bucketMinutes, buildAbuseChart, niceMax } from "./abuse.ts";

const T0 = Date.parse("2027-01-01T10:00:00Z");
const min = (n: number) => new Date(T0 + n * 60_000).toISOString();

const report = (series: AbuseReport["series"], minutes = 60): AbuseReport => ({
  rid: "r",
  from: min(0),
  to: min(minutes),
  series,
  topPrefixes: [],
});

describe("abuseRange", () => {
  it("ends at the current minute and spans the requested hours", () => {
    const r = abuseRange(6, T0 + 37_500);
    expect(r.to).toBe(min(0));
    expect(Date.parse(r.to) - Date.parse(r.from)).toBe(6 * 3600_000);
  });
});

describe("buildAbuseChart", () => {
  it("fills gaps with zero buckets (1 minute buckets for 1 h)", () => {
    const c = buildAbuseChart(report([{ minute: min(3), counts: { pow_failed: 4 } }]), 1);
    expect(c.buckets).toHaveLength(60);
    expect(c.buckets[3]?.counts.pow_failed).toBe(4);
    expect(c.buckets[4]?.total).toBe(0);
    expect(c.grand).toBe(4);
    expect(c.peak).toBe(4);
  });
  it("sums minutes into wider buckets for 6 h and 24 h", () => {
    const series: AbuseReport["series"] = [
      { minute: min(0), counts: { rule_blocked: 1, rate_limited: 2 } },
      { minute: min(4), counts: { rule_blocked: 3 } },
      { minute: min(5), counts: { captcha_failed: 7 } },
    ];
    const c6 = buildAbuseChart(report(series, 360), 6);
    expect(bucketMinutes(6)).toBe(5);
    expect(c6.buckets).toHaveLength(72);
    expect(c6.buckets[0]?.counts).toMatchObject({ rule_blocked: 4, rate_limited: 2 });
    expect(c6.buckets[0]?.total).toBe(6);
    expect(c6.buckets[1]?.counts.captcha_failed).toBe(7);
    expect(c6.totals).toMatchObject({ rule_blocked: 4, rate_limited: 2, captcha_failed: 7 });
    const c24 = buildAbuseChart(report(series, 1440), 24);
    expect(c24.buckets).toHaveLength(96);
    expect(c24.buckets[0]?.total).toBe(13);
    expect(c24.grand).toBe(13);
  });
  it("ignores minutes outside the range, bad numbers and an empty series", () => {
    const c = buildAbuseChart(
      report([
        { minute: min(-5), counts: { pow_failed: 9 } },
        { minute: min(60), counts: { pow_failed: 9 } },
        { minute: "nope", counts: { pow_failed: 9 } },
        { minute: min(1), counts: { pow_failed: -3, rate_limited: 0 } },
      ]),
      1,
    );
    expect(c.grand).toBe(0);
    expect(c.peak).toBe(0);
    expect(buildAbuseChart(report([]), 1).buckets).toHaveLength(60);
  });
});

describe("niceMax", () => {
  it("rounds up to 1/2/5 × 10^k with a floor of 4", () => {
    expect([0, 3, 4, 5, 11, 23, 51, 101, 999].map(niceMax)).toEqual([
      4, 4, 4, 5, 20, 50, 100, 200, 1000,
    ]);
  });
});
