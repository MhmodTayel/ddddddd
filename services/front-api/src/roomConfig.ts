import type { RoomConfigSnapshot } from "@flowgate/protocol";
import { CONFIG_CHANNEL, roomKeys } from "@flowgate/redis-scripts";
import type { Redis } from "ioredis";
import type { RedisRouter } from "./redisRouter.ts";

export interface CachedRoom {
  config: RoomConfigSnapshot;
  /** Per-room AES-256 reveal key; null until the room has one (cached once present: it never changes). */
  revealKey: string | null;
}

interface Entry {
  room: CachedRoom | null; // null = known missing
  at: number;
}

export interface RoomConfigLogger {
  warn(obj: Record<string, unknown>, msg: string): void;
}

/**
 * In-memory room config cache. Reads are memory-only once loaded; the cache is refreshed on
 * `CONFIG_CHANNEL` messages and every `refreshMs` as a fallback.
 */
export class RoomConfigCache {
  private readonly entries = new Map<string, Entry>();
  private readonly loading = new Map<string, Promise<CachedRoom | null>>();
  private subscribers: Redis[] = [];
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly router: RedisRouter,
    private readonly log: RoomConfigLogger,
    private readonly opts: { refreshMs?: number; negativeTtlMs?: number; subscribe?: boolean } = {},
  ) {}

  async start(): Promise<void> {
    this.timer = setInterval(() => void this.refreshAll(), this.opts.refreshMs ?? 5000);
    this.timer.unref();
    if (this.opts.subscribe === false) return;
    // Pub/sub is per instance: subscribe on every configured instance (a room's config change is
    // published on the instance that hosts it).
    await Promise.all(this.router.names().map((name) => this.subscribeTo(name)));
  }

  private async subscribeTo(instance: string): Promise<void> {
    const sub = this.router.pool.get(instance).duplicate();
    sub.on("error", (e) => this.log.warn({ instance, err: e.message }, "config subscriber error"));
    sub.on("message", (_ch: string, rid: string) => void this.refresh(rid));
    this.subscribers.push(sub);
    // ioredis resubscribes after reconnects; do not let a down instance block startup.
    const ready = sub.subscribe(CONFIG_CHANNEL).catch((e: Error) => {
      this.log.warn({ instance, err: e.message }, "config subscribe failed");
    });
    await Promise.race([ready, new Promise((r) => setTimeout(r, 2000).unref())]);
  }

  async close(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const s of this.subscribers) s.disconnect();
    this.subscribers = [];
  }

  /** Memory-only when cached; one Redis round trip on a miss (or after a negative-cache expiry). */
  async get(rid: string): Promise<CachedRoom | null> {
    const e = this.entries.get(rid);
    if (e) {
      if (e.room) return e.room;
      if (Date.now() - e.at < (this.opts.negativeTtlMs ?? 5000)) return null;
    }
    return this.load(rid);
  }

  /** True when the room's config is cached (so its id is safe to use as a metric label). */
  known(rid: string): boolean {
    return this.entries.get(rid)?.room != null;
  }

  /** Returns the reveal key, fetching it (one GET) only if it was absent when cached. */
  async revealKey(rid: string): Promise<string | null> {
    const e = this.entries.get(rid);
    if (!e?.room) return null;
    if (e.room.revealKey) return e.room.revealKey;
    const routed = await this.router.forRoom(rid);
    if (!routed) return null;
    const key = await routed.redis.get(roomKeys(rid).reveal);
    if (key) e.room.revealKey = key;
    return key;
  }

  private load(rid: string): Promise<CachedRoom | null> {
    let p = this.loading.get(rid);
    if (!p) {
      p = this.fetch(rid).finally(() => this.loading.delete(rid));
      this.loading.set(rid, p);
    }
    return p;
  }

  private async fetch(rid: string): Promise<CachedRoom | null> {
    const routed = await this.router.forRoom(rid);
    if (!routed) {
      this.entries.set(rid, { room: null, at: Date.now() });
      return null;
    }
    const k = roomKeys(rid);
    const [cfgJson, reveal] = await routed.redis.mget(k.config, k.reveal);
    let room: CachedRoom | null = null;
    if (cfgJson) {
      try {
        const cfg = JSON.parse(cfgJson) as RoomConfigSnapshot;
        if (cfg.v === 1 && cfg.rid === rid) {
          const prev = this.entries.get(rid)?.room;
          room = { config: cfg, revealKey: reveal ?? prev?.revealKey ?? null };
        } else {
          this.log.warn({ rid }, "ignoring room config with unexpected shape");
        }
      } catch {
        this.log.warn({ rid }, "ignoring unparsable room config");
      }
    }
    this.entries.set(rid, { room, at: Date.now() });
    return room;
  }

  private async refresh(rid: string): Promise<void> {
    try {
      await this.load(rid);
    } catch (e) {
      this.log.warn({ rid, err: (e as Error).message }, "room config refresh failed");
    }
  }

  private async refreshAll(): Promise<void> {
    for (const [rid, e] of this.entries) {
      if (e.room) await this.refresh(rid); // keep serving the cached copy if Redis is down
    }
  }
}
