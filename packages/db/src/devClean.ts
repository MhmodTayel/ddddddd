import { deleteRoom } from "@flowgate/redis-scripts";
import type { Redis } from "ioredis";
import type { Pool } from "pg";

/**
 * Dev hygiene (review #127): test suites and e2e scripts leave `published` rooms in the shared
 * local database, and every local flow controller then leads all of them. `cleanDevRooms` archives
 * such rooms and deletes their Redis keys. It matches room ids by the prefixes the test suites use.
 */
export const TEST_ROOM_ID_PATTERNS: readonly RegExp[] = [
  /^ar-/,
  /^br-/,
  /^drill-/,
  /^e2e-/,
  /^fc-/,
  /^ho-/,
  /^inv-/,
  /^ir-/,
  /^load-/,
  /^or-/,
  /^ref-/,
  /^rep-/,
  /^room-/,
  /^rp-/,
  /^sn-/,
  /^t-/,
  /^vis-/,
  /^w\d+-/,
];

export const isTestRoomId = (id: string): boolean => TEST_ROOM_ID_PATTERNS.some((p) => p.test(id));

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/** True when the connection URL points at the local machine. Unparseable URLs are not local. */
export function isLocalUrl(url: string): boolean {
  try {
    return LOCAL_HOSTS.has(new URL(url).hostname);
  } catch {
    return false;
  }
}

export interface CleanOptions {
  /** Only rooms last updated at least this long ago (default 10 min; `room` has no created_at), so a running test is not cut off. */
  minAgeMin?: number;
  dryRun?: boolean;
}
export interface CleanResult {
  archived: string[];
  redisKeysDeletedFor: string[];
}

export async function cleanDevRooms(
  pool: Pool,
  redis: Redis,
  o: CleanOptions = {},
): Promise<CleanResult> {
  const minAge = o.minAgeMin ?? 10;
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM room WHERE status = 'published'
       AND updated_at < now() - make_interval(mins => $1::int) ORDER BY id`,
    [minAge],
  );
  const ids = rows.map((r) => r.id).filter(isTestRoomId);
  if (!o.dryRun) {
    for (const id of ids) {
      await pool.query("UPDATE room SET status = 'archived', updated_at = now() WHERE id = $1", [
        id,
      ]);
      await deleteRoom(redis, id);
    }
  }
  return { archived: ids, redisKeysDeletedFor: o.dryRun ? [] : ids };
}
