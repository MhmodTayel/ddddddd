import type { AdminUser, AuditEntry, Page, RedisInstanceSummary } from "@flowgate/protocol";
import type { RedisPool } from "@flowgate/redis-pool";
import { Controller, Get, Inject, Query, Req } from "@nestjs/common";
import type { Pool } from "pg";
import { type AuthedRequest, Perm } from "./auth/auth.guard.ts";
import type { AdminConfig } from "./config.ts";
import { CONFIG, POOL, REDIS_POOL } from "./tokens.ts";
import { decodeCursor, encodeCursor, PAGE_SIZE } from "./util.ts";

@Controller()
export class MiscController {
  constructor(
    @Inject(POOL) private readonly pool: Pool,
    @Inject(CONFIG) private readonly cfg: AdminConfig,
    @Inject(REDIS_POOL) private readonly redis: RedisPool,
  ) {}

  @Get("healthz")
  @Perm("public")
  async healthz() {
    await this.pool.query("SELECT 1");
    return { ok: true };
  }

  @Get("admin/v1/me")
  @Perm("any")
  me(@Req() req: AuthedRequest): AdminUser {
    return req.user;
  }

  @Get("admin/v1/audit")
  @Perm("audit.read")
  async audit(
    @Query() q: { entity?: string; entityId?: string; cursor?: string },
  ): Promise<Page<AuditEntry>> {
    const cur = decodeCursor<{ id: number }>(q.cursor);
    const { rows } = await this.pool.query(
      `SELECT * FROM audit_log
        WHERE tenant_id = $1
          AND ($2::text IS NULL OR entity = $2) AND ($3::text IS NULL OR entity_id = $3)
          AND ($4::bigint IS NULL OR id < $4)
        ORDER BY id DESC LIMIT $5`,
      [this.cfg.tenantId, q.entity ?? null, q.entityId ?? null, cur?.id ?? null, PAGE_SIZE + 1],
    );
    const slice = rows.slice(0, PAGE_SIZE);
    const last = slice[slice.length - 1];
    return {
      items: slice.map((r) => ({
        id: String(r.id),
        actor: r.actor,
        action: r.action,
        entity: r.entity,
        entityId: r.entity_id,
        before: r.before,
        after: r.after,
        at: (r.at as Date).toISOString(),
      })),
      nextCursor: rows.length > PAGE_SIZE && last ? encodeCursor({ id: Number(last.id) }) : null,
    };
  }

  @Get("admin/v1/redis-instances")
  @Perm("rooms.read")
  async redisInstances(): Promise<RedisInstanceSummary[]> {
    const { rows } = await this.pool.query(
      "SELECT redis_instance AS name, count(*)::int AS n FROM room WHERE tenant_id = $1 GROUP BY 1",
      [this.cfg.tenantId],
    );
    const counts = new Map<string, number>(rows.map((r) => [r.name as string, r.n as number]));
    return Promise.all(
      this.redis.names().map(async (name) => ({
        name,
        kind: "url" in (this.cfg.redisInstances.get(name)?.endpoint ?? {}) ? "url" : "sentinel",
        roomCount: counts.get(name) ?? 0,
        pingMs: await this.ping(name),
      })),
    );
  }

  /** PING round trip in ms; null when the instance does not answer within 1.5 s. */
  private async ping(name: string): Promise<number | null> {
    const t0 = performance.now();
    try {
      const timeout = new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error("timeout")), 1500).unref(),
      );
      await Promise.race([this.redis.get(name).ping(), timeout]);
      return Math.round((performance.now() - t0) * 10) / 10;
    } catch {
      return null;
    }
  }
}
