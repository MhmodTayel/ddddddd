import { createHash, timingSafeEqual } from "node:crypto";
import type { Pool } from "pg";

export interface IntegrationConfigRow {
  readKeyHash: string;
  version: number;
  jws: string;
  /** Room ids in the latest published snapshot (finding #37). */
  rooms: ReadonlySet<string>;
}

const sha256hex = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

/** Control-path read of the latest published integration config, cached in memory for 5 s. */
export class IntegrationConfigStore {
  private readonly cache = new Map<string, { at: number; row: IntegrationConfigRow | null }>();

  constructor(
    private readonly pool: Pick<Pool, "query">,
    private readonly clock: () => number,
    private readonly ttlMs = 5000,
  ) {}

  async get(iid: string): Promise<IntegrationConfigRow | null> {
    const now = this.clock();
    const hit = this.cache.get(iid);
    if (hit && now - hit.at < this.ttlMs) return hit.row;
    const res = await this.pool.query<{
      read_key_hash: string;
      version: number;
      jws: string;
      rooms: string[];
    }>(
      `SELECT i.read_key_hash, v.version, v.jws, v.rooms
         FROM integration i
         JOIN LATERAL (
           SELECT version, jws,
                  ARRAY(SELECT jsonb_object_keys(COALESCE(snapshot->'rooms', '{}'::jsonb))) AS rooms
             FROM integration_config_version
            WHERE integration_id = i.id ORDER BY version DESC LIMIT 1
         ) v ON true
        WHERE i.id = $1`,
      [iid],
    );
    const r = res.rows[0];
    const row = r
      ? {
          readKeyHash: r.read_key_hash,
          version: r.version,
          jws: r.jws,
          rooms: new Set(r.rooms),
        }
      : null;
    if (this.cache.size > 1000) this.cache.clear(); // bound memory against iid probing
    this.cache.set(iid, { at: now, row });
    return row;
  }

  /** True when the integration's latest published snapshot includes the room. */
  async allowsRoom(iid: string, rid: string): Promise<boolean> {
    return (await this.get(iid))?.rooms.has(rid) ?? false;
  }

  /** Constant-time comparison of sha256(readKey) with the stored hash. */
  static readKeyMatches(readKey: string, storedHash: string): boolean {
    const a = Buffer.from(sha256hex(readKey), "utf8");
    const b = Buffer.from(storedHash.toLowerCase(), "utf8");
    return a.length === b.length && timingSafeEqual(a, b);
  }
}
