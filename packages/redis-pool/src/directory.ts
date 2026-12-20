import type { Pool } from "pg";
import { DEFAULT_INSTANCE } from "./config.ts";

/**
 * room → Valkey instance map, read from PostgreSQL (`room.redis_instance`) and held in memory, so
 * the data-plane hot path still makes exactly one Redis round trip (ARCHITECT-OWNED).
 *
 * - The whole map is refreshed every `ttlMs` in the background; an unknown room triggers at most one
 *   extra refresh per `missCooldownMs` (so random room ids cannot hammer PostgreSQL).
 * - If PostgreSQL is unreachable the last known map keeps serving (instances only change between
 *   events). With no map ever loaded, `instanceFor` throws `DirectoryUnavailableError`: callers
 *   fail closed (503).
 * - Moving a live room to another instance is refused by the admin API, so a stale entry is safe.
 */
export class DirectoryUnavailableError extends Error {
  constructor(cause?: unknown) {
    super("room directory unavailable", { cause });
    this.name = "DirectoryUnavailableError";
  }
}

export interface RoomDirectoryOptions {
  ttlMs?: number;
  missCooldownMs?: number;
  now?: () => number;
}

export class RoomDirectory {
  private map: Map<string, string> | null = null;
  private loadedAt = 0;
  private lastMissRefresh = 0;
  private inflight: Promise<void> | null = null;
  private readonly ttlMs: number;
  private readonly missCooldownMs: number;
  private readonly now: () => number;

  constructor(
    private readonly pool: Pool,
    opts: RoomDirectoryOptions = {},
  ) {
    this.ttlMs = opts.ttlMs ?? 5_000;
    this.missCooldownMs = opts.missCooldownMs ?? 1_000;
    this.now = opts.now ?? Date.now;
  }

  /** Instance name for a room, or null if the room does not exist. */
  async instanceFor(roomId: string): Promise<string | null> {
    if (!this.map) await this.refresh(true);
    else if (this.now() - this.loadedAt > this.ttlMs) void this.refresh(false);
    const map = this.map;
    if (!map) throw new DirectoryUnavailableError();
    const hit = map.get(roomId);
    if (hit !== undefined) return hit;
    if (this.now() - this.lastMissRefresh < this.missCooldownMs) return null;
    this.lastMissRefresh = this.now();
    await this.refresh(false);
    return this.map?.get(roomId) ?? null;
  }

  /** true once a map has loaded (later PostgreSQL outages keep it true: the last map keeps serving). */
  ready(): boolean {
    return this.map !== null;
  }

  /** Rooms currently mapped to an instance (for controllers and tests). */
  snapshot(): ReadonlyMap<string, string> {
    return this.map ?? new Map();
  }

  /** Reloads the map. `strict`: propagate failure (first load); otherwise keep the old map. */
  refresh(strict = false): Promise<void> {
    if (!this.inflight) {
      this.inflight = this.load().finally(() => {
        this.inflight = null;
      });
    }
    return strict
      ? this.inflight.catch((e) => {
          if (!this.map) throw new DirectoryUnavailableError(e);
        })
      : this.inflight.catch(() => undefined);
  }

  private async load(): Promise<void> {
    const { rows } = await this.pool.query<{ id: string; redis_instance: string | null }>(
      "SELECT id, redis_instance FROM room",
    );
    this.map = new Map(rows.map((r) => [r.id, r.redis_instance || DEFAULT_INSTANCE]));
    this.loadedAt = this.now();
  }
}
