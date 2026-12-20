import { backfillInviteUsed, saddBatched, sremBatched, writeAudit } from "@flowgate/db";
import {
  type AddInviteEntriesResponse,
  type InviteClaims,
  type InviteListSummary,
  type InviteListType,
  type IssueInviteTokensResponse,
  JWS_TYP,
  type ValidationIssue,
} from "@flowgate/protocol";
import { signJws } from "@flowgate/protocol/node";
import { roomKeys } from "@flowgate/redis-scripts";
import { Inject, Injectable } from "@nestjs/common";
import type { Pool, PoolClient } from "pg";
import type { Logger } from "pino";
import type { AdminConfig } from "../config.ts";
import { AdminError, issue, validationFailed } from "../errors.ts";
import { RedisRouter } from "../redis/redis-router.ts";
import { RoomPublisher } from "../rooms/publisher.ts";
import { CONFIG, LOGGER, POOL } from "../tokens.ts";
import { inTx } from "../util.ts";
import { generateCode, inviteHash, newTokenKey, normalizeCode } from "./hash.ts";

/** Max entries or tokens per call (admin.ts "Wave 6 rules"). */
export const MAX_INVITES_PER_CALL = 50_000;
const INSERT_BATCH = 5000;
const LIST_TYPES: readonly InviteListType[] = ["code", "token", "userId"];
const DAY_SEC = 86_400;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
// biome-ignore lint/suspicious/noExplicitAny: raw pg row
type Raw = Record<string, any>;

interface ListRow {
  id: string;
  roomId: string;
  type: InviteListType;
  name: string;
  createdAt: Date;
  createdBy: string;
}

@Injectable()
export class InvitesService {
  constructor(
    @Inject(POOL) private readonly pool: Pool,
    @Inject(CONFIG) private readonly cfg: AdminConfig,
    @Inject(RedisRouter) private readonly redis: RedisRouter,
    @Inject(RoomPublisher) private readonly publisher: RoomPublisher,
    @Inject(LOGGER) private readonly log: Logger,
  ) {}

  private pepper(): Uint8Array {
    if (!this.cfg.hashPepper)
      throw new AdminError("INTERNAL", "FLOWGATE_HASH_PEPPER is not configured");
    return this.cfg.hashPepper;
  }

  private async loadRoom(rid: string): Promise<Raw> {
    const { rows } = await this.pool.query(
      "SELECT id, end_at FROM room WHERE id = $1 AND tenant_id = $2",
      [rid, this.cfg.tenantId],
    );
    if (!rows[0]) throw new AdminError("NOT_FOUND", `room ${rid} not found`);
    return rows[0];
  }

  private async loadList(db: Pick<Pool, "query">, id: string, lock = false): Promise<ListRow> {
    const notFound = new AdminError("NOT_FOUND", `invite list ${id} not found`);
    if (!/^\d{1,18}$/.test(id)) throw notFound;
    const { rows } = await db.query(
      `SELECT l.id::text AS id, l.room_id, l.type, l.name, l.created_at, l.created_by
         FROM invite_list l JOIN room r ON r.id = l.room_id
        WHERE l.id = $1 AND l.deleted_at IS NULL AND r.tenant_id = $2${lock ? " FOR UPDATE OF l" : ""}`,
      [id, this.cfg.tenantId],
    );
    const x = rows[0];
    if (!x) throw notFound;
    return {
      id: x.id,
      roomId: x.room_id,
      type: x.type,
      name: x.name,
      createdAt: x.created_at,
      createdBy: x.created_by,
    };
  }

  // ---------- Redis sync ----------
  private invitesKey = (rid: string) => roomKeys(rid).invites;

  /** SADDs new hashes; on failure the change is kept (PostgreSQL) and the SADD retried. */
  private async redisAdd(rid: string, hashes: string[]): Promise<void> {
    if (hashes.length === 0) return;
    const run = async () =>
      saddBatched(
        await this.redis.forRoom(rid),
        this.invitesKey(rid),
        await this.stillActive(rid, hashes),
      );
    try {
      await saddBatched(await this.redis.forRoom(rid), this.invitesKey(rid), hashes);
    } catch (err) {
      this.log.warn({ rid, err }, "invite SADD failed; retrying in the background");
      this.publisher.retryInBackground(`invites add ${rid}`, async () => {
        await run();
        return true;
      });
    }
  }

  private async redisRemove(rid: string, hashes: string[]): Promise<void> {
    if (hashes.length === 0) return;
    const run = async () =>
      sremBatched(await this.redis.forRoom(rid), this.invitesKey(rid), hashes);
    try {
      await run();
    } catch (err) {
      this.log.warn({ rid, err }, "invite SREM failed; retrying in the background");
      this.publisher.retryInBackground(`invites remove ${rid}`, async () => {
        await run();
        return true;
      });
    }
  }

  /** The subset of `hashes` still in an active list as unused (a retry must not resurrect deletions). */
  private async stillActive(rid: string, hashes: string[]): Promise<string[]> {
    const { rows } = await this.pool.query(
      `SELECT DISTINCT e.key_hash FROM invite_entry e JOIN invite_list l ON l.id = e.list_id
        WHERE l.room_id = $1 AND l.deleted_at IS NULL AND e.used_at IS NULL AND e.key_hash = ANY($2)`,
      [rid, hashes],
    );
    return rows.map((r) => r.key_hash as string);
  }

  // ---------- reads ----------
  async list(rid: string): Promise<InviteListSummary[]> {
    await this.loadRoom(rid);
    try {
      // Invites the data plane consumed are gone from the Redis set: record them as used.
      await backfillInviteUsed(this.pool, await this.redis.forRoom(rid), rid);
    } catch (err) {
      this.log.warn({ rid, err }, "could not backfill used invites; showing recorded counts");
    }
    const { rows } = await this.pool.query(
      `SELECT l.id::text AS id, l.room_id, l.type, l.name, l.created_at, l.created_by,
              count(e.key_hash)::int AS entries, count(e.used_at)::int AS used
         FROM invite_list l LEFT JOIN invite_entry e ON e.list_id = l.id
        WHERE l.room_id = $1 AND l.deleted_at IS NULL
        GROUP BY l.id ORDER BY l.id`,
      [rid],
    );
    return rows.map((x) => ({
      id: x.id,
      roomId: x.room_id,
      type: x.type,
      name: x.name,
      entries: x.entries,
      used: x.used,
      createdAt: (x.created_at as Date).toISOString(),
      createdBy: x.created_by,
    }));
  }

  private async summary(id: string): Promise<InviteListSummary> {
    const l = await this.loadList(this.pool, id);
    const found = (await this.list(l.roomId)).find((s) => s.id === id);
    return found as InviteListSummary;
  }

  // ---------- writes ----------
  async createList(rid: string, body: unknown, actor: string): Promise<InviteListSummary> {
    await this.loadRoom(rid);
    const issues: ValidationIssue[] = [];
    const b = isObj(body) ? body : {};
    if (!isObj(body)) issues.push(issue("", "type", "body must be a JSON object"));
    for (const k of Object.keys(b))
      if (k !== "type" && k !== "name") issues.push(issue(k, "unknown_field", "unknown field"));
    if (!LIST_TYPES.includes(b.type as InviteListType))
      issues.push(issue("type", "invalid", "code | token | userId"));
    const name = typeof b.name === "string" ? b.name.trim() : "";
    if (name === "" || name.length > 120) issues.push(issue("name", "invalid", "1..120 chars"));
    if (issues.length > 0) throw validationFailed(issues);
    const id = await inTx(this.pool, async (c) => {
      const { rows } = await c.query(
        `INSERT INTO invite_list (room_id, type, name, created_by) VALUES ($1,$2,$3,$4)
         RETURNING id::text AS id`,
        [rid, b.type, name, actor],
      );
      const lid = rows[0].id as string;
      await writeAudit(c, {
        actor,
        action: "invite_list.create",
        entity: "invite_list",
        entityId: lid,
        after: { roomId: rid, type: b.type, name },
      });
      return lid;
    });
    return this.summary(id);
  }

  private parseKeys(
    body: unknown,
    type: InviteListType,
  ): { generate: number } | { keys: string[] } {
    if (!isObj(body)) throw validationFailed([issue("", "type", "body must be a JSON object")]);
    for (const k of Object.keys(body))
      if (k !== "generate" && k !== "keys")
        throw validationFailed([issue(k, "unknown_field", "unknown field")]);
    if ((body.generate === undefined) === (body.keys === undefined))
      throw validationFailed([issue("", "invalid", "give exactly one of generate or keys")]);
    if (body.generate !== undefined) {
      if (type !== "code")
        throw validationFailed([issue("generate", "invalid", "only code lists can generate")]);
      const n = body.generate;
      if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > MAX_INVITES_PER_CALL)
        throw validationFailed([
          issue("generate", "invalid", `integer in 1..${MAX_INVITES_PER_CALL}`),
        ]);
      return { generate: n };
    }
    const keys = body.keys;
    if (!Array.isArray(keys) || keys.length < 1 || keys.length > MAX_INVITES_PER_CALL)
      throw validationFailed([
        issue("keys", "invalid", `an array of 1..${MAX_INVITES_PER_CALL} strings`),
      ]);
    const bad = keys.findIndex((k) => {
      if (typeof k !== "string") return true;
      const v = type === "code" ? normalizeCode(k) : k;
      return v === "" || v.length > (type === "code" ? 64 : 128);
    });
    if (bad >= 0)
      throw validationFailed([
        issue(
          `keys[${bad}]`,
          "invalid",
          "a non-empty string (codes up to 64, user ids up to 128 chars)",
        ),
      ]);
    return { keys: keys as string[] };
  }

  /** Inserts hashes, returning the ones that were new to the list. */
  private async insertHashes(
    c: PoolClient,
    listId: string,
    hashes: string[],
  ): Promise<Set<string>> {
    const inserted = new Set<string>();
    for (let i = 0; i < hashes.length; i += INSERT_BATCH) {
      const { rows } = await c.query(
        `INSERT INTO invite_entry (list_id, key_hash) SELECT $1::bigint, unnest($2::text[])
         ON CONFLICT DO NOTHING RETURNING key_hash`,
        [listId, hashes.slice(i, i + INSERT_BATCH)],
      );
      for (const r of rows) inserted.add(r.key_hash as string);
    }
    return inserted;
  }

  async addEntries(
    listId: string,
    body: unknown,
    actor: string,
  ): Promise<AddInviteEntriesResponse> {
    const list = await this.loadList(this.pool, listId);
    if (list.type === "token")
      throw validationFailed([issue("", "invalid", "token lists are filled by POST /tokens")]);
    const pepper = this.pepper();
    const parsed = this.parseKeys(body, list.type);
    // hash → raw code (generated codes are returned once; imported keys are never echoed).
    const byHash = new Map<string, string>();
    let requested: number;
    if ("generate" in parsed) {
      requested = parsed.generate;
      while (byHash.size < requested) {
        const code = generateCode();
        byHash.set(inviteHash(pepper, list.roomId, "code", code), code);
      }
    } else {
      requested = parsed.keys.length;
      for (const k of parsed.keys) {
        const key = list.type === "code" ? normalizeCode(k) : k;
        byHash.set(inviteHash(pepper, list.roomId, list.type, key), "");
      }
    }
    const added = await inTx(this.pool, async (c) => {
      await this.loadList(c, listId, true); // fails if the list was deleted meanwhile
      const inserted = await this.insertHashes(c, listId, [...byHash.keys()]);
      await writeAudit(c, {
        actor,
        action: "invite_list.entries.add",
        entity: "invite_list",
        entityId: listId,
        after: {
          roomId: list.roomId,
          type: list.type,
          mode: "generate" in parsed ? "generate" : "import",
          requested,
          added: inserted.size,
        },
      });
      return inserted;
    });
    await this.redisAdd(list.roomId, [...added]);
    const out: AddInviteEntriesResponse = { added: added.size, duplicates: requested - added.size };
    if ("generate" in parsed) out.codes = [...added].map((h) => byHash.get(h) as string);
    return out;
  }

  async issueTokens(
    listId: string,
    body: unknown,
    actor: string,
  ): Promise<IssueInviteTokensResponse> {
    const list = await this.loadList(this.pool, listId);
    if (list.type !== "token")
      throw validationFailed([issue("", "invalid", "only token lists issue tokens")]);
    if (!isObj(body)) throw validationFailed([issue("", "type", "body must be a JSON object")]);
    const issues: ValidationIssue[] = [];
    for (const k of Object.keys(body))
      if (k !== "count" && k !== "exp") issues.push(issue(k, "unknown_field", "unknown field"));
    const count = body.count;
    if (
      typeof count !== "number" ||
      !Number.isInteger(count) ||
      count < 1 ||
      count > MAX_INVITES_PER_CALL
    )
      issues.push(issue("count", "invalid", `integer in 1..${MAX_INVITES_PER_CALL}`));
    if (body.exp !== undefined && (typeof body.exp !== "number" || !Number.isInteger(body.exp)))
      issues.push(issue("exp", "invalid", "unix seconds (integer)"));
    if (issues.length > 0) throw validationFailed(issues);

    const pepper = this.pepper();
    const keyring = this.cfg.inviteKeyring;
    if (!keyring) throw new AdminError("INTERNAL", "FLOWGATE_KEYS_INVITE is not configured");
    const origin = this.cfg.queuePageOrigin;
    if (!origin) throw new AdminError("INTERNAL", "ADMIN_QUEUE_PAGE_ORIGIN is not configured");

    const room = await this.loadRoom(list.roomId);
    const nowSec = Math.floor(Date.now() / 1000);
    const maxExp = room.end_at
      ? Math.floor((room.end_at as Date).getTime() / 1000) + DAY_SEC
      : null;
    const exp = (body.exp as number | undefined) ?? maxExp;
    if (exp === null || exp === undefined)
      throw validationFailed([issue("exp", "required", "the room has no endAt: give exp")]);
    if (exp <= nowSec) throw validationFailed([issue("exp", "range", "must be in the future")]);
    if (maxExp !== null && exp > maxExp)
      throw validationFailed([issue("exp", "range", "must be <= the room's endAt + 1 day")]);

    const links: string[] = [];
    const hashes: string[] = [];
    for (let i = 0; i < (count as number); i++) {
      const ih = inviteHash(pepper, list.roomId, "token", newTokenKey());
      const claims: InviteClaims = { rid: list.roomId, ih, exp, iat: nowSec };
      const token = signJws(claims, {
        typ: JWS_TYP.invite,
        kid: keyring.active.kid,
        privateKey: keyring.active.privateKey,
      });
      hashes.push(ih);
      links.push(`${origin}/?rid=${encodeURIComponent(list.roomId)}&inv=${token}`);
    }
    await inTx(this.pool, async (c) => {
      await this.loadList(c, listId, true);
      await this.insertHashes(c, listId, hashes);
      await writeAudit(c, {
        actor,
        action: "invite_list.tokens.issue",
        entity: "invite_list",
        entityId: listId,
        after: { roomId: list.roomId, count, exp, kid: keyring.active.kid },
      });
    });
    await this.redisAdd(list.roomId, hashes);
    return { links };
  }

  async removeList(listId: string, actor: string): Promise<void> {
    const list = await inTx(this.pool, async (c) => {
      const l = await this.loadList(c, listId, true);
      const n = await c.query("SELECT count(*)::int AS n FROM invite_entry WHERE list_id = $1", [
        listId,
      ]);
      await c.query("UPDATE invite_list SET deleted_at = now() WHERE id = $1", [listId]);
      await writeAudit(c, {
        actor,
        action: "invite_list.delete",
        entity: "invite_list",
        entityId: listId,
        before: { roomId: l.roomId, type: l.type, name: l.name, entries: n.rows[0].n },
      });
      return l;
    });
    // Hashes that no other active list of the room still holds leave the Redis set.
    let after = "";
    for (;;) {
      const { rows } = await this.pool.query(
        `SELECT e.key_hash FROM invite_entry e
          WHERE e.list_id = $1 AND e.used_at IS NULL AND e.key_hash > $3
            AND NOT EXISTS (SELECT 1 FROM invite_entry o JOIN invite_list l2 ON l2.id = o.list_id
                             WHERE l2.room_id = $2 AND l2.deleted_at IS NULL AND o.key_hash = e.key_hash)
          ORDER BY e.key_hash LIMIT 10000`,
        [listId, list.roomId, after],
      );
      if (rows.length === 0) break;
      const hashes = rows.map((r) => r.key_hash as string);
      await this.redisRemove(list.roomId, hashes);
      after = hashes[hashes.length - 1] as string;
      if (rows.length < 10000) break;
    }
  }
}
