import {
  ACCESS_RULE_COLUMNS,
  type AccessRuleRow,
  loadSnapshotAccessRules,
  queryAbuseReport,
  rowToAccessRule,
  ruleHitsLastHour,
  writeAudit,
} from "@flowgate/db";
import type {
  AbuseReport,
  AccessRuleInput,
  AccessRuleRecord,
  RepublishResult,
} from "@flowgate/protocol";
import { Inject, Injectable } from "@nestjs/common";
import type { Pool, PoolClient } from "pg";
import type { Logger } from "pino";
import type { AdminConfig } from "../config.ts";
import { AdminError, issue, validationFailed } from "../errors.ts";
import { RoomPublisher } from "../rooms/publisher.ts";
import { CONFIG, LOGGER, POOL } from "../tokens.ts";
import { inTx, parseIfMatch, type WithRepublish } from "../util.ts";
import { parseAccessRuleInput } from "./validate.ts";

/** Upper bound on rules per tenant: every rule rides inside each room's config snapshot. */
export const MAX_RULES_PER_TENANT = 200;
const MAX_ABUSE_RANGE_MS = 24 * 3600_000;

const mergeRepublish = (a: RepublishResult, b: RepublishResult): RepublishResult => ({
  republishedRoomIds: [...new Set([...a.republishedRoomIds, ...b.republishedRoomIds])],
  failedRoomIds: [...new Set([...a.failedRoomIds, ...b.failedRoomIds])],
});

@Injectable()
export class RulesService {
  constructor(
    @Inject(POOL) private readonly pool: Pool,
    @Inject(CONFIG) private readonly cfg: AdminConfig,
    @Inject(RoomPublisher) private readonly publisher: RoomPublisher,
    @Inject(LOGGER) private readonly log: Logger,
  ) {}

  private toRecord(row: AccessRuleRow, hits: Map<string, number>): AccessRuleRecord {
    const { id, action, conditions, expiresAt, note } = row.rule;
    return {
      id,
      roomId: row.roomId,
      priority: row.priority,
      action,
      conditions,
      expiresAt,
      note,
      revision: row.revision,
      createdAt: row.createdAt.toISOString(),
      createdBy: row.createdBy ?? "",
      recentHits: hits.get(id) ?? 0,
    };
  }

  private async records(rows: AccessRuleRow[]): Promise<AccessRuleRecord[]> {
    const hits = await ruleHitsLastHour(
      this.pool,
      rows.map((r) => r.rule.id),
    );
    return rows.map((r) => this.toRecord(r, hits));
  }

  private async assertRoom(rid: string, path = "roomId"): Promise<void> {
    const { rows } = await this.pool.query("SELECT 1 FROM room WHERE id = $1 AND tenant_id = $2", [
      rid,
      this.cfg.tenantId,
    ]);
    if (!rows[0])
      throw validationFailed([issue(path, "unknown_room", `room ${rid} does not exist`)]);
  }

  private parseId(id: string): string {
    if (!/^\d{1,18}$/.test(id)) throw new AdminError("NOT_FOUND", `access rule ${id} not found`);
    return id;
  }

  /** Room-scoped query returns the room's own rules plus the tenant-wide ones that also apply. */
  async list(roomId?: string): Promise<AccessRuleRecord[]> {
    const args: unknown[] = [this.cfg.tenantId];
    let where = "tenant_id = $1";
    if (roomId) {
      args.push(roomId);
      where += " AND (room_id = $2 OR room_id IS NULL)";
    }
    const { rows } = await this.pool.query(
      `SELECT ${ACCESS_RULE_COLUMNS} FROM access_rule WHERE ${where} ORDER BY priority, id`,
      args,
    );
    return this.records(rows.map(rowToAccessRule));
  }

  private requireIfMatch(ifMatch: string | undefined): number {
    const expected = parseIfMatch(ifMatch);
    if (expected === null)
      throw new AdminError("PRECONDITION_REQUIRED", 'If-Match: "<revision>" is required');
    return expected;
  }

  private assertRevision(cur: AccessRuleRow, expected: number): void {
    if (expected !== cur.revision)
      throw new AdminError("CONFLICT", `stale revision: current is ${cur.revision}`);
  }

  private async load(c: Pick<Pool, "query">, id: string, lock = false): Promise<AccessRuleRow> {
    const { rows } = await c.query(
      `SELECT ${ACCESS_RULE_COLUMNS} FROM access_rule WHERE id = $1 AND tenant_id = $2${lock ? " FOR UPDATE" : ""}`,
      [this.parseId(id), this.cfg.tenantId],
    );
    if (!rows[0]) throw new AdminError("NOT_FOUND", `access rule ${id} not found`);
    return rowToAccessRule(rows[0]);
  }

  private parse(body: unknown): AccessRuleInput {
    const { value, issues } = parseAccessRuleInput(body);
    if (issues.some((i) => i.severity === "error")) throw validationFailed(issues);
    return value;
  }

  async create(body: unknown, actor: string): Promise<WithRepublish<AccessRuleRecord>> {
    const input = this.parse(body);
    if (input.roomId) await this.assertRoom(input.roomId);
    const id = await inTx(this.pool, async (c) => {
      const n = await c.query("SELECT count(*)::int AS n FROM access_rule WHERE tenant_id = $1", [
        this.cfg.tenantId,
      ]);
      if (n.rows[0].n >= MAX_RULES_PER_TENANT)
        throw validationFailed([
          issue("", "limit", `at most ${MAX_RULES_PER_TENANT} access rules per tenant`),
        ]);
      const { rows } = await c.query(
        `INSERT INTO access_rule (tenant_id, room_id, priority, action, conditions, expires_at, note, created_by)
         VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8) RETURNING id::text AS id`,
        [
          this.cfg.tenantId,
          input.roomId,
          input.priority,
          input.action,
          JSON.stringify(input.conditions),
          input.expiresAt,
          input.note,
          actor,
        ],
      );
      const rid = rows[0].id as string;
      await writeAudit(c, {
        actor,
        action: "access_rule.create",
        entity: "access_rule",
        entityId: rid,
        after: input,
      });
      return rid;
    });
    const republish = await this.republish(input.roomId, actor);
    return { value: await this.recordOf(id), republish };
  }

  async update(
    id: string,
    body: unknown,
    ifMatch: string | undefined,
    actor: string,
  ): Promise<WithRepublish<AccessRuleRecord>> {
    const expected = this.requireIfMatch(ifMatch);
    const input = this.parse(body);
    if (input.roomId) await this.assertRoom(input.roomId);
    const before = await inTx(this.pool, async (c) => {
      const cur = await this.load(c, id, true);
      this.assertRevision(cur, expected);
      await c.query(
        `UPDATE access_rule SET room_id = $2, priority = $3, action = $4, conditions = $5::jsonb,
                expires_at = $6, note = $7, revision = revision + 1 WHERE id = $1`,
        [
          id,
          input.roomId,
          input.priority,
          input.action,
          JSON.stringify(input.conditions),
          input.expiresAt,
          input.note,
        ],
      );
      await writeAudit(c, {
        actor,
        action: "access_rule.update",
        entity: "access_rule",
        entityId: id,
        before: this.toInput(cur),
        after: input,
      });
      return cur;
    });
    let republish = await this.republish(before.roomId, actor);
    if (input.roomId !== before.roomId)
      republish = mergeRepublish(republish, await this.republish(input.roomId, actor));
    return { value: await this.recordOf(id), republish };
  }

  async remove(id: string, ifMatch: string | undefined, actor: string): Promise<RepublishResult> {
    const expected = this.requireIfMatch(ifMatch);
    const before = await inTx(this.pool, async (c) => {
      const cur = await this.load(c, id, true);
      this.assertRevision(cur, expected);
      await c.query("DELETE FROM access_rule WHERE id = $1", [id]);
      await writeAudit(c, {
        actor,
        action: "access_rule.delete",
        entity: "access_rule",
        entityId: id,
        before: this.toInput(cur),
      });
      return cur;
    });
    return this.republish(before.roomId, actor);
  }

  private toInput(r: AccessRuleRow): AccessRuleInput {
    const { action, conditions, expiresAt, note } = r.rule;
    return { roomId: r.roomId, priority: r.priority, action, conditions, expiresAt, note };
  }

  private async recordOf(id: string): Promise<AccessRuleRecord> {
    const row = await this.load(this.pool, id);
    return (await this.records([row]))[0] as AccessRuleRecord;
  }

  /**
   * Republishes every published room the rule scope covers (roomId null → all published rooms of
   * the tenant) with the room's current rule set, computed inside each publish transaction.
   * Rooms that were never published pick the rules up at their first publish. One room failing
   * does not stop the others: the rule change itself is already committed. A room whose new
   * version is saved but not yet in Redis, or whose publish failed, is reported in
   * `failedRoomIds` and retried in the background (review #86).
   */
  private async republish(roomId: string | null, actor: string): Promise<RepublishResult> {
    const { rows } = await this.pool.query(
      `SELECT id FROM room WHERE tenant_id = $1 AND status = 'published' AND version > 0
          ${roomId ? "AND id = $2" : ""} ORDER BY id`,
      roomId ? [this.cfg.tenantId, roomId] : [this.cfg.tenantId],
    );
    const out: RepublishResult = { republishedRoomIds: [], failedRoomIds: [] };
    for (const r of rows) {
      const rid = r.id as string;
      const publish = () =>
        this.publisher.publishPatched(rid, actor, "room.accessRules", (c: PoolClient) =>
          this.rulesPatch(c, rid),
        );
      try {
        // publishPatched schedules the Redis push retry itself when the push fails.
        (await publish()).redisPushed
          ? out.republishedRoomIds.push(rid)
          : out.failedRoomIds.push(rid);
      } catch (err) {
        out.failedRoomIds.push(rid);
        this.log.error({ rid, err }, "access-rule republish failed; retrying in the background");
        this.publisher.retryInBackground(`access rules ${rid}`, async () => {
          await publish();
          return true;
        });
      }
    }
    return out;
  }

  private async rulesPatch(c: PoolClient, rid: string) {
    return { accessRules: await loadSnapshotAccessRules(c, this.cfg.tenantId, rid) };
  }

  async abuse(rid: string, from?: string, to?: string): Promise<AbuseReport> {
    const { rows } = await this.pool.query("SELECT 1 FROM room WHERE id = $1 AND tenant_id = $2", [
      rid,
      this.cfg.tenantId,
    ]);
    if (!rows[0]) throw new AdminError("NOT_FOUND", `room ${rid} not found`);
    const toMs = to ? Date.parse(to) : Date.now();
    const fromMs = from ? Date.parse(from) : toMs - 3600_000;
    if (Number.isNaN(toMs) || Number.isNaN(fromMs))
      throw validationFailed([issue("from", "invalid", "from/to must be ISO-8601")]);
    if (fromMs >= toMs) throw validationFailed([issue("from", "order", "from must be before to")]);
    if (toMs - fromMs > MAX_ABUSE_RANGE_MS)
      throw validationFailed([issue("from", "range", "at most 24 hours per request")]);
    return queryAbuseReport(this.pool, rid, new Date(fromMs), new Date(toMs));
  }
}
