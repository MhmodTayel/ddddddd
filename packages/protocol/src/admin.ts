/**
 * FlowGate admin (control-plane) API contract (ARCHITECT-OWNED; doc 40 §5, ADR-0018).
 * Base path `/admin/v1`. JSON. Errors: `application/problem+json` with `code: AdminErrorCode`.
 * Every mutation is audited. Authentication: OIDC bearer JWT (prod) or dev tokens (local).
 *
 * | Method & path                                   | Permission           | Body → response                       |
 * |-------------------------------------------------|----------------------|---------------------------------------|
 * | GET    /me                                      | (any)                | → AdminUser                           |
 * | GET    /rooms?status=&q=&cursor=                | rooms.read           | → Page<RoomSummary>                   |
 * | POST   /rooms                                   | rooms.write          | RoomDraft → RoomDetail                |
 * | GET    /rooms/:id                               | rooms.read           | → RoomDetail                          |
 * | PATCH  /rooms/:id                               | rooms.write          | Partial<RoomDraft> → RoomDetail       |
 * | POST   /rooms/:id/publish                       | rooms.publish        | → PublishRoomResponse                 |
 * | GET    /rooms/:id/versions                      | rooms.read           | → RoomVersionSummary[]                |
 * | GET    /rooms/:id/live                          | rooms.read           | → RoomLive (polled every 2 s)         |
 * | POST   /rooms/:id/commands                      | rooms.operate (*)    | RoomCommandRequest → 202              |
 * | PUT    /rooms/:id/outflow                       | rooms.operate        | OutflowRequest → PublishRoomResponse  |
 * | PUT    /rooms/:id/broadcast                     | rooms.operate        | BroadcastRequest → PublishRoomResponse|
 * | GET    /rooms/:id/stats?from=&to=               | rooms.read           | → RoomStatsPoint[]                    |
 * | GET    /layouts?cursor=                         | layouts.read         | → Page<LayoutSummary>                 |
 * | GET    /layout-presets                          | layouts.read         | → LayoutPresetSummary[]               |
 * | POST   /layouts                                 | layouts.write        | CreateLayoutRequest → LayoutDetail    |
 * | GET    /layouts/:id                             | layouts.read         | → LayoutDetail                        |
 * | PUT    /layouts/:id/draft                       | layouts.write        | LayoutDoc → LayoutDetail              |
 * | POST   /layouts/:id/validate                    | layouts.read         | LayoutDoc? → LayoutValidationResult   |
 * | POST   /layouts/:id/approve                     | layouts.approve      | → LayoutDetail (html mode, ≠ author)  |
 * | POST   /layouts/:id/publish                     | layouts.publish      | → PublishLayoutResponse               |
 * | GET    /layouts/:id/versions                    | layouts.read         | → LayoutVersionSummary[]              |
 * | POST   /layouts/:id/rollback/:version           | layouts.publish      | → PublishLayoutResponse               |
 * | POST   /assets (multipart: file, kind)          | assets.write         | → AssetUploadResponse                 |
 * | GET    /audit?entity=&entityId=&cursor=         | audit.read           | → Page<AuditEntry>                    |
 * | GET    /redis-instances                         | rooms.read           | → RedisInstanceSummary[]              |
 * | GET    /rooms/:id/visitors/:qid                 | visitors.read        | → VisitorLookup                       |
 * | POST   /rooms/:id/visitors/:qid/cancel          | visitors.cancel      | VisitorCancelRequest → VisitorLookup  |
 * | GET    /integrations                            | integrations.read    | → IntegrationSummary[]                |
 * | POST   /integrations                            | integrations.write   | CreateIntegrationRequest → CreateIntegrationResponse |
 * | GET    /integrations/:id                        | integrations.read    | → IntegrationDetail                   |
 * | PATCH  /integrations/:id                        | integrations.write   | IntegrationPatch → IntegrationDetail  |
 * | POST   /integrations/:id/publish                | integrations.publish | → PublishIntegrationResponse          |
 * | POST   /integrations/:id/read-key               | integrations.write   | → RotateReadKeyResponse (shown once)  |
 * | GET    /integrations/:id/versions               | integrations.read    | → IntegrationVersionSummary[]         |
 * | GET    /access-rules?roomId=                    | rules.read           | → AccessRuleRecord[]                  |
 * | POST   /access-rules                            | rules.write          | AccessRuleInput → AccessRuleRecord    |
 * | PUT    /access-rules/:id                        | rules.write          | AccessRuleInput → AccessRuleRecord    |
 * | DELETE /access-rules/:id                        | rules.write          | → 204                                 |
 * | GET    /rooms/:id/abuse?from=&to=               | rules.read           | → AbuseReport                         |
 *
 * Wave 5 rules:
 * - Access-rule changes republish every affected room (rule `roomId` null = all rooms of the tenant),
 *   like layout publishes; the data plane sees them within one tick.
 * - `RoomDraft.safetyNet` is required when `mode = "safety_net"` (422 otherwise), with
 *   deactivatePerMin < activatePerMin and tryPassTimeoutMs in 300..800.
 *
 * Wave 4 rules:
 * - PATCH /rooms/:id and PATCH /integrations/:id REQUIRE `If-Match: "<revision>"`: missing → 428
 *   PRECONDITION_REQUIRED, stale → 409 CONFLICT.
 * - `redisInstance` must name a configured instance, and cannot change while the room is published
 *   and its phase is not idle/post (409 CONFLICT): moving a live room would split its state.
 * - Redeem bucket: `bucketBurstSec × outflowPerMin ≥ 60` (capacity ≥ 1 token), else 422
 *   `bucket.capacity` (review #65). Same rule in `buildRoomSnapshot`.
 * - Integration HMAC secrets stay in Vault/env (connector keyring); the admin API stores only the kid.
 *   The config read key is generated server-side, returned once, stored as sha256.
 *
 * (*) `post` (end room) needs rooms.end. Outflow and broadcast changes publish a new room config
 * version (the data plane picks it up via pub/sub within one tick).
 */

import type {
  AccessRule,
  IdentityPolicy,
  IntegrationRule,
  RoomMode,
  RoomPhase,
  SafetyNetConfig,
  SessionMode,
} from "./contract.ts";
import type { AssetRef, LayoutDoc, LayoutMode } from "./layout.ts";

export const ADMIN_BASE_PATH = "/admin/v1";

export type AdminRole =
  "viewer" | "operator" | "room_editor" | "layout_editor" | "layout_publisher" | "admin";

export type AdminPermission =
  | "rooms.read"
  | "rooms.write"
  | "rooms.publish"
  | "rooms.operate"
  | "rooms.end"
  | "layouts.read"
  | "layouts.write"
  | "layouts.approve"
  | "layouts.publish"
  | "assets.write"
  | "audit.read"
  | "visitors.read"
  | "visitors.cancel"
  | "integrations.read"
  | "integrations.write"
  | "integrations.publish"
  | "rules.read"
  | "rules.write";

/** Which roles grant each permission. `admin` has every permission. */
export const ROLE_PERMISSIONS: Record<AdminPermission, readonly AdminRole[]> = {
  "rooms.read": ["viewer", "operator", "room_editor", "layout_editor", "layout_publisher", "admin"],
  "rooms.write": ["room_editor", "admin"],
  "rooms.publish": ["room_editor", "admin"],
  "rooms.operate": ["operator", "admin"],
  "rooms.end": ["admin"],
  "layouts.read": [
    "viewer",
    "operator",
    "room_editor",
    "layout_editor",
    "layout_publisher",
    "admin",
  ],
  "layouts.write": ["layout_editor", "layout_publisher", "admin"],
  "layouts.approve": ["layout_publisher", "admin"],
  "layouts.publish": ["layout_publisher", "admin"],
  "assets.write": ["layout_editor", "layout_publisher", "admin"],
  "audit.read": ["operator", "room_editor", "layout_publisher", "admin"],
  "visitors.read": ["operator", "admin"],
  "visitors.cancel": ["operator", "admin"],
  "integrations.read": ["operator", "room_editor", "admin"],
  "integrations.write": ["admin"],
  "integrations.publish": ["admin"],
  "rules.read": ["operator", "room_editor", "admin"],
  "rules.write": ["operator", "admin"],
};

export const can = (user: Pick<AdminUser, "roles">, p: AdminPermission): boolean =>
  user.roles.some((r) => ROLE_PERMISSIONS[p].includes(r));

export interface AdminUser {
  id: string;
  name: string;
  email: string | null;
  roles: AdminRole[];
}

export type AdminErrorCode =
  | "UNAUTHENTICATED" // 401
  | "FORBIDDEN" // 403
  | "NOT_FOUND" // 404
  | "CONFLICT" // 409 (e.g. room id exists, stale version)
  | "PRECONDITION_REQUIRED" // 428 (If-Match missing on PATCH)
  | "VALIDATION_FAILED" // 422, with `issues`
  | "PAYLOAD_TOO_LARGE" // 413
  | "UNSUPPORTED_MEDIA" // 415
  | "INTERNAL"; // 500

export interface AdminProblem {
  type: string;
  title: string;
  status: number;
  code: AdminErrorCode;
  issues?: ValidationIssue[];
}

export interface ValidationIssue {
  path: string; // JSON pointer-ish, e.g. "schedule.startAt" or "page.main[2].href"
  code: string;
  message: string;
  severity: "error" | "warning";
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export type Bilingual = { en: string; ar: string };

// ---------- rooms ----------

export type RoomStatus = "draft" | "published" | "archived";

/** Editable room settings (maps 1:1 to the `room` table; doc 40 §2). ISO-8601 for times. */
export interface RoomDraft {
  id: string; // ^[a-z0-9][a-z0-9-]{1,62}$, immutable after create
  displayName: Bilingual;
  venue: Bilingual | null;
  mode: RoomMode;
  enabled: boolean;
  schedule: {
    prequeueStartAt: string | null;
    startAt: string | null;
    endAt: string | null;
    timezone: string; // IANA, default Africa/Cairo
  };
  outflowPerMin: number;
  tickMs: number;
  bucketBurstSec: number;
  queueNumberValiditySec: number;
  maxRedirects: number;
  itemTtlSec: number;
  session: { validityMin: number; mode: SessionMode };
  admissionTtlSec: number;
  singleUseAdmission: boolean;
  identityPolicy: IdentityPolicy;
  pow: { enabled: boolean; diff: number };
  captcha: { mode: "off" | "risk" | "always"; siteKey: string | null };
  failPolicy: "open" | "closed";
  targetAllowlist: string[];
  afterRedirectUrl: string | null;
  layoutId: string | null;
  allowedLayoutIds: string[];
  defaultLocale: "ar" | "en";
  showUsersAhead: boolean;
  usersAheadCap: number | null;
  pollAfterSec: number;
  noShow: { enabled: boolean; alpha: number; beta: number };
  message: Bilingual | null;
  linkedRoomIds: string[];
  expectedPeak: number | null;
  /** Valkey instance the room is pinned to (GET /redis-instances); default "default". */
  redisInstance: string;
  /** Required for mode "safety_net"; null otherwise (wave 5). */
  safetyNet: SafetyNetConfig | null;
  /** PoW difficulty for attested native apps (D19); null = same as pow.diff. */
  attestedPowDiff: number | null;
}

export interface RoomSummary {
  id: string;
  displayName: Bilingual;
  status: RoomStatus;
  mode: RoomMode;
  startAt: string | null;
  outflowPerMin: number;
  publishedVersion: number | null;
  /** Live phase from the data plane; null when the room has no live state. */
  phase: RoomPhase | null;
  updatedAt: string;
}

export interface RoomDetail {
  draft: RoomDraft;
  status: RoomStatus;
  /** Draft revision (optimistic concurrency: PATCH with If-Match: "<revision>"). */
  revision: number;
  publishedVersion: number | null;
  publishedAt: string | null;
  /** true when the draft differs from the published snapshot. */
  dirty: boolean;
  /** The draft as it was at the last publish (null if never published): the console diffs against it. */
  publishedDraft: RoomDraft | null;
  updatedAt: string;
  updatedBy: string;
}

export interface RoomVersionSummary {
  version: number;
  hash: string;
  publishedAt: string;
  publishedBy: string;
}

export interface PublishRoomResponse {
  version: number;
  hash: string;
  /** false: saved in PostgreSQL but not yet pushed to Redis (retried automatically). */
  redisPushed: boolean;
}

/** Read-only live view (from the room's Redis state hash, bucket and lease). */
export interface RoomLive {
  rid: string;
  redisInstance: string;
  /** A signed /state document exists in Redis (false → the data plane answers 503 for this room). */
  statePublished: boolean;
  phase: RoomPhase;
  theta: number;
  cohortN: number;
  admittedCohort: number;
  admittedSeq: number;
  /** FIFO arrivals so far (seq). */
  seq: number;
  /** Waiting, not yet eligible: (cohortN − admittedCohort) + (seq − admittedSeq). */
  waiting: number;
  redeemed: number;
  cancelled: number;
  bucketTokens: number;
  bucketCap: number;
  rateTargetPerMin: number;
  controller: { holder: string; epoch: number } | null;
  /** Redis-time ms of the last tick, and its age at read time. */
  lastTickAt: number | null;
  tickAgeMs: number | null;
  t0At: number | null;
}

export type RoomCommand = "pre" | "queue" | "pause" | "resume" | "post";
export interface RoomCommandRequest {
  cmd: RoomCommand;
  reason?: string;
}
export interface OutflowRequest {
  perMin: number;
}
export interface BroadcastRequest {
  message: Bilingual | null;
}

export interface RoomStatsPoint {
  minute: string; // ISO
  enqueued: number;
  redeemed: number;
  cancelled: number;
  redeemThrottled: number;
  queueSize: number | null;
  outflowTarget: number | null;
  outflowEff: number | null;
}

// ---------- layouts ----------

export interface LayoutSummary {
  id: string;
  name: string;
  mode: LayoutMode;
  presetId: string | null;
  publishedVersion: number | null;
  draftUpdatedAt: string;
  draftUpdatedBy: string;
}

export interface LayoutDetail extends LayoutSummary {
  draft: LayoutDoc;
  /** HTML mode: a second person must approve before the first publish of this draft. */
  needsApproval: boolean;
  approvedBy: string | null;
}

export interface LayoutPresetSummary {
  id: string;
  name: Bilingual;
  description: Bilingual;
  tags: string[];
  mode: LayoutMode;
  thumbnailUrl: string;
}

export interface CreateLayoutRequest {
  name: string;
  /** Start from a ready-made theme (assets are copied into the tenant's library). */
  presetId?: string;
  mode?: LayoutMode; // when no preset: starts from the default layout in this mode
}

export interface LayoutValidationResult {
  ok: boolean; // no error-severity issues
  /** The sanitized, normalized document that would be published (null if unusable). */
  doc: LayoutDoc | null;
  issues: ValidationIssue[];
  /** Human-readable list of what sanitization removed (HTML mode), e.g. "<script> in en". */
  removed: string[];
}

export interface LayoutVersionSummary {
  version: number;
  hash: string;
  publishedAt: string;
  publishedBy: string;
  approvedBy: string | null;
}

export interface PublishLayoutResponse {
  version: number;
  layoutRef: string; // "{layoutId}@{version}"
  url: string; // assets origin URL of the immutable JSON
}

// ---------- assets & audit ----------

export type AssetKind = "logo" | "background" | "image" | "favicon";

export interface AssetUploadResponse {
  asset: AssetRef;
}

export interface AuditEntry {
  id: string;
  actor: string;
  action: string;
  entity: string;
  entityId: string;
  before: unknown;
  after: unknown;
  at: string;
}

// ---------- Valkey instances (wave 4) ----------

export interface RedisInstanceSummary {
  name: string;
  kind: "url" | "sentinel";
  /** Rooms pinned to it. */
  roomCount: number;
  /** PING round trip from the admin API, null if unreachable. */
  pingMs: number | null;
}

// ---------- visitor support (wave 4) ----------

export type VisitorStatus =
  "waiting" | "eligible" | "redeemed" | "cancelled" | "expired" | "unknown";

export interface VisitorLookup {
  rid: string;
  qid: string;
  status: VisitorStatus;
  /** "cohort" (joined before T0) or "fifo". null when unknown. */
  lane: "cohort" | "fifo" | null;
  usersAhead: number | null;
  /** Account binding hash present (identity rooms). Never the raw identity. */
  identityBound: boolean;
  joinedAt: string | null;
  eligibleUntil: string | null;
}

export interface VisitorCancelRequest {
  reason: string; // required, audited
}

// ---------- integrations (wave 4) ----------

export interface IntegrationSummary {
  id: string;
  name: string;
  hmacKid: string;
  queueBaseUrl: string | null;
  publishedVersion: number | null;
  publishedAt: string | null;
  dirty: boolean;
  ruleCount: number;
}

export interface IntegrationDetail extends IntegrationSummary {
  cookieDomain: string | null;
  /** `IntegrationRule[]` from contract.ts (evaluated in order; first match wins). */
  rules: IntegrationRule[];
  revision: number;
  updatedAt: string;
  updatedBy: string;
}

export interface CreateIntegrationRequest {
  id: string; // ^[a-z0-9][a-z0-9-]{1,62}$
  name: string;
  hmacKid: string; // a kid of this integration in FRONT_INTEGRATION_KEYS (secrets stay in Vault)
  queueBaseUrl: string; // https only
  cookieDomain?: string | null;
}

export interface CreateIntegrationResponse {
  integration: IntegrationDetail;
  /** Config read key (Bearer for GET /v1/integrations/:id/config). Returned only here. */
  readKey: string;
}

export type IntegrationPatch = Partial<
  Pick<IntegrationDetail, "name" | "hmacKid" | "queueBaseUrl" | "cookieDomain" | "rules">
>;

export interface PublishIntegrationResponse {
  version: number;
  hash: string;
}

export interface RotateReadKeyResponse {
  readKey: string;
}

export interface IntegrationVersionSummary {
  version: number;
  hash: string;
  publishedAt: string;
  publishedBy: string;
}

// ---------- access rules & abuse analytics (wave 5) ----------

export interface AccessRuleInput {
  /** null = every room of the tenant. */
  roomId: string | null;
  priority: number; // lower first; ties by id
  action: AccessRule["action"];
  conditions: AccessRule["conditions"];
  expiresAt: string | null;
  note: string | null;
}

export interface AccessRuleRecord extends AccessRuleInput {
  id: string;
  createdAt: string;
  createdBy: string;
  /** Hits in the last hour (from abuse analytics). */
  recentHits: number;
}

export type AbuseReason =
  "pow_failed" | "captcha_failed" | "rule_blocked" | "rate_limited" | "challenge_reuse";

export interface AbuseReport {
  rid: string;
  from: string;
  to: string;
  /** Per-minute counts by reason. */
  series: { minute: string; counts: Partial<Record<AbuseReason, number>> }[];
  /** Busiest IP-prefix hashes (never raw IPs), with country when the edge supplied it. */
  topPrefixes: {
    iph: string;
    country: string | null;
    total: number;
    byReason: Partial<Record<AbuseReason, number>>;
  }[];
}
