import { createHash, timingSafeEqual } from "node:crypto";
import type { Pool } from "pg";
import { HttpError } from "./errors.ts";

export interface IntegrationConfigRow {
  readKeyHash: string;
  version: number;
  jws: string;
  /** Queue page base URL from the published snapshot (try-pass builds `queueUrl` from it). */
  queueBaseUrl: string | null;
  /** Room ids in the latest published snapshot (finding #37). */
  rooms: ReadonlySet<string>;
}

const sha256hex = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

export interface IntegrationConfigStoreOptions {
  /** Fresh-hit TTL for found integrations (default 5 s). */
  ttlMs?: number;
  /** Max cached integrations (LRU, default 1000). Unknown iids are cached separately. */
  maxEntries?: number;
  /** TTL for "no such integration" answers (default 30 s), so iid probing cannot hammer PostgreSQL. */
  negativeTtlMs?: number;
  /** Max cached unknown iids (LRU, default 1000). A separate cache: probing never evicts real rows. */
  maxNegativeEntries?: number;
  /** Called on every stale-on-error answer (metric). */
  onStale?: (iid: string) => void;
  /** Receives one warning per `staleLogIntervalMs` while PostgreSQL keeps failing. */
  log?: { warn(obj: Record<string, unknown>, msg: string): void };
  staleLogIntervalMs?: number;
}

/** Map-based LRU: `get` refreshes recency, `set` evicts the least recently used entry beyond `max`. */
class Lru<V> {
  private readonly m = new Map<string, V>();
  constructor(private readonly max: number) {}
  get(k: string): V | undefined {
    const v = this.m.get(k);
    if (v !== undefined) {
      this.m.delete(k);
      this.m.set(k, v);
    }
    return v;
  }
  set(k: string, v: V): void {
    this.m.delete(k);
    this.m.set(k, v);
    while (this.m.size > this.max) {
      const oldest = this.m.keys().next();
      if (oldest.done) break;
      this.m.delete(oldest.value);
    }
  }
  delete(k: string): void {
    this.m.delete(k);
  }
  get size(): number {
    return this.m.size;
  }
}

/**
 * Read of the latest published integration config (serves consume, cancel, try-pass and the config
 * endpoint), cached in memory.
 *
 * Review H2: PostgreSQL must not be a hard dependency of the data plane. The last good row per iid
 * is kept (bounded LRU, no expiry) and served when a refresh fails ("stale-on-error", for as long as
 * PostgreSQL is down). Only an iid never seen by this pod, with PostgreSQL down, is an error (503).
 * Review H12: unknown iids are negative-cached for 30 s in their own bounded LRU.
 */
export class IntegrationConfigStore {
  private readonly found: Lru<{ at: number; row: IntegrationConfigRow }>;
  private readonly missing: Lru<number>;
  private readonly inflight = new Map<string, Promise<IntegrationConfigRow | null>>();
  private readonly ttlMs: number;
  private readonly negativeTtlMs: number;
  private readonly staleLogIntervalMs: number;
  private lastStaleLog = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly pool: Pick<Pool, "query">,
    private readonly clock: () => number,
    private readonly o: IntegrationConfigStoreOptions = {},
  ) {
    this.ttlMs = o.ttlMs ?? 5000;
    this.negativeTtlMs = o.negativeTtlMs ?? 30_000;
    this.staleLogIntervalMs = o.staleLogIntervalMs ?? 30_000;
    this.found = new Lru(o.maxEntries ?? 1000);
    this.missing = new Lru(o.maxNegativeEntries ?? 1000);
  }

  async get(iid: string): Promise<IntegrationConfigRow | null> {
    const now = this.clock();
    const hit = this.found.get(iid);
    if (hit && now - hit.at < this.ttlMs) return hit.row;
    const missedAt = this.missing.get(iid);
    if (missedAt !== undefined && now - missedAt < this.negativeTtlMs) return null;
    let p = this.inflight.get(iid);
    if (!p) {
      p = this.load(iid, now, hit?.row).finally(() => this.inflight.delete(iid));
      this.inflight.set(iid, p);
    }
    return p;
  }

  private async load(
    iid: string,
    now: number,
    lastGood: IntegrationConfigRow | undefined,
  ): Promise<IntegrationConfigRow | null> {
    let row: IntegrationConfigRow | null;
    try {
      row = await this.query(iid);
    } catch (e) {
      if (lastGood) {
        this.noteStale(iid, now, e);
        // Keep serving it; the ttl restarts so PostgreSQL is retried at most once per ttl.
        this.found.set(iid, { at: now, row: lastGood });
        return lastGood;
      }
      throw new HttpError("UNAVAILABLE", {
        message: "integration config unavailable",
        retryAfterSec: 2,
      });
    }
    if (row) {
      this.missing.delete(iid);
      this.found.set(iid, { at: now, row });
    } else {
      this.found.delete(iid);
      this.missing.set(iid, now);
    }
    return row;
  }

  private noteStale(iid: string, now: number, e: unknown): void {
    this.o.onStale?.(iid);
    if (now - this.lastStaleLog < this.staleLogIntervalMs) return;
    this.lastStaleLog = now;
    this.o.log?.warn(
      { iid, err: (e as Error).message },
      "integration config: PostgreSQL unavailable, serving the last good row",
    );
  }

  private async query(iid: string): Promise<IntegrationConfigRow | null> {
    const res = await this.pool.query<{
      read_key_hash: string;
      version: number;
      jws: string;
      queue_base_url: string | null;
      rooms: string[];
    }>(
      `SELECT i.read_key_hash, v.version, v.jws, v.queue_base_url, v.rooms
         FROM integration i
         JOIN LATERAL (
           SELECT version, jws, snapshot->>'queueBaseUrl' AS queue_base_url,
                  ARRAY(SELECT jsonb_object_keys(COALESCE(snapshot->'rooms', '{}'::jsonb))) AS rooms
             FROM integration_config_version
            WHERE integration_id = i.id ORDER BY version DESC LIMIT 1
         ) v ON true
        WHERE i.id = $1`,
      [iid],
    );
    const r = res.rows[0];
    return r
      ? {
          readKeyHash: r.read_key_hash,
          version: r.version,
          jws: r.jws,
          queueBaseUrl: r.queue_base_url,
          rooms: new Set(r.rooms),
        }
      : null;
  }

  /** True when the integration's latest published snapshot includes the room. */
  async allowsRoom(iid: string, rid: string): Promise<boolean> {
    return (await this.get(iid))?.rooms.has(rid) ?? false;
  }

  async queueBaseUrl(iid: string): Promise<string | null> {
    return (await this.get(iid))?.queueBaseUrl ?? null;
  }

  /** Constant-time comparison of sha256(readKey) with the stored hash. */
  static readKeyMatches(readKey: string, storedHash: string): boolean {
    const a = Buffer.from(sha256hex(readKey), "utf8");
    const b = Buffer.from(storedHash.toLowerCase(), "utf8");
    return a.length === b.length && timingSafeEqual(a, b);
  }
}
