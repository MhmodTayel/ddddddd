import { Readable } from "node:stream";
import type { BackendHealth, RoomReport, RoomStatsMinute } from "@flowgate/protocol";
import { Inject, Injectable } from "@nestjs/common";
import type { Pool } from "pg";
import type { AdminConfig } from "../config.ts";
import { AdminError, issue, validationFailed } from "../errors.ts";
import { CONFIG, POOL } from "../tokens.ts";
import { csvRow } from "./csv.ts";

// biome-ignore lint/suspicious/noExplicitAny: raw pg row
type Raw = Record<string, any>;

const MAX_REPORT_MINUTES = 10_080; // one week of minute rows
const CSV_PAGE = 1000;
export const CSV_COLUMNS = [
  "roomId",
  "minute",
  "enqueued",
  "redeemed",
  "cancelled",
  "completed",
  "rejectedPow",
  "rejectedCaptcha",
  "rejectedRule",
  "queueSize",
  "theta",
  "outflowTargetPerMin",
  "outflowEffectivePerMin",
  "redeemThrottled",
  "waitP50Sec",
  "waitP95Sec",
] as const satisfies readonly (keyof RoomStatsMinute)[];

const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

export function rowToMinute(r: Raw): RoomStatsMinute {
  return {
    roomId: r.room_id,
    minute: (r.minute as Date).toISOString(),
    enqueued: r.enqueued,
    redeemed: r.redeemed,
    cancelled: r.cancelled,
    completed: r.completed,
    rejectedPow: r.rejected_pow,
    rejectedCaptcha: r.rejected_captcha,
    rejectedRule: r.rejected_rule,
    queueSize: r.queue_size ?? 0,
    theta: Number(r.theta ?? 0),
    outflowTargetPerMin: r.outflow_target ?? 0,
    outflowEffectivePerMin: Number(r.outflow_eff ?? 0),
    redeemThrottled: r.redeem_throttled,
    waitP50Sec: numOrNull(r.wait_p50_s),
    waitP95Sec: numOrNull(r.wait_p95_s),
  };
}

/** Weighted percentile of `(value, weight)` pairs (weights > 0). */
export function weightedPercentile(pairs: [number, number][], q: number): number | null {
  const items = pairs.filter(([, w]) => w > 0).sort((a, b) => a[0] - b[0]);
  const total = items.reduce((t, [, w]) => t + w, 0);
  if (total === 0) return null;
  let acc = 0;
  for (const [v, w] of items) {
    acc += w;
    if (acc >= q * total) return v;
  }
  return items[items.length - 1]?.[0] ?? null;
}

@Injectable()
export class ReportsService {
  constructor(
    @Inject(POOL) private readonly pool: Pool,
    @Inject(CONFIG) private readonly cfg: AdminConfig,
  ) {}

  private async assertRoom(rid: string): Promise<void> {
    const { rows } = await this.pool.query("SELECT 1 FROM room WHERE id = $1 AND tenant_id = $2", [
      rid,
      this.cfg.tenantId,
    ]);
    if (!rows[0]) throw new AdminError("NOT_FOUND", `room ${rid} not found`);
  }

  private range(from?: string, to?: string): { from: Date | null; to: Date | null } {
    const f = from ? Date.parse(from) : null;
    const t = to ? Date.parse(to) : null;
    if (Number.isNaN(f) || Number.isNaN(t))
      throw validationFailed([issue("from", "invalid", "from/to must be ISO-8601")]);
    if (f !== null && t !== null && f > t)
      throw validationFailed([issue("from", "order", "from must be before to")]);
    return { from: f === null ? null : new Date(f), to: t === null ? null : new Date(t) };
  }

  async report(rid: string, fromQ?: string, toQ?: string): Promise<RoomReport> {
    await this.assertRoom(rid);
    const { from, to } = this.range(fromQ, toQ);
    const args = [rid, from, to];
    const where =
      "room_id = $1 AND ($2::timestamptz IS NULL OR minute >= $2) AND ($3::timestamptz IS NULL OR minute <= $3)";
    const [tot, mins] = await Promise.all([
      this.pool.query(
        `SELECT coalesce(sum(enqueued),0)::bigint AS enqueued, coalesce(sum(redeemed),0)::bigint AS redeemed,
                coalesce(sum(cancelled),0)::bigint AS cancelled, coalesce(sum(completed),0)::bigint AS completed,
                coalesce(sum(rejected_pow + rejected_captcha + rejected_rule),0)::bigint AS rejected,
                coalesce(max(queue_size),0)::int AS peak
           FROM room_stats_minute WHERE ${where}`,
        args,
      ),
      this.pool.query(
        `SELECT * FROM room_stats_minute WHERE ${where} ORDER BY minute LIMIT ${MAX_REPORT_MINUTES}`,
        args,
      ),
    ]);
    const t = tot.rows[0];
    const minutes = mins.rows.map(rowToMinute);
    return {
      rid,
      from: from ? from.toISOString() : null,
      to: to ? to.toISOString() : null,
      totals: {
        enqueued: Number(t.enqueued),
        redeemed: Number(t.redeemed),
        cancelled: Number(t.cancelled),
        completed: Number(t.completed),
        rejected: Number(t.rejected),
        peakQueueSize: t.peak,
      },
      waitSec: (await this.waitFromArchive(rid, from, to)) ?? this.waitFromMinutes(minutes),
      minutes,
    };
  }

  /** Exact wait statistics from `queue_item_archive` (redeemed visitors); null when it has none. */
  private async waitFromArchive(
    rid: string,
    from: Date | null,
    to: Date | null,
  ): Promise<RoomReport["waitSec"] | null> {
    const { rows } = await this.pool.query(
      `SELECT count(*)::int AS n,
              percentile_disc(0.5) WITHIN GROUP (ORDER BY w)::int AS p50,
              percentile_disc(0.95) WITHIN GROUP (ORDER BY w)::int AS p95,
              max(w)::int AS max
         FROM (SELECT extract(epoch FROM redeemed_at - enq_at) AS w FROM queue_item_archive
                WHERE room_id = $1 AND redeemed_at IS NOT NULL
                  AND ($2::timestamptz IS NULL OR enq_at >= $2)
                  AND ($3::timestamptz IS NULL OR enq_at <= $3)) q`,
      [rid, from, to],
    );
    const r = rows[0];
    return r.n > 0 ? { p50: r.p50, p95: r.p95, max: r.max } : null;
  }

  /**
   * Without an archive: combine the per-minute percentiles, weighted by that minute's redeemed
   * count. An approximation: `max` is the largest per-minute p95 (a lower bound of the true max).
   */
  private waitFromMinutes(minutes: RoomStatsMinute[]): RoomReport["waitSec"] {
    const p50: [number, number][] = [];
    const p95: [number, number][] = [];
    for (const m of minutes) {
      if (m.waitP50Sec !== null) p50.push([m.waitP50Sec, m.redeemed]);
      if (m.waitP95Sec !== null) p95.push([m.waitP95Sec, m.redeemed]);
    }
    return {
      p50: weightedPercentile(p50, 0.5),
      p95: weightedPercentile(p95, 0.95),
      max: p95.length > 0 ? Math.max(...p95.map(([v]) => v)) : null,
    };
  }

  /** Streams `room_stats_minute` rows as RFC 4180 CSV (keyset pages; header always sent). */
  async csv(
    rid: string,
    fromQ?: string,
    toQ?: string,
  ): Promise<{ stream: Readable; filename: string }> {
    await this.assertRoom(rid);
    const { from, to } = this.range(fromQ, toQ);
    const pool = this.pool;
    async function* rows(): AsyncGenerator<string> {
      yield csvRow([...CSV_COLUMNS]);
      let after: Date | null = null;
      for (;;) {
        const { rows: page } = await pool.query(
          `SELECT * FROM room_stats_minute
            WHERE room_id = $1 AND ($2::timestamptz IS NULL OR minute >= $2)
              AND ($3::timestamptz IS NULL OR minute <= $3) AND ($4::timestamptz IS NULL OR minute > $4)
            ORDER BY minute LIMIT ${CSV_PAGE}`,
          [rid, from, to, after],
        );
        let chunk = "";
        for (const r of page) chunk += csvRow(CSV_COLUMNS.map((c) => rowToMinute(r)[c]));
        if (chunk) yield chunk;
        if (page.length < CSV_PAGE) return;
        after = page[page.length - 1].minute as Date;
      }
    }
    return { stream: Readable.from(rows()), filename: `${rid}-report.csv` };
  }

  async backendHealth(): Promise<BackendHealth[]> {
    const [health, rooms] = await Promise.all([
      this.pool.query(
        "SELECT backend, p95_ms, error_rate, at FROM backend_health ORDER BY backend",
      ),
      this.pool.query(
        `SELECT dynamic_outflow->>'backend' AS backend, array_agg(id ORDER BY id) AS ids
           FROM room WHERE tenant_id = $1 AND dynamic_outflow IS NOT NULL GROUP BY 1`,
        [this.cfg.tenantId],
      ),
    ]);
    const byBackend = new Map<string, string[]>(rooms.rows.map((r) => [r.backend, r.ids]));
    return health.rows.map((h) => ({
      backend: h.backend,
      p95Ms: h.p95_ms,
      errorRate: h.error_rate,
      at: (h.at as Date).toISOString(),
      roomIds: byBackend.get(h.backend) ?? [],
    }));
  }
}
