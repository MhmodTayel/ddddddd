import { roomKeys } from "@flowgate/redis-scripts";
import type { Redis } from "ioredis";
import type { Db } from "./repos.ts";

/**
 * Invite hashes of a room live in the Redis set `invites` (doc 40 §1); `invite_entry.key_hash`
 * mirrors them. The data plane removes a hash when it consumes the invite, so a hash missing from
 * the set means "used". A member that is not a valid base64url hash marks the set as fully loaded:
 * if it is gone, the set was lost (or never loaded) and absence proves nothing.
 */
export const INVITES_LOADED = "!loaded";
export const INVITE_REDIS_BATCH = 1000;
const PAGE = 10_000;
/** Entries younger than this are never judged "used" (their SADD may still be in flight). */
const GRACE_SECONDS = 30;

export async function saddBatched(redis: Redis, key: string, hashes: string[]): Promise<void> {
  for (let i = 0; i < hashes.length; i += INVITE_REDIS_BATCH) {
    const pipe = redis.pipeline();
    pipe.sadd(key, ...hashes.slice(i, i + INVITE_REDIS_BATCH));
    await execOk(pipe);
  }
}

export async function sremBatched(redis: Redis, key: string, hashes: string[]): Promise<void> {
  for (let i = 0; i < hashes.length; i += INVITE_REDIS_BATCH) {
    const pipe = redis.pipeline();
    pipe.srem(key, ...hashes.slice(i, i + INVITE_REDIS_BATCH));
    await execOk(pipe);
  }
}

async function execOk(pipe: { exec: () => Promise<[Error | null, unknown][] | null> }) {
  const res = (await pipe.exec()) ?? [];
  const bad = res.find(([err]) => err);
  if (bad?.[0]) throw bad[0];
}

/** Active (not deleted) lists of the room. */
export async function countActiveInviteLists(db: Db, rid: string): Promise<number> {
  const { rows } = await db.query(
    "SELECT count(*)::int AS n FROM invite_list WHERE room_id = $1 AND deleted_at IS NULL",
    [rid],
  );
  return rows[0].n as number;
}

/** Distinct unused hashes of the room's active lists, one keyset page after `after`. */
async function unusedPage(db: Db, rid: string, after: string, guard: boolean): Promise<string[]> {
  const { rows } = await db.query(
    `SELECT DISTINCT e.key_hash FROM invite_entry e JOIN invite_list l ON l.id = e.list_id
      WHERE l.room_id = $1 AND l.deleted_at IS NULL AND e.used_at IS NULL AND e.key_hash > $2
        ${guard ? `AND e.created_at < now() - interval '${GRACE_SECONDS} seconds'` : ""}
      ORDER BY e.key_hash LIMIT ${PAGE}`,
    [rid, after],
  );
  return rows.map((r) => r.key_hash as string);
}

/**
 * Backfills `invite_entry.used_at` for invites the data plane consumed (absent from the Redis
 * set). No-op while the set is not known to be fully loaded. Returns the number of hashes marked.
 * Cheap when nothing was used: the set size equals the unused entry count.
 */
export async function backfillInviteUsed(db: Db, redis: Redis, rid: string): Promise<number> {
  const key = roomKeys(rid).invites;
  if (!(await redis.sismember(key, INVITES_LOADED))) return 0;
  const { rows } = await db.query(
    `SELECT count(DISTINCT e.key_hash)::int AS n FROM invite_entry e
       JOIN invite_list l ON l.id = e.list_id
      WHERE l.room_id = $1 AND l.deleted_at IS NULL AND e.used_at IS NULL`,
    [rid],
  );
  if ((await redis.scard(key)) - 1 === (rows[0].n as number)) return 0;
  let marked = 0;
  let after = "";
  for (;;) {
    const page = await unusedPage(db, rid, after, true);
    if (page.length === 0) break;
    after = page[page.length - 1] as string;
    for (let i = 0; i < page.length; i += INVITE_REDIS_BATCH) {
      const chunk = page.slice(i, i + INVITE_REDIS_BATCH);
      const present = await redis.smismember(key, chunk);
      const gone = chunk.filter((_, j) => present[j] === 0);
      if (gone.length === 0) continue;
      await db.query(
        `UPDATE invite_entry SET used_at = now()
          WHERE key_hash = ANY($2) AND used_at IS NULL
            AND list_id IN (SELECT id FROM invite_list WHERE room_id = $1)`,
        [rid, gone],
      );
      marked += gone.length;
    }
    if (page.length < PAGE) break;
  }
  return marked;
}

/**
 * Rebuilds the room's `invites` set from PostgreSQL (`used_at IS NULL`, active lists): DEL + SADD
 * in one MULTI. Used invites are backfilled first so a republish never resurrects them.
 * Returns the number of invites loaded.
 */
export async function rebuildInvitesSet(db: Db, redis: Redis, rid: string): Promise<number> {
  const key = roomKeys(rid).invites;
  await backfillInviteUsed(db, redis, rid);
  const hashes: string[] = [];
  let after = "";
  for (;;) {
    const page = await unusedPage(db, rid, after, false);
    hashes.push(...page);
    if (page.length < PAGE) break;
    after = page[page.length - 1] as string;
  }
  const multi = redis.multi();
  multi.del(key);
  multi.sadd(key, INVITES_LOADED);
  for (let i = 0; i < hashes.length; i += INVITE_REDIS_BATCH)
    multi.sadd(key, ...hashes.slice(i, i + INVITE_REDIS_BATCH));
  const res = (await multi.exec()) ?? [];
  const bad = res.find(([err]) => err);
  if (bad?.[0]) throw bad[0];
  return hashes.length;
}
