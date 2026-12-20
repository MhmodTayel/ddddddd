import { FIFO_BASE, type VisitorNotifyEvent } from "@flowgate/protocol";
import { notifyPop, type RoomStateSnapshot, roomKeys } from "@flowgate/redis-scripts";
import type { Redis } from "ioredis";
import { envelope, eventId, type OutboxEvent } from "./events.ts";

/** What the sweep needs from the last tick: the state snapshot and the `seq` counter. */
export interface NotifyView {
  state: RoomStateSnapshot;
  seq: number;
}

const quantileKey = (positionsAdmitted: number, cohortN: number): number =>
  cohortN > 0 ? Math.min(FIFO_BASE - 1, Math.floor((positionsAdmitted / cohortN) * FIFO_BASE)) : 0;

const cohortIntact = (s: RoomStateSnapshot) => s.raw.cohortQuantile !== "1";

/**
 * The key-space bound `horizon` such that everybody with `k ≤ horizon` is within `leadSec` of outflow
 * of being eligible: `n = leadSec × perMin / 60` positions beyond the current admission point.
 * Cohort part: the real score at rank `admittedCohort + n` while the cohort is intact, the quantile
 * (as tick.lua, review #105) otherwise. FIFO part: `FIFO_BASE + admittedSeq + (n − cohort remaining)`.
 * Never below θ.
 */
export async function computeHorizon(
  s: RoomStateSnapshot,
  perMin: number,
  leadSec: number,
  scoreAtRank: (zeroBasedRank: number) => Promise<number | null>,
): Promise<number> {
  const n = Math.max(0, Math.floor((leadSec * perMin) / 60));
  const cohortLeft = Math.max(0, s.cohortN - s.admittedCohort);
  let horizon: number;
  if (n < cohortLeft) {
    const r = s.admittedCohort + n; // positions admitted after n more advances
    if (n === 0) horizon = s.theta;
    else if (cohortIntact(s)) horizon = (await scoreAtRank(r - 1)) ?? quantileKey(r, s.cohortN);
    else horizon = quantileKey(r, s.cohortN);
  } else {
    horizon = FIFO_BASE + s.admittedSeq + (n - cohortLeft);
    if (cohortLeft === 0 && s.admittedSeq === 0 && n === 0) horizon = s.theta;
  }
  return Math.max(s.theta, horizon);
}

/** Estimated seconds until `k` becomes eligible (0 when it already is). */
export function etaSeconds(
  s: RoomStateSnapshot,
  k: number,
  perMin: number,
  rank: number | null,
): number {
  if (k <= s.theta || perMin <= 0) return 0;
  let ahead: number;
  if (k >= FIFO_BASE) {
    ahead = Math.max(0, s.cohortN - s.admittedCohort) + (k - FIFO_BASE - s.admittedSeq);
  } else if (rank !== null) {
    ahead = rank + 1 - s.admittedCohort;
  } else {
    ahead = Math.ceil((k / FIFO_BASE) * s.cohortN) - s.admittedCohort;
  }
  return Math.max(0, Math.ceil((Math.max(0, ahead) / perMin) * 60));
}

export function resumeUrl(base: string, rid: string): string {
  if (base.includes("{rid}")) return base.replaceAll("{rid}", encodeURIComponent(rid));
  return `${base.replace(/\/+$/, "")}/r/${encodeURIComponent(rid)}`;
}

export interface SweepInput {
  redis: Redis;
  rid: string;
  view: NotifyView;
  perMin: number;
  leadSec: number;
  queuePageUrl: string;
  tazkartiEventId: string | null;
  nowMs: number;
  /** Per-sweep pop limit (≤ 500). */
  max?: number;
}

/**
 * One notification sweep: compute the horizon, pop the opt-ins inside it (`notify-pop.lua`) and build one
 * `flowgate.visitor.notify` event per visitor with a user id. Loops while a pop returns a full batch.
 */
export async function sweepNotify(
  i: SweepInput,
): Promise<{ events: OutboxEvent[]; popped: number }> {
  const keys = roomKeys(i.rid);
  const s = i.view.state;
  const horizon = await computeHorizon(s, i.perMin, i.leadSec, async (rank) => {
    const r = await i.redis.zrange(keys.cohort, rank, rank, "WITHSCORES");
    return r[1] === undefined ? null : Number(r[1]);
  });
  const max = Math.min(500, i.max ?? 500);
  const popped = await notifyPop(i.redis, { rid: i.rid, horizon, max });
  const out: OutboxEvent[] = [];
  const intact = cohortIntact(s);
  const ranks: (number | null)[] = intact
    ? await Promise.all(
        popped.map(async (p) =>
          p.k < FIFO_BASE && p.k > s.theta ? await i.redis.zrank(keys.cohort, p.qid) : null,
        ),
      )
    : popped.map(() => null);
  popped.forEach((p, idx) => {
    if (!p.uid) return;
    const kind = p.k <= s.theta ? "eligible" : "turn_near";
    const data: VisitorNotifyEvent["data"] = {
      roomId: i.rid,
      tazkartiEventId: i.tazkartiEventId,
      userId: p.uid,
      kind,
      etaSec: etaSeconds(s, p.k, i.perMin, ranks[idx] ?? null),
      resumeUrl: resumeUrl(i.queuePageUrl, i.rid),
    };
    out.push({
      routingKey: "flowgate.visitor.notify",
      envelope: envelope(
        eventId(`notify|${i.rid}|${p.qid}`),
        "flowgate.visitor.notify",
        i.nowMs,
        data,
      ),
    });
  });
  return { events: out, popped: popped.length };
}
