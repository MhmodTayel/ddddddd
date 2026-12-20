import type { AbuseReason, AbuseReport } from "@flowgate/protocol";

/** Stacking order, bottom to top. Colours are the categorical slots 1..5 (`--abuse-N` in app.css). */
export const ABUSE_REASONS: readonly AbuseReason[] = [
  "rule_blocked",
  "pow_failed",
  "captcha_failed",
  "rate_limited",
  "challenge_reuse",
];

export type AbuseHours = 1 | 6 | 24;
export const ABUSE_RANGES: readonly AbuseHours[] = [1, 6, 24];

/** Bucket width keeping every range at <= 96 bars. */
export const bucketMinutes = (h: AbuseHours): number => (h === 1 ? 1 : h === 6 ? 5 : 15);

const MIN = 60_000;

/** `[from, to]` ISO strings ending at the current minute. */
export function abuseRange(hours: AbuseHours, nowMs: number): { from: string; to: string } {
  const to = Math.floor(nowMs / MIN) * MIN;
  return { from: new Date(to - hours * 60 * MIN).toISOString(), to: new Date(to).toISOString() };
}

export interface AbuseBucket {
  /** ISO start of the bucket. */
  start: string;
  counts: Record<AbuseReason, number>;
  total: number;
}

export interface AbuseChartData {
  buckets: AbuseBucket[];
  totals: Record<AbuseReason, number>;
  grand: number;
  /** Largest bucket total (0 when empty). */
  peak: number;
}

const zero = (): Record<AbuseReason, number> => ({
  pow_failed: 0,
  captcha_failed: 0,
  rule_blocked: 0,
  rate_limited: 0,
  challenge_reuse: 0,
});

/**
 * Folds per-minute counts into fixed-width buckets covering `[from, to)` (gaps become zeros, so
 * the x axis is continuous). Minutes outside the range and unknown reasons are ignored.
 */
export function buildAbuseChart(report: AbuseReport, hours: AbuseHours): AbuseChartData {
  const width = bucketMinutes(hours) * MIN;
  const from = Math.floor(Date.parse(report.from) / MIN) * MIN;
  const to = Date.parse(report.to);
  const n = Math.max(0, Math.ceil((to - from) / width));
  const buckets: AbuseBucket[] = Array.from({ length: n }, (_, i) => ({
    start: new Date(from + i * width).toISOString(),
    counts: zero(),
    total: 0,
  }));
  const totals = zero();
  for (const pt of report.series) {
    const ms = Date.parse(pt.minute);
    const b = buckets[Math.floor((ms - from) / width)];
    if (Number.isNaN(ms) || ms < from || ms >= from + n * width || !b) continue;
    for (const r of ABUSE_REASONS) {
      const c = pt.counts[r];
      if (typeof c === "number" && c > 0) {
        b.counts[r] += c;
        b.total += c;
        totals[r] += c;
      }
    }
  }
  const grand = ABUSE_REASONS.reduce((s, r) => s + totals[r], 0);
  return { buckets, totals, grand, peak: Math.max(0, ...buckets.map((b) => b.total)) };
}

/** A round axis maximum >= `max` (1, 2, 5 × 10^k); at least 4 so empty charts keep a scale. */
export function niceMax(max: number): number {
  if (max <= 4) return 4;
  const p = 10 ** Math.floor(Math.log10(max));
  for (const m of [1, 2, 5, 10]) if (m * p >= max) return m * p;
  return 10 * p;
}
