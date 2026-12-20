import Redis, { type RedisOptions } from "ioredis";
import { DEFAULT_INSTANCE, type RedisInstance, type RedisInstances } from "./config.ts";

export interface RedisPoolOptions {
  /** Called once per new connection (e.g. `registerScripts`). */
  onConnect?: (redis: Redis, instance: string) => void;
  /**
   * Connection errors (ioredis emits them while reconnecting). Default: ignored here, because every
   * command failure already reaches the caller, which fails closed; pass a logger to record them.
   * A listener is always attached so ioredis never reports an "Unhandled error event".
   */
  onError?: (err: Error, instance: string) => void;
  /** Extra ioredis options (defaults: maxRetriesPerRequest 2, enableAutoPipelining false). */
  redisOptions?: RedisOptions;
}

export class UnknownRedisInstanceError extends Error {
  constructor(public readonly instance: string) {
    super(`unknown Redis instance "${instance}"`);
    this.name = "UnknownRedisInstanceError";
  }
}

/** ioredis options for one instance. Sentinel endpoints follow the primary after a failover. */
export function connectionOptions(
  inst: RedisInstance,
  extra: RedisOptions = {},
): RedisOptions & { url?: string } {
  const base: RedisOptions = { maxRetriesPerRequest: 2, ...extra };
  if (inst.password) base.password = inst.password;
  const ep = inst.endpoint;
  if ("url" in ep) return { ...base, url: ep.url };
  return {
    ...base,
    sentinels: ep.sentinels,
    name: ep.name,
    role: "master",
    ...(ep.db !== undefined ? { db: ep.db } : {}),
    ...(inst.password ? { sentinelPassword: inst.password } : {}),
    ...(ep.tls ? { tls: {}, enableTLSForSentinelMode: true } : {}),
    // Reconnect to the new primary when a READONLY reply shows we hit a demoted replica.
    reconnectOnError: (err) => err.message.startsWith("READONLY"),
  };
}

/** One lazily created connection per named instance. */
export class RedisPool {
  private readonly conns = new Map<string, Redis>();

  constructor(
    private readonly instances: RedisInstances,
    private readonly opts: RedisPoolOptions = {},
  ) {}

  names(): string[] {
    return [...this.instances.keys()];
  }

  has(instance: string): boolean {
    return this.instances.has(instance);
  }

  /** The connection for an instance; throws `UnknownRedisInstanceError` for unknown names. */
  get(instance: string = DEFAULT_INSTANCE): Redis {
    const existing = this.conns.get(instance);
    if (existing) return existing;
    const inst = this.instances.get(instance);
    if (!inst) throw new UnknownRedisInstanceError(instance);
    const { url, ...o } = connectionOptions(inst, this.opts.redisOptions);
    const redis = url ? new Redis(url, o) : new Redis(o);
    redis.on("error", (err: Error) => this.opts.onError?.(err, instance));
    this.opts.onConnect?.(redis, instance);
    this.conns.set(instance, redis);
    return redis;
  }

  /** Connections opened so far. */
  open(): ReadonlyMap<string, Redis> {
    return this.conns;
  }

  async quit(): Promise<void> {
    await Promise.all([...this.conns.values()].map((r) => r.quit().catch(() => r.disconnect())));
    this.conns.clear();
  }
}
