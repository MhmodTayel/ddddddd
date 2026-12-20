import type { RoomReport, RoomStatsMinute } from "@flowgate/protocol";

export interface ReportPoint {
  /** ISO start of the (possibly merged) bucket. */
  at: string;
  /** Minutes merged into this point (1 when not downsampled). */
  minutes: number;
  target: number;
  effective: number;
  queueSize: number;
}

export interface ReportChartData {
  points: ReportPoint[];
  /** Largest outflow value (target or effective), 0 when empty. */
  maxOutflow: number;
  maxQueue: number;
  /** Merged minutes per point (1 = every minute shown). */
  bucket: number;
}

export const MAX_CHART_POINTS = 240;

const avg = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / (xs.length || 1);

/**
 * Chart series from per-minute rows: sorted by time, and merged into equal groups of minutes so
 * that at most `max` points remain (outflow = mean of the group, queue size = the group's last
 * value, as it is a gauge at the end of each minute).
 */
export function buildReportChart(
  minutes: readonly RoomStatsMinute[],
  max = MAX_CHART_POINTS,
): ReportChartData {
  const rows = [...minutes].sort((a, b) => Date.parse(a.minute) - Date.parse(b.minute));
  const bucket = Math.max(1, Math.ceil(rows.length / max));
  const points: ReportPoint[] = [];
  for (let i = 0; i < rows.length; i += bucket) {
    const g = rows.slice(i, i + bucket);
    const last = g[g.length - 1] as RoomStatsMinute;
    points.push({
      at: (g[0] as RoomStatsMinute).minute,
      minutes: g.length,
      target: avg(g.map((r) => r.outflowTargetPerMin)),
      effective: avg(g.map((r) => r.outflowEffectivePerMin)),
      queueSize: last.queueSize,
    });
  }
  return {
    points,
    maxOutflow: Math.max(0, ...points.flatMap((p) => [p.target, p.effective])),
    maxQueue: Math.max(0, ...points.map((p) => p.queueSize)),
    bucket,
  };
}

/** Polyline path through `values` mapped into a `w × h` box with the given max (0 → flat). */
export function linePath(
  values: readonly number[],
  w: number,
  h: number,
  max: number,
  step = false,
): string {
  if (values.length === 0) return "";
  const x = (i: number) => (values.length === 1 ? w / 2 : (i / (values.length - 1)) * w);
  const y = (v: number) => h - (max > 0 ? Math.min(1, v / max) * h : 0);
  let d = "";
  values.forEach((v, i) => {
    const px = x(i).toFixed(1);
    const py = y(v).toFixed(1);
    if (i === 0) d += `M${px} ${py}`;
    else if (step) d += `H${px}V${py}`;
    else d += `L${px} ${py}`;
  });
  return d;
}

/** "2 min 14 s" style duration; `null` = no data. */
export function formatWait(sec: number | null, units: { s: string; m: string; h: string }): string {
  if (sec === null) return "—";
  const s = Math.round(sec);
  if (s < 60) return `${s} ${units.s}`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 ? `${m} ${units.m} ${s % 60} ${units.s}` : `${m} ${units.m}`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h} ${units.h} ${m % 60} ${units.m}` : `${h} ${units.h}`;
}

/** True when the report has nothing to chart or total. */
export const reportIsEmpty = (r: RoomReport): boolean =>
  r.minutes.length === 0 && r.totals.enqueued === 0;
