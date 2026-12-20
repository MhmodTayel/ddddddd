import type { AdminUser, AuditEntry, Page } from "@flowgate/protocol";
import { Controller, Get, Inject, Query, Req } from "@nestjs/common";
import type { Pool } from "pg";
import { type AuthedRequest, Perm } from "./auth/auth.guard.ts";
import { POOL } from "./tokens.ts";
import { decodeCursor, encodeCursor, PAGE_SIZE } from "./util.ts";

@Controller()
export class MiscController {
  constructor(@Inject(POOL) private readonly pool: Pool) {}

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
        WHERE ($1::text IS NULL OR entity = $1) AND ($2::text IS NULL OR entity_id = $2)
          AND ($3::bigint IS NULL OR id < $3)
        ORDER BY id DESC LIMIT $4`,
      [q.entity ?? null, q.entityId ?? null, cur?.id ?? null, PAGE_SIZE + 1],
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
}
