import { isDeepStrictEqual } from "node:util";
import { buildRoomSnapshot, getRoom, writeAudit } from "@flowgate/db";
import type {
  BroadcastRequest,
  OutflowRequest,
  Page,
  PublishRoomResponse,
  RoomCommand,
  RoomCommandRequest,
  RoomDetail,
  RoomDraft,
  RoomLive,
  RoomPhase,
  RoomStatsPoint,
  RoomStatus,
  RoomSummary,
  RoomVersionSummary,
  ValidationIssue,
} from "@flowgate/protocol";
import { roomKeys } from "@flowgate/redis-scripts";
import { Inject, Injectable } from "@nestjs/common";
import type { Redis } from "ioredis";
import type { Pool } from "pg";
import type { AdminConfig } from "../config.ts";
import { AdminError, issue, validationFailed } from "../errors.ts";
import { RedisRouter } from "../redis/redis-router.ts";
import { CONFIG, POOL } from "../tokens.ts";
import { decodeCursor, encodeCursor, inTx, PAGE_SIZE, parseIfMatch } from "../util.ts";
import {
  BUCKET_CAPACITY,
  checkDraftFields,
  crossCheckDraft,
  DRAFT_DEFAULTS,
  draftColumns,
  hasErrors,
  PER_MIN_RANGE,
  rowToDraft,
} from "./draft.ts";
import { RoomPublisher } from "./publisher.ts";

type Obj = Record<string, unknown>;
// biome-ignore lint/suspicious/noExplicitAny: raw pg row
type Raw = Record<string, any>;

const COMMANDS: readonly RoomCommand[] = ["pre", "queue", "pause", "resume", "post"];
const num = (v: string | undefined): number => (v === undefined ? 0 : Number(v) || 0);

@Injectable()
export class RoomsService {
  constructor(
    @Inject(POOL) private readonly pool: Pool,
    @Inject(RedisRouter) private readonly redisRouter: RedisRouter,
    @Inject(CONFIG) private readonly cfg: AdminConfig,
    @Inject(RoomPublisher) private readonly publisher: RoomPublisher,
  ) {}

  // ---------- reads ----------
  private async loadRow(rid: string): Promise<Raw> {
    const { rows } = await this.pool.query("SELECT * FROM room WHERE id = $1 AND tenant_id = $2", [
      rid,
      this.cfg.tenantId,
    ]);
    if (!rows[0]) throw new AdminError("NOT_FOUND", `room ${rid} not found`);
    return rows[0];
  }

  private redisFor(row: Raw): Redis {
    return this.redisRouter.instance(row.redis_instance as string);
  }

  /**
   * Draft differs from what was published: against the stored publish-time draft when there is
   * one, else (versions published before `draft` was stored) against the published snapshot,
   * ignoring version and publishedAt.
   */
  private async isDirty(
    rid: string,
    publishedVersion: number,
    draft: RoomDraft,
    publishedDraft: RoomDraft | null,
  ): Promise<boolean> {
    if (publishedVersion === 0) return true;
    if (publishedDraft) return !isDeepStrictEqual(draft, publishedDraft);
    const room = await getRoom(this.pool, rid);
    const { rows } = await this.pool.query(
      "SELECT snapshot FROM room_config_version WHERE room_id = $1 AND version = $2",
      [rid, publishedVersion],
    );
    if (!room || !rows[0]) return true;
    try {
      const strip = (s: Obj) => {
        const { version: _v, publishedAt: _p, ...rest } = s;
        return rest;
      };
      const built = buildRoomSnapshot(room, publishedVersion, new Date(0));
      return !isDeepStrictEqual(
        strip(JSON.parse(JSON.stringify(built))),
        strip(rows[0].snapshot as Obj),
      );
    } catch {
      return true; // the draft is not publishable: it differs
    }
  }

  private async toDetail(x: Raw): Promise<RoomDetail> {
    const version = x.version as number;
    let publishedAt: string | null = null;
    let publishedDraft: RoomDraft | null = null;
    if (version > 0) {
      const { rows } = await this.pool.query(
        "SELECT published_at, draft FROM room_config_version WHERE room_id = $1 AND version = $2",
        [x.id, version],
      );
      publishedAt = rows[0] ? (rows[0].published_at as Date).toISOString() : null;
      publishedDraft = (rows[0]?.draft as RoomDraft | null) ?? null;
    }
    const draft = rowToDraft(x);
    // Drafts stored before wave 5 lack the new keys: compare on equal terms.
    if (publishedDraft)
      publishedDraft = {
        ...publishedDraft,
        safetyNet: publishedDraft.safetyNet ?? null,
        attestedPowDiff: publishedDraft.attestedPowDiff ?? null,
        access: publishedDraft.access ?? "public",
        dynamicOutflow: publishedDraft.dynamicOutflow ?? null,
        concurrencyCap: publishedDraft.concurrencyCap ?? null,
        notify: publishedDraft.notify ?? { enabled: false, leadSec: 0 },
        tazkartiEventId: publishedDraft.tazkartiEventId ?? null,
      };
    return {
      draft,
      status: x.status,
      revision: x.revision,
      publishedVersion: version > 0 ? version : null,
      publishedAt,
      dirty: await this.isDirty(x.id, version, draft, publishedDraft),
      publishedDraft,
      updatedAt: (x.updated_at as Date).toISOString(),
      updatedBy: x.updated_by ?? x.created_by,
    };
  }

  async get(rid: string): Promise<RoomDetail> {
    return this.toDetail(await this.loadRow(rid));
  }

  async list(q: {
    status?: string;
    q?: string;
    cursor?: string;
    missingCaptchaKey?: string;
  }): Promise<Page<RoomSummary>> {
    const where = ["tenant_id = $1"];
    const args: unknown[] = [this.cfg.tenantId];
    if (q.status) {
      if (!["draft", "published", "archived"].includes(q.status))
        throw validationFailed([issue("status", "invalid", "draft | published | archived")]);
      args.push(q.status);
      where.push(`status = $${args.length}`);
    }
    if (q.missingCaptchaKey !== undefined) {
      if (!["true", "false"].includes(q.missingCaptchaKey))
        throw validationFailed([issue("missingCaptchaKey", "invalid", "true | false")]);
      if (q.missingCaptchaKey === "true")
        where.push("status = 'published' AND captcha_site_key IS NULL");
    }
    if (q.q) {
      args.push(`%${q.q.replace(/[%_\\]/g, "\\$&")}%`);
      where.push(
        `(id ILIKE $${args.length} OR display_name_en ILIKE $${args.length} OR display_name_ar ILIKE $${args.length})`,
      );
    }
    const cur = decodeCursor<{ id: string }>(q.cursor);
    if (cur?.id) {
      args.push(cur.id);
      where.push(`id > $${args.length}`);
    }
    args.push(PAGE_SIZE + 1);
    const { rows } = await this.pool.query(
      `SELECT * FROM room WHERE ${where.join(" AND ")} ORDER BY id LIMIT $${args.length}`,
      args,
    );
    const more = rows.length > PAGE_SIZE;
    const slice = rows.slice(0, PAGE_SIZE);
    const phases = await this.phasesOf(slice);
    const items: RoomSummary[] = slice.map((r, i) => ({
      id: r.id,
      displayName: { en: r.display_name_en, ar: r.display_name_ar },
      status: r.status as RoomStatus,
      mode: r.mode,
      startAt: r.start_at ? (r.start_at as Date).toISOString() : null,
      outflowPerMin: r.outflow_per_min,
      publishedVersion: r.version > 0 ? r.version : null,
      phase: phases[i] ?? null,
      updatedAt: (r.updated_at as Date).toISOString(),
    }));
    const last = slice[slice.length - 1];
    return { items, nextCursor: more && last ? encodeCursor({ id: last.id }) : null };
  }

  /** Live phase of each room, one pipeline per Valkey instance; null when unreadable. */
  private async phasesOf(rows: Raw[]): Promise<(RoomPhase | null)[]> {
    const out: (RoomPhase | null)[] = rows.map(() => null);
    const byInstance = new Map<string, number[]>();
    for (const [i, r] of rows.entries()) {
      const name = r.redis_instance as string;
      byInstance.set(name, [...(byInstance.get(name) ?? []), i]);
    }
    await Promise.all(
      [...byInstance].map(async ([name, idx]) => {
        try {
          const pipe = this.redisRouter.instance(name).pipeline();
          for (const i of idx) pipe.hget(roomKeys((rows[i] as Raw).id).state, "phase");
          const res = (await pipe.exec()) ?? [];
          for (const [j, i] of idx.entries()) out[i] = (res[j]?.[1] as RoomPhase | null) ?? null;
        } catch {
          // instance down: phases stay null
        }
      }),
    );
    return out;
  }

  // ---------- writes ----------
  private async checkLayouts(d: RoomDraft): Promise<ValidationIssue[]> {
    const ids = [...new Set([...(d.layoutId ? [d.layoutId] : []), ...d.allowedLayoutIds])];
    if (ids.length === 0) return [];
    const { rows } = await this.pool.query(
      "SELECT id FROM layout WHERE id = ANY($1) AND tenant_id = $2",
      [ids, this.cfg.tenantId],
    );
    const found = new Set(rows.map((r) => r.id as string));
    return ids
      .filter((id) => !found.has(id))
      .map((id) => issue("layoutId", "unknown_layout", `layout ${id} does not exist`));
  }

  private checkInstance(d: RoomDraft): ValidationIssue[] {
    return this.redisRouter.pool.has(d.redisInstance)
      ? []
      : [
          issue(
            "redisInstance",
            "unknown_instance",
            `"${d.redisInstance}" is not a configured Valkey instance (${this.redisRouter.pool.names().join(", ")})`,
          ),
        ];
  }

  private async validateFull(d: RoomDraft): Promise<void> {
    const issues = [
      ...crossCheckDraft(d),
      ...(await this.checkLayouts(d)),
      ...this.checkInstance(d),
    ];
    if (hasErrors(issues)) throw validationFailed(issues);
  }

  async create(input: unknown, actor: string): Promise<RoomDetail> {
    const { value, issues } = checkDraftFields(input);
    for (const k of ["id", "displayName", "outflowPerMin"] as const)
      if (!(k in value) && !issues.some((i) => i.path === k))
        issues.push(issue(k, "required", "is required"));
    if (hasErrors(issues)) throw validationFailed(issues);
    const draft = { ...structuredClone(DRAFT_DEFAULTS), ...value } as RoomDraft;
    await this.validateFull(draft);
    const cols = draftColumns(draft);
    const names = ["id", "tenant_id", "created_by", "updated_by", ...cols.map(([c]) => c)];
    const args = [draft.id, this.cfg.tenantId, actor, actor, ...cols.map(([, v]) => v)];
    const ph = args.map((_, i) => `$${i + 1}`).join(",");
    await inTx(this.pool, async (c) => {
      const res = await c.query(
        `INSERT INTO room (${names.join(",")}) VALUES (${ph}) ON CONFLICT (id) DO NOTHING`,
        args,
      );
      if (res.rowCount === 0) throw new AdminError("CONFLICT", `room ${draft.id} already exists`);
      await writeAudit(c, {
        actor,
        action: "room.create",
        entity: "room",
        entityId: draft.id,
        after: draft,
      });
    });
    return this.get(draft.id);
  }

  async patch(
    rid: string,
    input: unknown,
    ifMatch: string | undefined,
    actor: string,
  ): Promise<RoomDetail> {
    const expected = parseIfMatch(ifMatch);
    if (expected === null)
      throw new AdminError("PRECONDITION_REQUIRED", 'If-Match: "<revision>" is required');
    const { value, issues } = checkDraftFields(input);
    if ("id" in value && value.id !== rid)
      issues.push(issue("id", "immutable", "the room id cannot change"));
    if (hasErrors(issues)) throw validationFailed(issues);
    await inTx(this.pool, async (c) => {
      const { rows } = await c.query(
        "SELECT * FROM room WHERE id = $1 AND tenant_id = $2 FOR UPDATE",
        [rid, this.cfg.tenantId],
      );
      const cur = rows[0];
      if (!cur) throw new AdminError("NOT_FOUND", `room ${rid} not found`);
      if (expected !== cur.revision)
        throw new AdminError("CONFLICT", `stale revision: current is ${cur.revision}`);
      if (cur.status === "archived") throw new AdminError("CONFLICT", "room is archived");
      const before = rowToDraft(cur);
      const next = { ...before, ...value } as RoomDraft;
      await this.validateFull(next);
      if (next.redisInstance !== before.redisInstance) await this.assertMovable(cur);
      const cols = draftColumns(next);
      const sets = cols.map(([n], i) => `${n} = $${i + 3}`);
      sets.push("revision = revision + 1", "updated_by = $2", "updated_at = now()");
      await c.query(`UPDATE room SET ${sets.join(", ")} WHERE id = $1`, [
        rid,
        actor,
        ...cols.map(([, v]) => v),
      ]);
      await writeAudit(c, {
        actor,
        action: "room.update",
        entity: "room",
        entityId: rid,
        before,
        after: next,
      });
    });
    return this.get(rid);
  }

  /**
   * Moving a published room whose queue is live would split its state across two instances: only
   * rooms that are unpublished, or whose phase is idle/post (or has no state), may move.
   */
  private async assertMovable(cur: Raw): Promise<void> {
    if (cur.status !== "published") return;
    let phase: string | null;
    try {
      phase = await this.redisFor(cur).hget(roomKeys(cur.id as string).state, "phase");
    } catch {
      throw new AdminError("CONFLICT", "cannot verify the room phase: its Valkey instance is down");
    }
    if (phase !== null && phase !== "idle" && phase !== "post")
      throw new AdminError(
        "CONFLICT",
        `cannot change redisInstance while the room is published and live (phase ${phase})`,
      );
  }

  async publish(rid: string, actor: string): Promise<PublishRoomResponse> {
    await this.loadRow(rid);
    return this.publisher.publishDraft(rid, actor);
  }

  async versions(rid: string): Promise<RoomVersionSummary[]> {
    await this.loadRow(rid);
    const { rows } = await this.pool.query(
      `SELECT version, hash, published_at, published_by FROM room_config_version
        WHERE room_id = $1 ORDER BY version DESC`,
      [rid],
    );
    return rows.map((r) => ({
      version: r.version,
      hash: r.hash,
      publishedAt: (r.published_at as Date).toISOString(),
      publishedBy: r.published_by,
    }));
  }

  // ---------- operate ----------
  async live(rid: string): Promise<RoomLive> {
    const row = await this.loadRow(rid);
    const redis = this.redisFor(row);
    const k = roomKeys(rid);
    const [state, seq, bucket, lease, time, statePublished] = await Promise.all([
      redis.hgetall(k.state),
      redis.get(k.seq),
      redis.hgetall(k.bucket),
      redis.get(k.lease),
      redis.time(),
      redis.exists(k.stateJws),
    ]);
    const nowMs = Number(time[0]) * 1000 + Math.floor(Number(time[1]) / 1000);
    const admittedCohort = num(state.admittedCohort);
    const admittedSeq = num(state.admittedSeq);
    const cohortN = num(state.cohortN);
    const seqN = num(seq ?? undefined);
    const updatedAt = num(state.updatedAt);
    const holderEpoch = lease ? lease.lastIndexOf(":") : -1;
    // A room that exists but has no state hash yet reads as idle with zeros (not 404).
    return {
      rid,
      redisInstance: row.redis_instance as string,
      statePublished: statePublished > 0,
      phase: (state.phase ?? "idle") as RoomPhase,
      theta: num(state.theta),
      cohortN,
      admittedCohort,
      admittedSeq,
      seq: seqN,
      waiting: cohortN - admittedCohort + (seqN - admittedSeq),
      redeemed: num(state.redeemed),
      cancelled: num(state.cancelled),
      bucketTokens: num(bucket.tokens),
      bucketCap: num(bucket.cap),
      rateTargetPerMin: Math.round(num(bucket.ratePerMs) * 60_000),
      controller:
        lease && holderEpoch > 0
          ? { holder: lease.slice(0, holderEpoch), epoch: Number(lease.slice(holderEpoch + 1)) }
          : null,
      lastTickAt: updatedAt > 0 ? updatedAt : null,
      tickAgeMs: updatedAt > 0 ? Math.max(0, nowMs - updatedAt) : null,
      t0At: num(state.t0At) > 0 ? num(state.t0At) : null,
    };
  }

  async command(rid: string, body: unknown, user: { id: string; canEnd: boolean }): Promise<void> {
    const row = await this.loadRow(rid);
    const b = (body ?? {}) as Obj;
    if (typeof b.cmd !== "string" || !(COMMANDS as readonly string[]).includes(b.cmd))
      throw validationFailed([issue("cmd", "invalid", COMMANDS.join(" | "))]);
    if (b.reason !== undefined && (typeof b.reason !== "string" || b.reason.length > 500))
      throw validationFailed([issue("reason", "invalid", "string up to 500 chars")]);
    const req = b as unknown as RoomCommandRequest;
    if (req.cmd === "post" && !user.canEnd)
      throw new AdminError("FORBIDDEN", "ending a room needs rooms.end");
    const msg = { cmd: req.cmd, by: user.id, at: Date.now(), reason: req.reason ?? null };
    await this.redisFor(row).rpush(roomKeys(rid).cmds, JSON.stringify(msg));
    await writeAudit(this.pool, {
      actor: user.id,
      action: "room.command",
      entity: "room",
      entityId: rid,
      after: msg,
    });
  }

  async setOutflow(rid: string, body: unknown, actor: string): Promise<PublishRoomResponse> {
    const perMin = (body as OutflowRequest | null)?.perMin;
    if (!Number.isInteger(perMin) || (perMin as number) < 1 || (perMin as number) > 1_000_000)
      throw validationFailed([issue("perMin", "invalid", "integer in 1..1000000")]);
    const row = await this.loadRow(rid);
    const dyn = row.dynamic_outflow as { minPerMin: number; maxPerMin: number } | null;
    if (dyn && ((perMin as number) < dyn.minPerMin || (perMin as number) > dyn.maxPerMin))
      throw validationFailed([
        issue(
          "perMin",
          PER_MIN_RANGE,
          `must be within dynamicOutflow [${dyn.minPerMin}, ${dyn.maxPerMin}]`,
        ),
      ]);
    if ((row.bucket_burst_sec as number) * (perMin as number) < 60)
      throw validationFailed([
        issue(
          "perMin",
          BUCKET_CAPACITY,
          `bucketBurstSec (${row.bucket_burst_sec}) × perMin must be >= 60`,
        ),
      ]);
    return this.publisher.publishPatched(
      rid,
      actor,
      "room.outflow",
      { outflowPerMin: perMin as number },
      async (c) => {
        await c.query(
          `UPDATE room SET outflow_per_min = $2, revision = revision + 1, updated_by = $3,
                  updated_at = now() WHERE id = $1`,
          [rid, perMin, actor],
        );
        await writeAudit(c, {
          actor,
          action: "room.outflow.set",
          entity: "room",
          entityId: rid,
          before: { perMin: row.outflow_per_min },
          after: { perMin },
        });
      },
      { outflowPerMin: perMin as number },
    );
  }

  async setBroadcast(rid: string, body: unknown, actor: string): Promise<PublishRoomResponse> {
    const msg = (body as BroadcastRequest | null)?.message;
    const ok =
      msg === null ||
      (typeof msg === "object" &&
        msg !== undefined &&
        typeof msg.en === "string" &&
        typeof msg.ar === "string" &&
        msg.en.length <= 500 &&
        msg.ar.length <= 500);
    if (!ok) throw validationFailed([issue("message", "invalid", "{en, ar} (<= 500) or null")]);
    const row = await this.loadRow(rid);
    return this.publisher.publishPatched(
      rid,
      actor,
      "room.broadcast",
      { message: msg ?? null },
      async (c) => {
        await c.query(
          `UPDATE room SET message_en = $2, message_ar = $3, revision = revision + 1,
                  updated_by = $4, updated_at = now() WHERE id = $1`,
          [rid, msg?.en ?? null, msg?.ar ?? null, actor],
        );
        await writeAudit(c, {
          actor,
          action: "room.broadcast.set",
          entity: "room",
          entityId: rid,
          before: { en: row.message_en, ar: row.message_ar },
          after: msg,
        });
      },
      { message: msg ?? null },
    );
  }

  async stats(rid: string, from?: string, to?: string): Promise<RoomStatsPoint[]> {
    await this.loadRow(rid);
    const toMs = to ? Date.parse(to) : Date.now();
    const fromMs = from ? Date.parse(from) : toMs - 3600_000;
    if (Number.isNaN(toMs) || Number.isNaN(fromMs))
      throw validationFailed([issue("from", "invalid", "from/to must be ISO-8601")]);
    const { rows } = await this.pool.query(
      `SELECT * FROM room_stats_minute WHERE room_id = $1 AND minute >= $2 AND minute <= $3
        ORDER BY minute LIMIT 5000`,
      [rid, new Date(fromMs), new Date(toMs)],
    );
    return rows.map((r) => ({
      minute: (r.minute as Date).toISOString(),
      enqueued: r.enqueued,
      redeemed: r.redeemed,
      cancelled: r.cancelled,
      redeemThrottled: r.redeem_throttled,
      queueSize: r.queue_size,
      outflowTarget: r.outflow_target,
      outflowEff: r.outflow_eff,
    }));
  }
}
