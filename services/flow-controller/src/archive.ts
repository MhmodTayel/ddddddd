import { itemKey } from "@flowgate/redis-scripts";
import type { Redis } from "ioredis";
import type pg from "pg";

const BATCH = 500;

interface ArchiveRow {
  qid: string;
  k: string;
  enq: string;
  status: string;
  redirects: number;
  idh: string;
  iph: string;
}

/** `qid` out of `flowgate:{rid}:q:<qid>` (qids never contain `:` before the prefix ends). */
const qidOf = (rid: string, key: string): string => key.slice(itemKey(rid, "").length);

async function insertBatch(pool: Pick<pg.Pool, "query">, rid: string, rows: ArchiveRow[]) {
  if (rows.length === 0) return;
  await pool.query(
    `INSERT INTO queue_item_archive (room_id, qid, k, enq_at, redeemed_at, status, redirects, idh, iph)
     SELECT $1, v.qid, v.k::bigint, to_timestamp(v.enq::bigint / 1000.0), o.at, v.status, v.redirects,
            NULLIF(v.idh, ''), NULLIF(v.iph, '')
       FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::int[], $7::text[], $8::text[])
            AS v(qid, k, enq, status, redirects, idh, iph)
       LEFT JOIN queue_item_outcome o
              ON o.room_id = $1 AND o.qid = v.qid AND o.status = 'redeemed'
     ON CONFLICT DO NOTHING`,
    [
      rid,
      rows.map((r) => r.qid),
      rows.map((r) => r.k),
      rows.map((r) => r.enq),
      rows.map((r) => r.status),
      rows.map((r) => r.redirects),
      rows.map((r) => r.idh),
      rows.map((r) => r.iph),
    ],
  );
}

/**
 * Copies every `q:*` item of an ended room into `queue_item_archive` (doc 40 §2; runbook F17): SCAN in
 * batches, HGETALL per batch in one pipeline, INSERT … ON CONFLICT DO NOTHING (so a re-run after a
 * crash or leader change is harmless). `redeemed_at` comes from the room's `queue_item_outcome` rows.
 * Items that expired from Redis before the archive ran are lost (item TTL must exceed the grace period).
 */
export async function archiveRoomItems(
  pool: Pick<pg.Pool, "query">,
  redis: Redis,
  rid: string,
): Promise<number> {
  let cursor = "0";
  let total = 0;
  do {
    const [next, keys] = await redis.scan(cursor, "MATCH", itemKey(rid, "*"), "COUNT", BATCH);
    cursor = next;
    if (keys.length === 0) continue;
    const p = redis.pipeline();
    for (const key of keys) p.hgetall(key);
    const res = (await p.exec()) ?? [];
    const rows: ArchiveRow[] = [];
    keys.forEach((key, i) => {
      const h = (res[i]?.[1] ?? {}) as Record<string, string>;
      if (!h.k || !h.enqAt) return;
      rows.push({
        qid: qidOf(rid, key),
        k: h.k,
        enq: h.enqAt,
        status: h.status ?? "waiting",
        redirects: Number(h.redirects ?? 0) || 0,
        idh: h.idh ?? "",
        iph: h.iph ?? "",
      });
    });
    await insertBatch(pool, rid, rows);
    total += rows.length;
  } while (cursor !== "0");
  return total;
}
