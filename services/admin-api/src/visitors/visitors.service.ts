import { writeAudit } from "@flowgate/db";
import { FIFO_BASE, type VisitorLookup, type VisitorStatus } from "@flowgate/protocol";
import { cancel, itemKey, rank, roomKeys, ticketStatus } from "@flowgate/redis-scripts";
import { Inject, Injectable } from "@nestjs/common";
import type { Pool } from "pg";
import type { AdminConfig } from "../config.ts";
import { AdminError, issue, validationFailed } from "../errors.ts";
import { RedisRouter } from "../redis/redis-router.ts";
import { CONFIG, POOL } from "../tokens.ts";

const QID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

/** Item statuses written by the Lua scripts, mapped to the support-tool vocabulary. */
const TERMINAL: Record<string, VisitorStatus> = {
  cancelled: "cancelled",
  blocked: "cancelled",
  redeemed: "redeemed",
  completed: "redeemed",
};

/** Support tools: look up one visitor's queue item and cancel it. Never exposes identity hashes. */
@Injectable()
export class VisitorsService {
  constructor(
    @Inject(POOL) private readonly pool: Pool,
    @Inject(CONFIG) private readonly cfg: AdminConfig,
    @Inject(RedisRouter) private readonly redisRouter: RedisRouter,
  ) {}

  private async loadRoom(rid: string): Promise<{ instance: string; validityMs: number }> {
    const { rows } = await this.pool.query(
      "SELECT redis_instance, queue_number_validity_sec FROM room WHERE id = $1 AND tenant_id = $2",
      [rid, this.cfg.tenantId],
    );
    if (!rows[0]) throw new AdminError("NOT_FOUND", `room ${rid} not found`);
    return {
      instance: rows[0].redis_instance as string,
      validityMs: (rows[0].queue_number_validity_sec as number) * 1000,
    };
  }

  private checkQid(qid: string): void {
    if (!QID_RE.test(qid)) throw validationFailed([issue("qid", "invalid", "malformed queue id")]);
  }

  /** Every lookup (a GET included) is audited: it reveals one visitor's queue state. */
  async lookup(rid: string, qid: string, actor: string): Promise<VisitorLookup> {
    this.checkQid(qid);
    const room = await this.loadRoom(rid);
    const result = await this.read(rid, qid, room);
    await writeAudit(this.pool, {
      actor,
      action: "visitor.lookup",
      entity: "room",
      entityId: rid,
      after: { qid, status: result.status, lane: result.lane },
    });
    return result;
  }

  private async read(
    rid: string,
    qid: string,
    room: { instance: string; validityMs: number },
  ): Promise<VisitorLookup> {
    const redis = this.redisRouter.instance(room.instance);
    const unknown: VisitorLookup = {
      rid,
      qid,
      status: "unknown",
      lane: null,
      usersAhead: null,
      identityBound: false,
      joinedAt: null,
      eligibleUntil: null,
    };
    const item = await redis.hgetall(itemKey(rid, qid));
    if (!item.k) return unknown;
    const k = Number(item.k);
    const base: VisitorLookup = {
      ...unknown,
      lane: k >= FIFO_BASE ? "fifo" : "cohort",
      identityBound: Boolean(item.idh),
      joinedAt: item.enqAt ? iso(Number(item.enqAt)) : null,
    };
    const terminal = TERMINAL[item.status ?? "waiting"];
    if (terminal) return { ...base, status: terminal };
    const ts = await ticketStatus(redis, { rid, qid, validityMs: room.validityMs });
    if (!ts.ok) return { ...base, status: ts.code === "ROOM_NOT_FOUND" ? "waiting" : "unknown" };
    const r = await rank(redis, { rid, qid });
    // Before T0 a cohort rank is a random-draw position, not a queue position: showing it would let
    // support staff leak the draw order. Hide it while the phase is idle/pre (or unreadable).
    const phase = await redis.hget(roomKeys(rid).state, "phase");
    const hideAhead =
      base.lane === "cohort" && (phase === null || phase === "idle" || phase === "pre");
    const eligibleUntil = ts.eligibleUntil;
    const expired = ts.eligible && eligibleUntil !== null && eligibleUntil < ts.now;
    return {
      ...base,
      status: expired ? "expired" : ts.eligible ? "eligible" : "waiting",
      usersAhead: hideAhead ? null : r.ok ? r.ahead : ts.ahead,
      eligibleUntil: iso(eligibleUntil),
    };
  }

  async cancel(rid: string, qid: string, body: unknown, actor: string): Promise<VisitorLookup> {
    this.checkQid(qid);
    const reason = (body as { reason?: unknown } | null)?.reason;
    if (typeof reason !== "string" || reason.trim() === "" || reason.length > 500)
      throw validationFailed([issue("reason", "invalid", "required string up to 500 chars")]);
    const room = await this.loadRoom(rid);
    const res = await cancel(this.redisRouter.instance(room.instance), {
      rid,
      qid,
      reason: "cancelled",
    });
    if (!res.ok) {
      if (res.code === "INVALID_TICKET")
        throw new AdminError("NOT_FOUND", `no queue item ${qid} in room ${rid}`);
      throw new AdminError("INTERNAL", `cancel failed: ${res.code}`);
    }
    await writeAudit(this.pool, {
      actor,
      action: "visitor.cancel",
      entity: "room",
      entityId: rid,
      after: { qid, reason: reason.trim(), previous: res.previous },
    });
    return this.read(rid, qid, room);
  }
}
