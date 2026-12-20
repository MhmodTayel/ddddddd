import type { RoomLive, RoomStatsPoint } from "@flowgate/protocol";

export type ControllerHealth = "ok" | "slow" | "stale" | "none";

/** Controller health from the age of its last tick relative to the room's tick interval. */
export function controllerHealth(live: RoomLive, tickMs: number): ControllerHealth {
  if (!live.controller || live.tickAgeMs === null) return "none";
  if (live.tickAgeMs <= tickMs * 3) return "ok";
  if (live.tickAgeMs <= tickMs * 10) return "slow";
  return "stale";
}

const pct = (n: number, d: number) => (d > 0 ? Math.max(0, Math.min(100, (n / d) * 100)) : 0);

export interface LiveKpis {
  waiting: number;
  cohortWaiting: number;
  fifoWaiting: number;
  admittedPerMin: number;
  targetPerMin: number;
  /** Cohort admitted so far, 0..100 (θ progress through the draw). */
  thetaPct: number;
  bucketPct: number;
  noShowPct: number;
  /** Minutes until the queue is empty at the current outflow, null when not moving. */
  clearedInMin: number | null;
}

export function deriveKpis(live: RoomLive, stats: RoomStatsPoint[]): LiveKpis {
  const last = [...stats].reverse().find((s) => s.outflowEff !== null);
  const admittedPerMin = last?.outflowEff ?? live.rateTargetPerMin;
  return {
    waiting: live.waiting,
    cohortWaiting: Math.max(0, live.cohortN - live.admittedCohort),
    fifoWaiting: Math.max(0, live.seq - live.admittedSeq),
    admittedPerMin,
    targetPerMin: live.rateTargetPerMin,
    thetaPct: pct(live.admittedCohort, live.cohortN),
    bucketPct: pct(live.bucketTokens, live.bucketCap),
    noShowPct:
      live.admittedCohort > 0 ? Math.max(0, 100 - pct(live.redeemed, live.admittedCohort)) : 0,
    clearedInMin: admittedPerMin > 0 ? live.waiting / admittedPerMin : null,
  };
}

/** `23:59` style duration from minutes. */
export function formatDuration(min: number | null): string {
  if (min === null || !Number.isFinite(min)) return "—";
  const total = Math.round(min * 60);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const p = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${p(m)}:${p(s)}` : `${p(m)}:${p(s)}`;
}

/** SVG path for a sparkline in a `w × h` box. Returns `line` and the closed `area`. */
export function sparklinePath(
  values: (number | null)[],
  w: number,
  h: number,
  pad = 2,
): { line: string; area: string } | null {
  const pts = values.filter((v): v is number => v !== null && Number.isFinite(v));
  if (pts.length < 2) return null;
  const min = Math.min(...pts);
  const max = Math.max(...pts);
  const span = max - min || 1;
  const xs = (i: number) => (i / (pts.length - 1)) * w;
  const ys = (v: number) => h - pad - ((v - min) / span) * (h - pad * 2);
  const line = pts
    .map((v, i) => `${i === 0 ? "M" : "L"}${xs(i).toFixed(1)} ${ys(v).toFixed(1)}`)
    .join(" ");
  return { line, area: `${line} L${w} ${h} L0 ${h} Z` };
}
