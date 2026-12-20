import { DEFAULT_INSTANCE, type RedisPool } from "@flowgate/redis-pool";
import type { Redis } from "ioredis";

/** Anything that maps a room to its Valkey instance (`RoomDirectory` in production). */
export interface InstanceDirectory {
  /** Instance name, or null if the room does not exist. Throws `DirectoryUnavailableError`. */
  instanceFor(rid: string): Promise<string | null>;
}

export interface RoutedRedis {
  redis: Redis;
  instance: string;
}

/**
 * Resolves a room to its Valkey connection. The directory lookup is in-memory, so this adds no
 * Redis round trip to a data-plane request.
 */
export class RedisRouter {
  constructor(
    readonly pool: RedisPool,
    private readonly directory: InstanceDirectory,
  ) {}

  /** Connection for the room, or null for an unknown room. Throws if the directory or instance is unavailable. */
  async forRoom(rid: string): Promise<RoutedRedis | null> {
    const instance = await this.directory.instanceFor(rid);
    if (instance === null) return null;
    return { redis: this.pool.get(instance), instance };
  }

  names(): string[] {
    return this.pool.names();
  }

  /** The default instance (readiness probe only; never used for room data). */
  defaultRedis(): Redis {
    return this.pool.get(DEFAULT_INSTANCE);
  }
}

/** A directory that maps every room to one instance (tests and single-instance setups). */
export class StaticDirectory implements InstanceDirectory {
  constructor(
    private readonly instance: string = DEFAULT_INSTANCE,
    private readonly overrides: ReadonlyMap<string, string> = new Map(),
  ) {}
  async instanceFor(rid: string): Promise<string> {
    return this.overrides.get(rid) ?? this.instance;
  }
}
