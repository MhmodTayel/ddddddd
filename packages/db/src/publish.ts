import type {
  ConnectorRoomConfig,
  IntegrationConfigSnapshot,
  RoomConfigSnapshot,
} from "@flowgate/protocol";
import { JWS_TYP } from "@flowgate/protocol";
import { type Keyring, signJws } from "@flowgate/protocol/node";
import { CONFIG_CHANNEL, configPush } from "@flowgate/redis-scripts";
import type { Redis } from "ioredis";
import type { Pool } from "pg";
import { countActiveInviteLists, rebuildInvitesSet } from "./invites.ts";
import { type Db, getIntegration, getRoom, writeAudit } from "./repos.ts";
import { buildRoomSnapshot, ConfigValidationError, type RoomRow, sha256Hex } from "./snapshot.ts";

export class PublishError extends Error {
  constructor(
    readonly code: "ROOM_NOT_FOUND" | "INTEGRATION_NOT_FOUND" | "ROOM_ARCHIVED" | "INVALID",
    message: string,
  ) {
    super(message);
    this.name = "PublishError";
  }
}

export interface PublishRoomResult {
  rid: string;
  version: number;
  hash: string;
  snapshot: RoomConfigSnapshot;
  /** false = PostgreSQL is committed but Redis was not updated: call `republishRoom`. */
  redisPushed: boolean;
  redisError?: string;
}

/**
 * Writes the config key (compare-and-set on `version`, review H14: an older or equal snapshot never
 * overwrites a newer one) and announces it. Idempotent. Returns whether Redis was written.
 */
export async function pushSnapshotToRedis(
  redis: Redis,
  snapshot: RoomConfigSnapshot,
): Promise<boolean> {
  const wrote = await configPush(redis, {
    rid: snapshot.rid,
    version: snapshot.version,
    json: JSON.stringify(snapshot),
  });
  await redis.publish(CONFIG_CHANNEL, snapshot.rid);
  return wrote;
}

async function tryPush(pool: Pool, redis: Redis, snapshot: RoomConfigSnapshot) {
  try {
    // The invite set goes first: the data plane must not see an invite room without its invites.
    if (snapshot.access === "invite") await rebuildInvitesSet(pool, redis, snapshot.rid);
    await pushSnapshotToRedis(redis, snapshot);
    return { redisPushed: true } as const;
  } catch (err) {
    return {
      redisPushed: false,
      redisError: err instanceof Error ? err.message : String(err),
    } as const;
  }
}

export interface PublishRoomOptions {
  /**
   * The RoomDraft at publish time, stored in `room_config_version.draft` (the console diffs against
   * it). A function is called inside the publish transaction after the room row is locked, so the
   * stored draft matches the published snapshot exactly. Omitted → null (older callers).
   */
  draft?: object | ((db: Db) => Promise<object>);
}

/**
 * Publishes the room's next config version. PostgreSQL first (one transaction), Redis after
 * commit, so PostgreSQL is never behind Redis. On Redis failure the result says so.
 * `redis` must be the connection of the room's own Valkey instance.
 */
export async function publishRoom(
  pool: Pool,
  redis: Redis,
  rid: string,
  actor: string,
  opts: PublishRoomOptions = {},
): Promise<PublishRoomResult> {
  const client = await pool.connect();
  let snapshot: RoomConfigSnapshot;
  let hash: string;
  try {
    await client.query("BEGIN");
    const room = await getRoom(client, rid, true);
    if (!room) throw new PublishError("ROOM_NOT_FOUND", `room ${rid} not found`);
    if (room.status === "archived")
      throw new PublishError("ROOM_ARCHIVED", `room ${rid} is archived`);
    const version = room.version + 1;
    snapshot = buildRoomSnapshot(room, version);
    if (snapshot.access === "invite" && (await countActiveInviteLists(client, rid)) === 0)
      throw new ConfigValidationError(rid, [
        "access.noLists: an invite-only room needs at least one invite list before it is published",
      ]);
    const json = JSON.stringify(snapshot);
    hash = sha256Hex(json);
    const draft = typeof opts.draft === "function" ? await opts.draft(client) : opts.draft;
    await client.query(
      `INSERT INTO room_config_version (room_id, version, snapshot, hash, published_by, draft)
       VALUES ($1,$2,$3::jsonb,$4,$5,$6::jsonb)`,
      [rid, version, json, hash, actor, draft === undefined ? null : JSON.stringify(draft)],
    );
    await client.query(
      "UPDATE room SET version = $2, status = 'published', updated_at = now() WHERE id = $1",
      [rid, version],
    );
    await writeAudit(client, {
      actor,
      action: "room.publish",
      entity: "room",
      entityId: rid,
      tenantId: room.tenantId,
      before: { version: room.version, status: room.status },
      after: { version, status: "published", hash },
    });
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
  const pushed = await tryPush(pool, redis, snapshot);
  return { rid, version: snapshot.version, hash, snapshot, ...pushed };
}

/** Idempotent re-push of the latest stored version to Redis (after a failed publish). */
export async function republishRoom(
  pool: Pool,
  redis: Redis,
  rid: string,
): Promise<PublishRoomResult> {
  const { rows } = await pool.query(
    `SELECT version, snapshot, hash FROM room_config_version
      WHERE room_id = $1 ORDER BY version DESC LIMIT 1`,
    [rid],
  );
  const row = rows[0];
  if (!row) throw new PublishError("ROOM_NOT_FOUND", `room ${rid} has no published version`);
  const snapshot = row.snapshot as RoomConfigSnapshot;
  const pushed = await tryPush(pool, redis, snapshot);
  return { rid, version: row.version, hash: row.hash, snapshot, ...pushed };
}

// ---------- integrations ----------
export interface PublishIntegrationResult {
  iid: string;
  version: number;
  hash: string;
  jws: string;
  snapshot: IntegrationConfigSnapshot;
}

export function toConnectorRoom(r: RoomRow, cookieDomain: string | null): ConnectorRoomConfig {
  return {
    rid: r.id,
    enabled: r.enabled,
    mode: r.mode,
    sessionValidityMin: r.sessionValidityMin,
    sessionMode: r.sessionMode,
    cookieDomain,
    singleUseAdmission: r.singleUseAdmission,
    consumeFailPolicy: r.failPolicy,
    identityRequired: r.identityPolicy === "required",
    identityHandoff: r.identityPolicy !== "none",
    linkedRoomIds: r.linkedRoomIds,
    safetyNet:
      r.mode === "safety_net" && r.safetyNet
        ? {
            timeoutPolicy: r.safetyNet.timeoutPolicy,
            timeoutSessionMin: r.safetyNet.timeoutSessionMin,
            tryPassTimeoutMs: r.safetyNet.tryPassTimeoutMs,
          }
        : null,
  };
}

/**
 * Snapshots an integration's stored rules plus the rooms they reference (and rooms linked to
 * those), signs it with the active snapshot key, and stores the next version.
 */
export async function publishIntegration(
  pool: Pool,
  iid: string,
  actor: string,
  snapshotKeyring: Keyring,
): Promise<PublishIntegrationResult> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const integ = await getIntegration(client, iid, true);
    if (!integ) throw new PublishError("INTEGRATION_NOT_FOUND", `integration ${iid} not found`);
    if (!integ.queueBaseUrl)
      throw new PublishError("INVALID", `integration ${iid} has no queue_base_url`);
    const { rows: vr } = await client.query(
      "SELECT COALESCE(MAX(version), 0) AS v FROM integration_config_version WHERE integration_id = $1",
      [iid],
    );
    const version = Number(vr[0].v) + 1;

    const rooms: Record<string, ConnectorRoomConfig> = {};
    const pending = integ.rules.map((r) => r.action.rid);
    while (pending.length > 0) {
      const rid = pending.pop() as string;
      if (rooms[rid]) continue;
      const room = await getRoom(client, rid);
      if (!room) throw new PublishError("INVALID", `rule references unknown room ${rid}`);
      if (room.tenantId !== integ.tenantId)
        throw new PublishError("INVALID", `room ${rid} belongs to another tenant`);
      rooms[rid] = toConnectorRoom(room, integ.cookieDomain);
      pending.push(...room.linkedRoomIds);
    }

    const snapshot: IntegrationConfigSnapshot = {
      v: 1,
      iid,
      version,
      queueBaseUrl: integ.queueBaseUrl,
      rooms,
      rules: integ.rules,
      publishedAt: new Date().toISOString(),
    };
    const jws = signJws(snapshot, {
      typ: JWS_TYP.snapshot,
      kid: snapshotKeyring.active.kid,
      privateKey: snapshotKeyring.active.privateKey,
    });
    const hash = sha256Hex(JSON.stringify(snapshot));
    await client.query(
      `INSERT INTO integration_config_version (integration_id, version, snapshot, jws, hash, published_by)
       VALUES ($1,$2,$3::jsonb,$4,$5,$6)`,
      [iid, version, JSON.stringify(snapshot), jws, hash, actor],
    );
    await writeAudit(client, {
      actor,
      action: "integration.publish",
      entity: "integration",
      entityId: iid,
      tenantId: integ.tenantId,
      after: { version, hash },
    });
    await client.query("COMMIT");
    return { iid, version, hash, jws, snapshot };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export { ConfigValidationError };
