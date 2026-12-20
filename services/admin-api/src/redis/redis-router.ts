import { DEFAULT_INSTANCE, type RedisPool, UnknownRedisInstanceError } from "@flowgate/redis-pool";
import { Inject, Injectable } from "@nestjs/common";
import type { Redis } from "ioredis";
import type { Pool } from "pg";
import { AdminError } from "../errors.ts";
import { POOL, REDIS_POOL } from "../tokens.ts";

/** Resolves a room (or an instance name) to its Valkey connection. */
@Injectable()
export class RedisRouter {
  constructor(
    @Inject(POOL) private readonly pg: Pool,
    @Inject(REDIS_POOL) readonly pool: RedisPool,
  ) {}

  /** The connection of a named instance. A name missing from the configuration is a server error. */
  instance(name: string = DEFAULT_INSTANCE): Redis {
    try {
      return this.pool.get(name);
    } catch (err) {
      if (err instanceof UnknownRedisInstanceError)
        throw new AdminError(
          "INTERNAL",
          `room is pinned to unconfigured Valkey instance "${name}"`,
        );
      throw err;
    }
  }

  /** The connection of the room's instance, read from PostgreSQL (`room.redis_instance`). */
  async forRoom(rid: string): Promise<Redis> {
    const { rows } = await this.pg.query("SELECT redis_instance FROM room WHERE id = $1", [rid]);
    if (!rows[0]) throw new AdminError("NOT_FOUND", `room ${rid} not found`);
    return this.instance(rows[0].redis_instance as string);
  }
}
