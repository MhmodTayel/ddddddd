import type { RoomConfigSnapshot } from "@flowgate/protocol";
import { CONFIG_CHANNEL, roomKeys } from "@flowgate/redis-scripts";
import type { Redis } from "ioredis";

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
  private subscriber: Redis | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly redis: Redis,
    private readonly log: RoomConfigLogger,
    private readonly opts: { refreshMs?: number; negativeTtlMs?: number; subscribe?: boolean } = {},
  ) {}

  async start(): Promise<void> {
    this.timer = setInterval(() => void this.refreshAll(), this.opts.refreshMs ?? 5000);
    this.timer.unref();
    if (this.opts.subscribe === false) return;
    const sub = this.redis.duplicate();
    sub.on("error", (e) => this.log.warn({ err: e.message }, "config subscriber error"));
    sub.on("message", (_ch: string, rid: string) => void this.refresh(rid));
    this.subscriber = sub;
    await sub.subscribe(CONFIG_CHANNEL);
  }

  async close(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.subscriber?.disconnect();
    this.subscriber = null;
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

  /** Returns the reveal key, fetching it (one GET) only if it was absent when cached. */
  async revealKey(rid: string): Promise<string | null> {
    const e = this.entries.get(rid);
    if (!e?.room) return null;
    if (e.room.revealKey) return e.room.revealKey;
    const key = await this.redis.get(roomKeys(rid).reveal);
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
    const k = roomKeys(rid);
    const [cfgJson, reveal] = await this.redis.mget(k.config, k.reveal);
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
