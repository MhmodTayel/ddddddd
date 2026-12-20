import type { IntegrationRule } from "@flowgate/protocol";
import type { Pool, PoolClient } from "pg";
import { loadSnapshotAccessRules } from "./accessRules.ts";
import { currentAuditContext } from "./audit-context.ts";
import type { RoomRow } from "./snapshot.ts";

/** Anything that can run a query: a Pool or a transaction's PoolClient. */
export type Db = Pick<Pool | PoolClient, "query">;

// ---------- rooms ----------
const ROOM_SELECT = `
  SELECT r.id, r.tenant_id, r.display_name_en, r.display_name_ar, r.venue_en, r.venue_ar,
         r.status, r.enabled, r.mode, r.prequeue_start_at, r.start_at, r.end_at,
         r.outflow_per_min, r.tick_ms, r.bucket_burst_sec, r.session_validity_min, r.session_mode,
         r.queue_number_validity_sec, r.max_redirects_per_qid, r.item_ttl_sec, r.admission_ttl_sec,
         r.noshow_comp, r.noshow_alpha, r.noshow_beta, r.identity_policy, r.captcha_mode,
         r.captcha_site_key, r.pow_enabled, r.pow_diff, r.fail_policy, r.target_url_allowlist,
         r.after_redirect_url, r.layout_id, l.published_version AS layout_published_version,
         r.default_locale, r.users_ahead_cap, r.show_users_ahead, r.poll_after_sec,
         r.single_use_admission, r.linked_room_ids, r.message_en, r.message_ar, r.safety_net, r.attested_pow_diff,
         r.access_mode, r.dynamic_outflow, r.concurrency_cap, r.notify, r.tazkarti_event_id, r.version
    FROM room r LEFT JOIN layout l ON l.id = r.layout_id`;

// biome-ignore lint/suspicious/noExplicitAny: raw pg row (snake_case, untyped) mapped once here
type Raw = Record<string, any>;

export function rowToRoom(x: Raw): RoomRow {
  return {
    id: x.id,
    tenantId: x.tenant_id,
    displayNameEn: x.display_name_en,
    displayNameAr: x.display_name_ar,
    venueEn: x.venue_en,
    venueAr: x.venue_ar,
    status: x.status,
    enabled: x.enabled,
    mode: x.mode,
    prequeueStartAt: x.prequeue_start_at,
    startAt: x.start_at,
    endAt: x.end_at,
    outflowPerMin: x.outflow_per_min,
    tickMs: x.tick_ms,
    bucketBurstSec: x.bucket_burst_sec,
    sessionValidityMin: x.session_validity_min,
    sessionMode: x.session_mode,
    queueNumberValiditySec: x.queue_number_validity_sec,
    maxRedirectsPerQid: x.max_redirects_per_qid,
    itemTtlSec: x.item_ttl_sec,
    admissionTtlSec: x.admission_ttl_sec,
    noshowComp: x.noshow_comp,
    noshowAlpha: x.noshow_alpha,
    noshowBeta: x.noshow_beta,
    identityPolicy: x.identity_policy,
    captchaMode: x.captcha_mode,
    captchaSiteKey: x.captcha_site_key,
    powEnabled: x.pow_enabled,
    powDiff: x.pow_diff,
    failPolicy: x.fail_policy,
    targetUrlAllowlist: x.target_url_allowlist,
    afterRedirectUrl: x.after_redirect_url,
    layoutId: x.layout_id,
    layoutPublishedVersion: x.layout_published_version,
    defaultLocale: x.default_locale,
    usersAheadCap: x.users_ahead_cap,
    showUsersAhead: x.show_users_ahead,
    pollAfterSec: x.poll_after_sec,
    singleUseAdmission: x.single_use_admission,
    linkedRoomIds: x.linked_room_ids,
    messageEn: x.message_en,
    messageAr: x.message_ar,
    safetyNet: x.safety_net ?? null,
    attestedPowDiff: x.attested_pow_diff ?? null,
    access: x.access_mode ?? "public",
    dynamicOutflow: x.dynamic_outflow ?? null,
    concurrencyCap: x.concurrency_cap ?? null,
    notify: x.notify ?? { enabled: false, leadSec: 0 },
    tazkartiEventId: x.tazkarti_event_id ?? null,
    version: x.version,
  };
}

export async function getRoom(db: Db, rid: string, lock = false): Promise<RoomRow | null> {
  // FOR UPDATE cannot lock the nullable side of a join: lock the room row only.
  const sql = `${ROOM_SELECT} WHERE r.id = $1${lock ? " FOR UPDATE OF r" : ""}`;
  const { rows } = await db.query(sql, [rid]);
  if (!rows[0]) return null;
  const room = rowToRoom(rows[0]);
  room.accessRules = await loadSnapshotAccessRules(db, room.tenantId, rid);
  return room;
}

export async function listPublishedRooms(db: Db): Promise<RoomRow[]> {
  const { rows } = await db.query(`${ROOM_SELECT} WHERE r.status = 'published' ORDER BY r.id`);
  return rows.map(rowToRoom);
}

export interface NewRoom {
  id: string;
  tenantId: string;
  displayNameEn: string;
  displayNameAr: string;
  venueEn?: string | null;
  venueAr?: string | null;
  prequeueStartAt?: Date | null;
  startAt?: Date | null;
  endAt?: Date | null;
  outflowPerMin: number;
  targetUrlAllowlist: string[];
  pollAfterSec?: number;
  queueNumberValiditySec?: number;
  layoutId?: string | null;
  createdBy: string;
}

/** Inserts a draft room (other columns take schema defaults). No-op if it already exists. */
export async function insertRoomIfAbsent(db: Db, r: NewRoom): Promise<boolean> {
  const res = await db.query(
    `INSERT INTO room (id, tenant_id, display_name_en, display_name_ar, venue_en, venue_ar,
        prequeue_start_at, start_at, end_at, outflow_per_min, target_url_allowlist,
        poll_after_sec, queue_number_validity_sec, layout_id, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,COALESCE($12,15),COALESCE($13,600),$14,$15)
     ON CONFLICT (id) DO NOTHING`,
    [
      r.id,
      r.tenantId,
      r.displayNameEn,
      r.displayNameAr,
      r.venueEn ?? null,
      r.venueAr ?? null,
      r.prequeueStartAt ?? null,
      r.startAt ?? null,
      r.endAt ?? null,
      r.outflowPerMin,
      r.targetUrlAllowlist,
      r.pollAfterSec ?? null,
      r.queueNumberValiditySec ?? null,
      r.layoutId ?? null,
      r.createdBy,
    ],
  );
  return (res.rowCount ?? 0) > 0;
}

// ---------- tenants ----------
export async function upsertTenant(db: Db, id: string, name: string): Promise<void> {
  await db.query("INSERT INTO tenant (id, name) VALUES ($1,$2) ON CONFLICT (id) DO NOTHING", [
    id,
    name,
  ]);
}

// ---------- integrations ----------
export interface IntegrationRow {
  id: string;
  tenantId: string;
  name: string;
  hmacKid: string;
  readKeyHash: string;
  rules: IntegrationRule[];
  queueBaseUrl: string | null;
  cookieDomain: string | null;
  /** Recorded as `updated_by` on insert. */
  updatedBy?: string;
}

/** A stored integration: the insertable fields plus editing metadata (migration 0005). */
export interface IntegrationRecord extends IntegrationRow {
  revision: number;
  createdAt: Date;
  updatedAt: Date;
}

const rowToIntegration = (x: Raw): IntegrationRecord => ({
  id: x.id,
  tenantId: x.tenant_id,
  name: x.name,
  hmacKid: x.hmac_kid,
  readKeyHash: x.read_key_hash,
  rules: x.rules,
  queueBaseUrl: x.queue_base_url,
  cookieDomain: x.cookie_domain,
  updatedBy: x.updated_by ?? undefined,
  revision: x.revision,
  createdAt: x.created_at,
  updatedAt: x.updated_at,
});

export async function getIntegration(
  db: Db,
  iid: string,
  lock = false,
): Promise<IntegrationRecord | null> {
  const { rows } = await db.query(
    `SELECT * FROM integration WHERE id = $1${lock ? " FOR UPDATE" : ""}`,
    [iid],
  );
  return rows[0] ? rowToIntegration(rows[0]) : null;
}

/** Inserts the integration if absent. Returns true when created. */
export async function insertIntegrationIfAbsent(db: Db, i: IntegrationRow): Promise<boolean> {
  const res = await db.query(
    `INSERT INTO integration (id, tenant_id, name, hmac_kid, read_key_hash, rules, queue_base_url, cookie_domain, updated_by)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9) ON CONFLICT (id) DO NOTHING`,
    [
      i.id,
      i.tenantId,
      i.name,
      i.hmacKid,
      i.readKeyHash,
      JSON.stringify(i.rules),
      i.queueBaseUrl,
      i.cookieDomain,
      i.updatedBy ?? null,
    ],
  );
  return (res.rowCount ?? 0) > 0;
}

export async function listIntegrations(db: Db, tenantId: string): Promise<IntegrationRecord[]> {
  const { rows } = await db.query("SELECT * FROM integration WHERE tenant_id = $1 ORDER BY id", [
    tenantId,
  ]);
  return rows.map(rowToIntegration);
}

export interface IntegrationUpdate {
  name?: string;
  hmacKid?: string;
  queueBaseUrl?: string | null;
  cookieDomain?: string | null;
  rules?: IntegrationRule[];
}

/**
 * Applies an edit and bumps `revision` when `expectedRevision` still matches (null = no check).
 * Returns the new revision, or null when the row is missing or the revision is stale.
 */
export async function updateIntegration(
  db: Db,
  iid: string,
  patch: IntegrationUpdate,
  actor: string,
  expectedRevision: number | null,
): Promise<number | null> {
  const sets: string[] = [];
  const args: unknown[] = [iid];
  const add = (col: string, v: unknown, cast = "") => {
    args.push(v);
    sets.push(`${col} = $${args.length}${cast}`);
  };
  if (patch.name !== undefined) add("name", patch.name);
  if (patch.hmacKid !== undefined) add("hmac_kid", patch.hmacKid);
  if (patch.queueBaseUrl !== undefined) add("queue_base_url", patch.queueBaseUrl);
  if (patch.cookieDomain !== undefined) add("cookie_domain", patch.cookieDomain);
  if (patch.rules !== undefined) add("rules", JSON.stringify(patch.rules), "::jsonb");
  args.push(actor);
  sets.push(`updated_by = $${args.length}`, "updated_at = now()", "revision = revision + 1");
  let where = "id = $1";
  if (expectedRevision !== null) {
    args.push(expectedRevision);
    where += ` AND revision = $${args.length}`;
  }
  const res = await db.query(
    `UPDATE integration SET ${sets.join(", ")} WHERE ${where} RETURNING revision`,
    args,
  );
  return res.rows[0] ? Number(res.rows[0].revision) : null;
}

/** Replaces the config read key hash (rotation). */
export async function setIntegrationReadKeyHash(
  db: Db,
  iid: string,
  hash: string,
  actor: string,
): Promise<void> {
  await db.query(
    "UPDATE integration SET read_key_hash = $2, updated_by = $3, updated_at = now() WHERE id = $1",
    [iid, hash, actor],
  );
}

export async function setIntegrationRules(
  db: Db,
  iid: string,
  rules: IntegrationRule[],
): Promise<void> {
  await db.query("UPDATE integration SET rules = $2::jsonb WHERE id = $1", [
    iid,
    JSON.stringify(rules),
  ]);
}

// ---------- layouts ----------
export interface LayoutRow {
  id: string;
  tenantId: string;
  name: string;
  mode: "theme" | "blocks" | "html";
  presetId: string | null;
  draft: unknown;
  publishedVersion: number | null;
}

const rowToLayout = (x: Raw): LayoutRow => ({
  id: x.id,
  tenantId: x.tenant_id,
  name: x.name,
  mode: x.mode,
  presetId: x.preset_id,
  draft: x.draft,
  publishedVersion: x.published_version,
});

export async function getLayout(db: Db, id: string): Promise<LayoutRow | null> {
  const { rows } = await db.query("SELECT * FROM layout WHERE id = $1", [id]);
  return rows[0] ? rowToLayout(rows[0]) : null;
}

export async function insertLayoutIfAbsent(
  db: Db,
  l: Omit<LayoutRow, "publishedVersion"> & { createdBy: string },
): Promise<boolean> {
  const res = await db.query(
    `INSERT INTO layout (id, tenant_id, name, mode, preset_id, draft, draft_updated_by, created_by)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$7) ON CONFLICT (id) DO NOTHING`,
    [l.id, l.tenantId, l.name, l.mode, l.presetId, JSON.stringify(l.draft), l.createdBy],
  );
  return (res.rowCount ?? 0) > 0;
}

export interface LayoutVersionRow {
  layoutId: string;
  version: number;
  doc: unknown;
  hash: string;
  objectKey: string;
  publishedBy: string;
  approvedBy: string | null;
}

export async function insertLayoutVersion(db: Db, v: LayoutVersionRow): Promise<void> {
  await db.query(
    `INSERT INTO layout_version (layout_id, version, doc, hash, object_key, published_by, approved_by)
     VALUES ($1,$2,$3::jsonb,$4,$5,$6,$7)`,
    [
      v.layoutId,
      v.version,
      JSON.stringify(v.doc),
      v.hash,
      v.objectKey,
      v.publishedBy,
      v.approvedBy,
    ],
  );
  await db.query("UPDATE layout SET published_version = $2 WHERE id = $1", [v.layoutId, v.version]);
}

export async function getLayoutVersion(
  db: Db,
  layoutId: string,
  version: number,
): Promise<LayoutVersionRow | null> {
  const { rows } = await db.query(
    "SELECT * FROM layout_version WHERE layout_id = $1 AND version = $2",
    [layoutId, version],
  );
  const x = rows[0];
  return x
    ? {
        layoutId: x.layout_id,
        version: x.version,
        doc: x.doc,
        hash: x.hash,
        objectKey: x.object_key,
        publishedBy: x.published_by,
        approvedBy: x.approved_by,
      }
    : null;
}

// ---------- assets ----------
export interface AssetRow {
  id: string;
  tenantId: string;
  sha256: string;
  mime: "image/webp" | "image/avif" | "image/png" | "image/jpeg" | "image/svg+xml";
  bytes: number;
  width: number;
  height: number;
  objectKey: string;
  originalName: string | null;
  uploadedBy: string;
}

/** Idempotent per (tenant, sha256): returns the stored row's id. */
export async function insertAsset(db: Db, a: AssetRow): Promise<string> {
  const { rows } = await db.query(
    `INSERT INTO asset (id, tenant_id, sha256, mime, bytes, width, height, object_key, original_name, uploaded_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT (tenant_id, sha256) DO UPDATE SET sha256 = EXCLUDED.sha256
     RETURNING id`,
    [
      a.id,
      a.tenantId,
      a.sha256,
      a.mime,
      a.bytes,
      a.width,
      a.height,
      a.objectKey,
      a.originalName,
      a.uploadedBy,
    ],
  );
  return rows[0].id as string;
}

export async function getAsset(db: Db, id: string): Promise<AssetRow | null> {
  const { rows } = await db.query("SELECT * FROM asset WHERE id = $1", [id]);
  const x = rows[0];
  return x
    ? {
        id: x.id,
        tenantId: x.tenant_id,
        sha256: x.sha256,
        mime: x.mime,
        bytes: x.bytes,
        width: x.width,
        height: x.height,
        objectKey: x.object_key,
        originalName: x.original_name,
        uploadedBy: x.uploaded_by,
      }
    : null;
}

// ---------- audit log ----------
export interface AuditEntry {
  actor: string;
  action: string;
  entity: string;
  entityId: string;
  before?: unknown;
  after?: unknown;
  /** Defaults to the ambient request context (`runWithAuditContext`). */
  ip?: string | null;
  tenantId?: string | null;
}

export async function writeAudit(db: Db, e: AuditEntry): Promise<void> {
  const ctx = currentAuditContext();
  await db.query(
    `INSERT INTO audit_log (actor, action, entity, entity_id, before, after, ip, tenant_id)
     VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8)`,
    [
      e.actor,
      e.action,
      e.entity,
      e.entityId,
      e.before === undefined ? null : JSON.stringify(e.before),
      e.after === undefined ? null : JSON.stringify(e.after),
      e.ip ?? ctx?.ip ?? null,
      e.tenantId ?? ctx?.tenantId ?? null,
    ],
  );
}

export async function listAudit(
  db: Db,
  entity: string,
  entityId: string,
): Promise<(AuditEntry & { id: number; at: Date })[]> {
  const { rows } = await db.query(
    "SELECT * FROM audit_log WHERE entity = $1 AND entity_id = $2 ORDER BY id",
    [entity, entityId],
  );
  return rows.map((x) => ({
    id: Number(x.id),
    at: x.at,
    actor: x.actor,
    action: x.action,
    entity: x.entity,
    entityId: x.entity_id,
    before: x.before,
    after: x.after,
    ip: x.ip,
    tenantId: x.tenant_id,
  }));
}
