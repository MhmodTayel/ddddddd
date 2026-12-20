import type { EventEnvelope, RoomStatsMinute } from "@flowgate/protocol";
import { itemKey } from "@flowgate/redis-scripts";
import type { Redis } from "ioredis";
import type pg from "pg";
import { envelope, eventId, type OutboxEvent } from "./events.ts";

export const MINUTE_MS = 60_000;
export const minuteOf = (ms: number, lengthMs = MINUTE_MS): number =>
  Math.floor(ms / lengthMs) * lengthMs;

/** Gauges captured by the last tick inside the minute being closed. */
export interface MinuteGauges {
  queueSize: number;
  theta: number;
  outflowTargetPerMin: number;
  outflowEffectivePerMin: number;
}

export function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[i] as number;
}

const MAX_WAIT_SAMPLES = 5000;

/**
 * Waits (seconds) of the visitors redeemed in `[fromMs, toMs)`: the `queue_item_outcome` redeem time
 * minus the item's `enqAt` in Redis. Items that already expired from Redis are skipped.
 */
export async function redeemWaits(
  pool: Pick<pg.Pool, "query">,
  redis: Redis,
  rid: string,
  fromMs: number,
  toMs: number,
): Promise<number[]> {
  const { rows } = await pool.query<{ qid: string; at_ms: string }>(
    `SELECT qid, (EXTRACT(EPOCH FROM at) * 1000)::bigint AS at_ms FROM queue_item_outcome
      WHERE room_id = $1 AND status = 'redeemed' AND at >= $2 AND at < $3
      ORDER BY at LIMIT ${MAX_WAIT_SAMPLES}`,
    [rid, new Date(fromMs).toISOString(), new Date(toMs).toISOString()],
  );
  if (rows.length === 0) return [];
  const p = redis.pipeline();
  for (const r of rows) p.hget(itemKey(rid, r.qid), "enqAt");
  const res = (await p.exec()) ?? [];
  const waits: number[] = [];
  rows.forEach((r, i) => {
    const enq = Number(res[i]?.[1]);
    if (Number.isFinite(enq) && enq > 0) waits.push(Math.max(0, (Number(r.at_ms) - enq) / 1000));
  });
  return waits.sort((a, b) => a - b);
}

export interface CloseMinuteInput {
  pool: pg.Pool;
  redis: Redis;
  rid: string;
  minuteMs: number;
  /** Length of a "minute" (60000; only tests shrink it). */
  lengthMs?: number;
  /** `ZCARD cohort + seq` read when the minute closed. */
  totalEnqueued: number;
  gauges: MinuteGauges;
}

/**
 * Writes `room_stats_minute` for one closed minute (UPSERT, so a re-run after a leader change just
 * rewrites the same row) and returns the matching `flowgate.room.stats.minute` outbox event.
 *
 * - redeemed/cancelled/completed: counted from `queue_item_outcome.at` inside the minute: exact and idempotent.
 * - enqueued: `totalEnqueued − Σ enqueued of earlier rows` (ZCARD cohort + seq is cumulative since the room
 *   was created), so a new leader continues from PostgreSQL rather than from its own memory. The first row
 *   of a room therefore carries its whole history (all of it for a room led from creation). Cohort members removed after
 *   enqueue (complete.lua) make the total dip: the delta is floored at 0 and the dip is netted out by later minutes.
 * - wait p50/p95: outcome redeem time − item `enqAt`; null when nobody was redeemed (or all items expired).
 * - A minute with no activity and an empty queue writes nothing.
 * - rejected_*, redeem_throttled, inflow: written as 0 (no controller-side source; Front API metrics have them).
 */
export async function closeMinute(i: CloseMinuteInput): Promise<OutboxEvent | null> {
  const from = new Date(i.minuteMs).toISOString();
  const len = i.lengthMs ?? MINUTE_MS;
  const to = new Date(i.minuteMs + len).toISOString();
  const [{ rows: outcomes }, { rows: prior }] = await Promise.all([
    i.pool.query<{ status: string; n: string }>(
      `SELECT status, count(*) AS n FROM queue_item_outcome
        WHERE room_id = $1 AND at >= $2 AND at < $3 GROUP BY status`,
      [i.rid, from, to],
    ),
    i.pool.query<{ s: string }>(
      `SELECT COALESCE(sum(enqueued), 0) AS s FROM room_stats_minute
        WHERE room_id = $1 AND minute < $2`,
      [i.rid, from],
    ),
  ]);
  const count = (st: string) => Number(outcomes.find((o) => o.status === st)?.n ?? 0);
  const baseline = Number((prior[0] as { s: string }).s);
  const waits = await redeemWaits(i.pool, i.redis, i.rid, i.minuteMs, i.minuteMs + len);
  const row: RoomStatsMinute = {
    roomId: i.rid,
    minute: from,
    enqueued: Math.max(0, Math.round(i.totalEnqueued - baseline)),
    redeemed: count("redeemed"),
    cancelled: count("cancelled"),
    completed: count("completed"),
    rejectedPow: 0,
    rejectedCaptcha: 0,
    rejectedRule: 0,
    queueSize: Math.max(0, Math.round(i.gauges.queueSize)),
    theta: i.gauges.theta,
    outflowTargetPerMin: Math.round(i.gauges.outflowTargetPerMin),
    outflowEffectivePerMin: i.gauges.outflowEffectivePerMin,
    redeemThrottled: 0,
    waitP50Sec: roundOrNull(percentile(waits, 0.5)),
    waitP95Sec: roundOrNull(percentile(waits, 0.95)),
  };
  const idle = row.enqueued + row.redeemed + row.cancelled + row.completed + row.queueSize === 0;
  if (idle) return null; // nothing happened in this minute: no row
  await i.pool.query(
    `INSERT INTO room_stats_minute
       (room_id, minute, enqueued, redeemed, cancelled, completed, rejected_pow, rejected_captcha,
        rejected_rule, redeem_throttled, queue_size, theta, outflow_target, outflow_eff,
        wait_p50_s, wait_p95_s)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
     ON CONFLICT (room_id, minute) DO UPDATE SET
       enqueued = EXCLUDED.enqueued, redeemed = EXCLUDED.redeemed, cancelled = EXCLUDED.cancelled,
       completed = EXCLUDED.completed, queue_size = EXCLUDED.queue_size, theta = EXCLUDED.theta,
       outflow_target = EXCLUDED.outflow_target, outflow_eff = EXCLUDED.outflow_eff,
       wait_p50_s = EXCLUDED.wait_p50_s, wait_p95_s = EXCLUDED.wait_p95_s`,
    [
      row.roomId,
      row.minute,
      row.enqueued,
      row.redeemed,
      row.cancelled,
      row.completed,
      row.rejectedPow,
      row.rejectedCaptcha,
      row.rejectedRule,
      row.redeemThrottled,
      row.queueSize,
      row.theta,
      row.outflowTargetPerMin,
      row.outflowEffectivePerMin,
      row.waitP50Sec,
      row.waitP95Sec,
    ],
  );
  const env: EventEnvelope<"flowgate.room.stats.minute", RoomStatsMinute> = envelope(
    eventId(`stats|${i.rid}|${from}`),
    "flowgate.room.stats.minute",
    i.minuteMs + len,
    row,
  );
  return { routingKey: "flowgate.room.stats.minute", envelope: env };
}

const roundOrNull = (v: number | null) => (v === null ? null : Math.round(v));
