import { CONFIG_CHANNEL } from "@flowgate/redis-scripts";
import type { Redis } from "ioredis";
import type pg from "pg";
import type { Logger } from "pino";
import { PgCheckpointStore } from "./checkpoint.ts";
import type { ControllerConfig } from "./config.ts";
import { Metrics } from "./metrics.ts";
import { RoomRunner } from "./roomRunner.ts";

export type ControllerOptions = Omit<ControllerConfig, "redisUrl" | "databaseUrl" | "port"> & {
  redis: Redis;
  pool: pg.Pool;
  log: Logger;
};

const DISCOVER_SQL = `SELECT id FROM room
  WHERE status = 'published' AND (end_at IS NULL OR end_at > now() - interval '1 hour')`;

/** Discovers rooms, runs one RoomRunner per room, and lets leases decide who leads. */
export class Controller {
  readonly metrics = new Metrics();
  private readonly runners = new Map<string, RoomRunner>();
  private readonly store: PgCheckpointStore;
  private sub: Redis | null = null;
  private timers: NodeJS.Timeout[] = [];
  private stopped = false;

  constructor(private readonly o: ControllerOptions) {
    this.store = new PgCheckpointStore(o.pool);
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
    this.sub = this.o.redis.duplicate();
    await this.sub.subscribe(CONFIG_CHANNEL);
    this.sub.on("message", (_ch, rid) => void this.runners.get(rid)?.reloadConfig());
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
      const res = await this.o.pool.query<{ id: string }>(DISCOVER_SQL);
      const ids = new Set(res.rows.map((r) => r.id));
      for (const rid of ids) if (!this.runners.has(rid)) this.addRunner(rid);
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

  private addRunner(rid: string): void {
    const runner = new RoomRunner(rid, {
      controllerId: this.o.controllerId,
      redis: this.o.redis,
      pool: this.o.pool,
      kek: this.o.kek,
      store: this.store,
      metrics: this.metrics,
      log: this.o.log,
      stateKeyring: this.o.stateKeyring,
      leaseTtlMs: this.o.leaseTtlMs,
      waitReplicas: this.o.waitReplicas,
      restoreSeqMargin: this.o.restoreSeqMargin,
      checkpointIntervalMs: this.o.checkpointIntervalMs,
      nextEpoch: async () => {
        const r = await this.o.pool.query<{ n: string }>(
          "SELECT nextval('controller_epoch_seq')::text AS n",
        );
        return Number((r.rows[0] as { n: string }).n);
      },
    });
    this.runners.set(rid, runner);
    runner.start();
    this.o.log.info({ rid }, "room discovered");
  }

  /** Stops all loops. Leases are left to expire so a successor takes over after the TTL. */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    await Promise.all([...this.runners.values()].map((r) => r.stop()));
    this.runners.clear();
    if (this.sub) {
      this.sub.disconnect();
      this.sub = null;
    }
  }
}
