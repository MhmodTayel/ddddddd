import type { Redis } from "ioredis";
import { roomKeys } from "./keys.ts";

/** Structural subset of `pg.Pool` (this package has no pg dependency). */
export interface OutcomeDb {
  query(sql: string, values: unknown[]): Promise<unknown>;
}

export interface OutcomeEntry {
  /** Stream entry id (`ms-seq`). */
  id: string;
  qid: string;
  status: "redeemed" | "cancelled" | "completed" | "blocked";
  redirects: number;
  /** Redis TIME of the outcome (epoch ms). */
  at: number;
}

const STATUSES = new Set(["redeemed", "cancelled", "completed", "blocked"]);

/** Reads up to `count` oldest outcomes from `flowgate:{R}:outcomes` (malformed entries are skipped). */
export async function readOutcomes(
  redis: Redis,
  rid: string,
  count: number,
): Promise<{ entries: OutcomeEntry[]; ids: string[] }> {
  const raw = await redis.xrange(roomKeys(rid).outcomes, "-", "+", "COUNT", count);
  const entries: OutcomeEntry[] = [];
  const ids: string[] = [];
  for (const [id, flat] of raw) {
    ids.push(id);
    const f: Record<string, string> = {};
    for (let i = 0; i + 1 < flat.length; i += 2) f[flat[i] as string] = flat[i + 1] as string;
    if (!f.qid || !STATUSES.has(f.status ?? "")) continue;
    entries.push({
      id,
      qid: f.qid,
      status: f.status as OutcomeEntry["status"],
      redirects: Number(f.redirects ?? 0) || 0,
      at: Number(f.at ?? 0) || 0,
    });
  }
  return { entries, ids };
}

/**
 * Review H11: moves outcomes from the room's Redis stream into `queue_item_outcome`.
 * Inserts are idempotent (PRIMARY KEY (room_id, qid, status), ON CONFLICT DO NOTHING) and entries are
 * XDELed only after the insert succeeded, so a crash, a failover or two overlapping drainers just
 * re-insert the same rows. Returns the number of entries drained; call again while it equals `batch`.
 */
export async function drainOutcomes(
  redis: Redis,
  db: OutcomeDb,
  rid: string,
  batch = 500,
): Promise<number> {
  const { entries, ids } = await readOutcomes(redis, rid, batch);
  if (ids.length === 0) return 0;
  if (entries.length > 0) {
    await db.query(
      `INSERT INTO queue_item_outcome (room_id, qid, status, redirects, at)
       SELECT $1, * FROM unnest($2::text[], $3::text[], $4::int[], $5::timestamptz[])
       ON CONFLICT DO NOTHING`,
      [
        rid,
        entries.map((e) => e.qid),
        entries.map((e) => e.status),
        entries.map((e) => e.redirects),
        entries.map((e) => new Date(e.at).toISOString()),
      ],
    );
  }
  await redis.xdel(roomKeys(rid).outcomes, ...ids);
  return ids.length;
}
