import { type RedisPool, UnknownRedisInstanceError } from "@flowgate/redis-pool";
import { CONFIG_CHANNEL } from "@flowgate/redis-scripts";
import type { Redis } from "ioredis";
import type pg from "pg";
import type { Logger } from "pino";
import { PgCheckpointStore } from "./checkpoint.ts";
import type { ControllerConfig } from "./config.ts";
import { HealthCache } from "./dynamicOutflow.ts";
import { OutboxWriter } from "./events.ts";
import { Metrics } from "./metrics.ts";
import { RoomRunner } from "./roomRunner.ts";

export type ControllerOptions = Omit<
  ControllerConfig,
  "redisInstances" | "databaseUrl" | "port"
> & {
  /** One connection per Valkey instance; each room runs on the instance it is pinned to. */
  redisPool: RedisPool;
  pool: pg.Pool;
  log: Logger;
};

const DISCOVER_SQL = `SELECT id, redis_instance FROM room
  WHERE status = 'published' AND (end_at IS NULL OR end_at > now() - interval '1 hour')`;

/** Discovers rooms, runs one RoomRunner per room, and lets leases decide who leads. */
export class Controller {
  readonly metrics = new Metrics();
  private readonly runners = new Map<string, RoomRunner>();
  private readonly store: PgCheckpointStore;
  private readonly health: HealthCache;
  readonly outbox: OutboxWriter;
  private subs: Redis[] = [];
  private timers: NodeJS.Timeout[] = [];
  private stopped = false;

  constructor(private readonly o: ControllerOptions) {
    this.store = new PgCheckpointStore(o.pool);
    this.health = new HealthCache(o.pool, o.log, o.healthTtlMs ?? 5000);
    this.outbox = new OutboxWriter(o.pool, o.log);
  }

  get controllerId(): string {
    return this.o.controllerId;
  }

  /** Room ids this replica currently leads. */
  roomsLed(): string[] {
    return [...this.runners.values()].filter((r) => r.leading).map((r) => r.rid);
  }

  runner(rid: string): RoomRunner | undefined {
    return this.runners.get(rid);
  }

  async start(): Promise<void> {
    // Pub/sub is per instance: one duplicate subscriber connection on each configured instance.
    for (const name of this.o.redisPool.names()) {
      const sub = this.o.redisPool.get(name).duplicate();
      sub.on("error", (err) => this.o.log.warn({ instance: name, err }, "config subscriber error"));
      sub.on("message", (_ch, rid) => void this.runners.get(rid)?.reloadConfig());
      this.subs.push(sub);
      await sub.subscribe(CONFIG_CHANNEL);
    }
    await this.discover();
    this.timers.push(setInterval(() => void this.discover(), this.o.discoveryIntervalMs));
    this.timers.push(
      setInterval(() => {
        for (const r of this.runners.values()) void r.reloadConfig();
      }, this.o.configRefreshMs),
    );
  }

  async discover(): Promise<void> {
    if (this.stopped) return;
    try {
      const res = await this.o.pool.query<{ id: string; redis_instance: string | null }>(
        DISCOVER_SQL,
      );
      const ids = new Set(res.rows.map((r) => r.id));
      for (const row of res.rows)
        if (!this.runners.has(row.id)) this.addRunner(row.id, row.redis_instance || "default");
      for (const [rid, r] of this.runners) {
        if (ids.has(rid)) continue;
        this.runners.delete(rid);
        void r.stop();
        this.o.log.info({ rid }, "room no longer published; runner stopped");
      }
    } catch (err) {
      // PostgreSQL down: keep running the rooms we already know.
      this.o.log.warn({ err }, "room discovery failed; keeping the previous room set");
    }
  }

  private addRunner(rid: string, instance: string): void {
    let redis: Redis;
    try {
      redis = this.o.redisPool.get(instance);
    } catch (err) {
      if (!(err instanceof UnknownRedisInstanceError)) throw err;
      // Misconfiguration: this replica cannot serve the room. Retry on the next discovery.
      this.o.log.error({ rid, instance }, "room is pinned to an unconfigured Redis instance");
      return;
    }
    const runner = new RoomRunner(rid, {
      controllerId: this.o.controllerId,
      redis,
      instance,
      pool: this.o.pool,
      kek: this.o.kek,
      store: this.store,
      health: this.health,
      outbox: this.outbox,
      queuePageUrl: this.o.queuePageUrl ?? "http://localhost:5173",
      archiveAfterMs: this.o.archiveAfterMs ?? 600_000,
      statsMinuteMs: this.o.statsMinuteMs ?? 60_000,
      metrics: this.metrics,
      log: this.o.log,
      stateKeyring: this.o.stateKeyring,
      leaseTtlMs: this.o.leaseTtlMs,
      waitReplicas: this.o.waitReplicas,
      restoreSeqMargin: this.o.restoreSeqMargin,
      checkpointIntervalMs: this.o.checkpointIntervalMs,
      safetyNetMinuteMs: this.o.safetyNetMinuteMs ?? 60_000,
      nextEpoch: async () => {
        const r = await this.o.pool.query<{ n: string }>(
          "SELECT nextval('controller_epoch_seq')::text AS n",
        );
        return Number((r.rows[0] as { n: string }).n);
      },
    });
    this.runners.set(rid, runner);
    runner.start();
    this.o.log.info({ rid, instance }, "room discovered");
  }

  /** Stops all loops. Leases are left to expire so a successor takes over after the TTL. */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    await Promise.all([...this.runners.values()].map((r) => r.stop()));
    this.runners.clear();
    for (const sub of this.subs) sub.disconnect();
    this.subs = [];
  }
}
