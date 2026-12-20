/**
 * FlowGate shared contract. ARCHITECT-OWNED: do not change shapes or names without updating
 * docs/queue-it-research/40-data-model-and-api.md and getting architect review.
 *
 * Key space (review finding #21): every sort key and θ is an integer < 2^53, exact in a double.
 *   cohort (pre-queue) keys: k ∈ [0, COHORT_SPACE)
 *   FIFO keys:              k = FIFO_BASE + seq   (seq starts at 1)
 */

export const COHORT_SPACE = 2 ** 52; // 4503599627370496
export const FIFO_BASE = 2 ** 52;

export type RoomPhase = "idle" | "pre" | "queue" | "paused" | "post" | "dormant";
export type EnqueuePhase = "pre" | "q";
export type ItemStatus = "waiting" | "redeemed" | "cancelled" | "blocked" | "completed";
export type AdmissionReason =
  | "queue"
  | "safetynet"
  | "bypass"
  | "exempt" // valid session for a linked room (double-queue exemption, F15)
  | "idle"
  | "after"
  | "disabled"
  | "timeout"
  | "debug";
export type SessionMode = "f" | "s"; // fixed | sliding

/** JWS `typ` values. Verifiers MUST allowlist both alg ("EdDSA") and typ. */
export const JWS_TYP = {
  ticket: "flowgate-ticket+jws",
  admission: "flowgate-adm+jws",
  state: "flowgate-state+jws",
  challenge: "flowgate-chal+jws",
  snapshot: "flowgate-snap+jws",
  /** Invite (presale) enqueue token, wave 6. Signed by the `invite` keyring (admin-api). */
  invite: "flowgate-inv+jws",
} as const;
export type JwsTyp = (typeof JWS_TYP)[keyof typeof JWS_TYP];

export interface JwsHeader {
  alg: "EdDSA";
  kid: string;
  typ: JwsTyp;
}

/** Queue ticket, held by the queue page / app (doc 40 §3.1). Times are epoch seconds. */
export interface TicketClaims {
  rid: string;
  qid: string; // base64url, 22 chars (128-bit)
  k?: number; // FIFO tickets: FIFO_BASE + seq
  ke?: string; // cohort tickets: base64url(iv[12] || AES-256-GCM(k as 8-byte big-endian) || tag[16]) under the room reveal key
  tgt: string; // target URL (re-checked against room allowlist at redeem)
  iat: number;
  exp: number;
  ph: EnqueuePhase;
  idh?: string; // base64url, 16 bytes: HMAC(identityPepper, userId)
  iph?: string; // base64url, 16 bytes: HMAC(ipPepper, IP prefix)
}

/** Admission token, carried as ?flowgate_token= (doc 40 §3.2). Times are epoch seconds. */
export interface AdmissionClaims {
  rid: string;
  qid: string;
  rt: AdmissionReason;
  iat: number;
  exp: number; // iat + ≤ 120
  tgt: string;
  sv: number; // session validity, minutes
  sm: SessionMode;
  jti: string; // base64url, 16 bytes
  idh?: string;
  iph?: string;
}

/**
 * Review H13: every JWK in `/.well-known/flowgate-jwks.json` carries `fg_use` naming the one JWS
 * purpose the key may sign. Verifiers select keys by purpose: connectors verify admission tokens
 * only with `fg_use: "admission"` keys; the queue page verifies state docs only with "state" keys.
 * A JWKS (or `pinnedJwks`) in which no key has `fg_use` is legacy: all keys are accepted, with a
 * warning event. Retired keys stay in the JWKS only until every token they signed has expired.
 */
export type FlowGateKeyUse = "state" | "admission" | "snapshot";

/** Signed room state (doc 40 §3.4), served as a JWS (typ flowgate-state+jws). */
export interface RoomStateDoc {
  /**
   * Monotonically increasing version. Review H5: after a restore the controller floors it at the
   * checkpoint's wall time in ms (`v ≥ checkpointAtMs`), so it never goes backwards across a DR
   * restore. Clients drop a doc with a lower `v` UNLESS its `issuedAt` is newer than the newest
   * doc seen (then they accept it and reset their `v` watermark).
   */
  v: number;
  rid: string;
  phase: RoomPhase;
  startsAt: string | null; // ISO-8601
  theta: number; // < 2^53
  revealKey: string | null; // base64url AES-256 key, only from T0 on
  cohortN: number;
  admittedCohort: number;
  admittedSeq: number;
  rateTargetPerMin: number;
  rateObservedPerMin: number;
  usersAheadCap: number | null;
  pollAfterSec: number;
  message: { en: string; ar: string } | null;
  /** Published layout as "{layoutId}@{version}" (ADR-0018); null = built-in default layout. */
  layoutRef: string | null;
  issuedAt: number; // epoch ms (controller clock = Redis TIME)
}

/** PoW parameters (review finding #22: verify cost is bounded, ~1 ms server CPU). */
export const POW_PARAMS = { N: 1024, r: 8, p: 1, dkLen: 32 } as const;

/** PoW challenge payload (JWS typ flowgate-chal+jws). */
export interface ChallengeClaims {
  rid: string;
  nonce: string; // base64url 16 bytes
  ipp: string; // IP-prefix hash
  diff: number; // difficulty (leading zero bits)
  algo: "scrypt-lz";
  exp: number;
  /** Set when the challenge was issued to an attested native app (D19): lower `diff`. */
  att?: "android" | "ios";
}

// ---------- Data-plane HTTP API (doc 40 §4) ----------
export interface ChallengeResponse {
  challenge: string;
  algo: "scrypt-lz";
}
export interface EnqueueRequest {
  challenge: string;
  solution: string;
  captchaToken?: string;
  target: string;
  idempotencyKey: string;
  locale?: "ar" | "en";
  /**
   * Invite-only rooms (wave 6): exactly one of `code` (typed by the visitor) or `token`
   * (a `flowgate-inv+jws` from an invite link). Logged-in visitors on `userId` lists need neither.
   */
  invite?: { code?: string; token?: string };
  /** Opt in to a "your turn is near" notification (needs a logged-in visitor; room.notify.enabled). */
  notify?: boolean;
}
export interface EnqueueResponse {
  ticket: string;
  qid: string;
  phase: EnqueuePhase;
  stateUrl: string;
  /** true when the visitor was already queued: the existing place is returned (HTTP 200, not 201). */
  existing: boolean;
}
export interface RedeemRequest {
  ticket: string;
}
export interface RedeemResponse {
  redirectUrl: string;
  admissionToken: string;
  expiresIn: number;
}

/** `GET /v1/rooms/{rid}/info`: public room metadata from the published snapshot (CDN 60 s). */
export interface RoomInfo {
  rid: string;
  title: { en: string; ar: string };
  venue: { en: string; ar: string } | null;
  startsAt: string | null; // ISO-8601
  defaultLocale: "ar" | "en";
  identityPolicy: IdentityPolicy;
  captcha: { provider: "turnstile"; siteKey: string } | null;
  /** queueNumberValiditySec: how long an eligible visitor has to redeem. */
  bookingWindowSec: number;
  /** false = do not show the number of people ahead (progress and ETA only). */
  showUsersAhead: boolean;
  configVersion: number;
  /** Wave 6: "invite" = the page asks for an invite code unless the URL carries an invite token. */
  access: RoomAccessMode;
  /** Wave 6: true when the page may offer the notification opt-in (logged-in visitors only). */
  notifyAvailable: boolean;
}

/** `GET /v1/rooms/{rid}/tickets/{qid}` (header `x-flowgate-ticket`), rate-limited 1 / 30 s per qid. */
export interface TicketStatusResponse {
  status: ItemStatus;
  eligible: boolean;
  /** Exact rank; null before T0 for cohort tickets. */
  usersAhead: number | null;
  /** Epoch ms (Redis TIME): max(tEligible, lastResumeAt) + validity. Null if not eligible. */
  eligibleUntil: number | null;
}

export type ApiErrorCode =
  | "ROOM_NOT_FOUND"
  | "ROOM_NOT_OPEN"
  | "ROOM_ENDED"
  | "ROOM_PAUSED"
  | "ROOM_REQUIRES_LOGIN"
  | "CHALLENGE_FAILED"
  | "CAPTCHA_REQUIRED"
  | "BLOCKED_BY_RULE"
  | "ALREADY_IN_QUEUE"
  | "INVALID_TICKET"
  | "NOT_YET_ELIGIBLE"
  | "RATE_LIMITED"
  | "ELIGIBILITY_EXPIRED"
  | "MAX_REDIRECTS"
  | "CANCELLED"
  | "ALREADY_USED"
  | "BAD_REQUEST"
  | "UNAUTHORIZED" // bad connector signature or config read key
  | "FORBIDDEN" // authenticated caller not allowed for this resource (e.g. connector for another room)
  | "TOO_MANY_REQUESTS" // per-client limits (e.g. ticket status 1 / 30 s); not the redeem bucket
  | "INVITE_REQUIRED" // invite-only room and no invite presented (wave 6)
  | "INVITE_INVALID" // unknown, expired, already used, or for another room (wave 6)
  | "UNAVAILABLE" // fail closed: e.g. no current signed state
  | "INTERNAL";
export interface ApiError {
  code: ApiErrorCode;
  message: string;
  retryAfterSec?: number;
}

/** HTTP status for each error code (doc 40 §4). */
export const API_ERROR_STATUS: Record<ApiErrorCode, number> = {
  ROOM_NOT_FOUND: 404,
  ROOM_NOT_OPEN: 425,
  ROOM_ENDED: 410,
  ROOM_PAUSED: 423,
  ROOM_REQUIRES_LOGIN: 403,
  CHALLENGE_FAILED: 403,
  CAPTCHA_REQUIRED: 403,
  BLOCKED_BY_RULE: 403,
  ALREADY_IN_QUEUE: 409,
  INVALID_TICKET: 401,
  NOT_YET_ELIGIBLE: 425,
  RATE_LIMITED: 425,
  ELIGIBILITY_EXPIRED: 410,
  MAX_REDIRECTS: 429,
  CANCELLED: 403,
  ALREADY_USED: 409,
  INVITE_REQUIRED: 403,
  INVITE_INVALID: 403,
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  TOO_MANY_REQUESTS: 429,
  UNAVAILABLE: 503,
  INTERNAL: 500,
};

// ---------- Room config snapshot (control plane → data plane, ADR-0010) ----------
export type IdentityPolicy = "none" | "optional" | "required";
export type RoomMode = "scheduled" | "safety_net" | "always";

/**
 * Review H14: the push into Redis is a compare-and-set on `version` (a newer version is never
 * overwritten by an older one). The Redis copy is not signed: Redis is inside the data-plane trust
 * boundary (whoever can write it can already rewrite θ and the room state), and PostgreSQL's
 * `room_config_version` stays the signed system of record (ADR-0010 amendment).
 *
 * Published by the control plane into Redis key `flowgate:{R}:config` (JSON) and announced on
 * pub/sub channel `flowgate:config` (message = rid). Front API and Flow Controller cache it in
 * memory (refresh on message, and every 5 s as a fallback). Immutable per `version`.
 */
export interface RoomConfigSnapshot {
  v: 1;
  rid: string;
  version: number;
  enabled: boolean; // false = "admit all" (connectors pass with rt=disabled)
  mode: RoomMode;
  title: { en: string; ar: string };
  venue: { en: string; ar: string } | null;
  defaultLocale: "ar" | "en";
  prequeueStartAt: string | null; // ISO-8601
  startAt: string | null;
  endAt: string | null;
  outflowPerMin: number;
  tickMs: number; // 250..5000
  bucketBurstSec: number; // redeem bucket capacity = outflowPerMin/60 × burst
  queueNumberValiditySec: number;
  maxRedirects: number;
  itemTtlSec: number;
  sessionValidityMin: number;
  sessionMode: SessionMode;
  singleUseAdmission: boolean;
  admissionTtlSec: number; // ≤ 120
  identityPolicy: IdentityPolicy;
  pow: { enabled: boolean; diff: number }; // leading zero bits; adaptive later
  captcha: { mode: "off" | "risk" | "always"; siteKey: string | null };
  /** Allowed target URL prefixes (scheme + host + optional path prefix), e.g. https://tazkarti.com/book/ */
  targetAllowlist: string[];
  afterRedirectUrl: string | null;
  usersAheadCap: number | null;
  /** false = the page never shows a number of people ahead (progress and ETA only). */
  showUsersAhead: boolean;
  pollAfterSec: number;
  noShow: { enabled: boolean; alpha: number; beta: number };
  layoutRef: string | null; // "{layoutId}@{version}"
  message: { en: string; ar: string } | null;
  /** Safety-net settings; required when mode = "safety_net", otherwise null (wave 5). */
  safetyNet: SafetyNetConfig | null;
  /** Evaluated in memory by the Front API at challenge/enqueue, in order; first match wins. */
  accessRules: AccessRule[];
  /** PoW difficulty for attested native apps (D19); null = same as `pow.diff`. */
  attestedPowDiff: number | null;
  /** Wave 6: invite-only (presale) rooms. */
  access: RoomAccessMode;
  /** Wave 6: AIMD outflow driven by checkout health (doc 30 §6.4); null = fixed `outflowPerMin`. */
  dynamicOutflow: DynamicOutflowConfig | null;
  /**
   * Wave 6: max admitted visitors with a live session (doc 30 §4.6). Only allowed with
   * `sessionMode = "f"` (fixed); null = no cap. Redeem returns RATE_LIMITED while full.
   */
  concurrencyCap: number | null;
  /** Wave 6: "turn is near" notifications through Tazkarti's notification service (D13). */
  notify: NotifyConfig;
  publishedAt: string;
}

// ---------- Wave 6: invites, dynamic outflow, concurrency cap, notifications ----------
export type RoomAccessMode = "public" | "invite";

/**
 * Invite token claims (JWS typ `flowgate-inv+jws`, `invite` keyring, issued by admin-api).
 * `ih` = invite hash = b64u(HMAC-SHA256(FLOWGATE_HASH_PEPPER, "inv:" + rid + ":" + type + ":" + key)),
 * type = "code" (key = the code upper-cased with spaces and dashes removed), "userId" (key = the
 * Tazkarti user id from the verified login) or "token" (key = a random 16-byte id per issued token).
 * The Front API can compute it from what the visitor presents; admin-api (which also needs the
 * pepper) writes the same hashes to the Redis `invites` set and `invite_entry.key_hash`.
 * Single use: the enqueue call removes `ih` from the set atomically.
 */
export interface InviteClaims {
  rid: string;
  ih: string;
  /** Unix seconds. */
  exp: number;
  iat: number;
}

/**
 * AIMD (doc 30 §6.4). Every `stepSec`, with fresh health (≤ `staleAfterSec` old):
 * healthy → outflow × (1 + increasePct/100); breach → outflow × decreaseFactor; clamped to
 * [minPerMin, maxPerMin]. Stale health → hold (no change) and raise `flowgate_dynamic_outflow_stale`.
 * Healthy = p95Ms ≤ sloP95Ms AND errorRate ≤ sloErrorRate. The effective value replaces
 * `outflowPerMin` in the tick and survives leader changes (room state field `dynOutflow`).
 */
export interface DynamicOutflowConfig {
  /** Name of the checkout back end whose health drives this room (matches CheckoutHealthEvent.backend). */
  backend: string;
  minPerMin: number;
  maxPerMin: number;
  increasePct: number; // 1..50
  decreaseFactor: number; // 0.3..0.95 (doc 30: 0.7)
  stepSec: number; // 10..300
  sloP95Ms: number;
  sloErrorRate: number; // 0..1
  staleAfterSec: number; // 30..600
}

/**
 * The controller emits `flowgate.visitor.notify` once per opted-in visitor when fewer than
 * `leadSec` seconds of outflow separate them from θ (or at eligibility if leadSec = 0).
 */
export interface NotifyConfig {
  enabled: boolean;
  leadSec: number; // 0..3600
}

// ---------- Wave 6: domain events (RabbitMQ, ADR-0013; exchange `flowgate` and `tazkarti`) ----------
/** Envelope for every event. `id` is unique (consumers dedupe on it); `at` is ISO-8601. */
export interface EventEnvelope<T extends string, D> {
  id: string;
  type: T;
  at: string;
  data: D;
}
/**
 * Format of a real queue id in events and connector accessors (`flowgateQid`, `FlowGateVisitor.qid`).
 * Issued qids are 22-char base64url; the range leaves room for format changes. Pseudo qids in
 * sessions (e.g. `"timeout"` after a safety-net timeout) never match (review #137).
 */
export const QID_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;

/** Consumed, routing key `tazkarti.order.completed`. One of qid / userId identifies the visitor. */
export type OrderCompletedEvent = EventEnvelope<
  "tazkarti.order.completed",
  { roomId?: string; eventId?: string; flowgateQid?: string; userId?: string; orderId: string }
>;
/** Consumed, `tazkarti.checkout.health`, expected every ≤ 15 s per back end. */
export type CheckoutHealthEvent = EventEnvelope<
  "tazkarti.checkout.health",
  { backend: string; p95Ms: number; errorRate: number; windowSec: number }
>;
/** Consumed, `tazkarti.event.soldout`: rooms with this `tazkartiEventId` get the `post` command. */
export type EventSoldOutEvent = EventEnvelope<"tazkarti.event.soldout", { eventId: string }>;
/** Emitted, `flowgate.room.phase_changed`. */
export type RoomPhaseChangedEvent = EventEnvelope<
  "flowgate.room.phase_changed",
  { roomId: string; from: RoomPhase | null; to: RoomPhase; tazkartiEventId: string | null }
>;
/** Emitted, `flowgate.room.stats.minute` (one per room per minute; same row as room_stats_minute). */
export type RoomStatsMinuteEvent = EventEnvelope<"flowgate.room.stats.minute", RoomStatsMinute>;
/** Emitted, `flowgate.visitor.notify`: Tazkarti's notification service sends the push/SMS (D13). */
export type VisitorNotifyEvent = EventEnvelope<
  "flowgate.visitor.notify",
  {
    roomId: string;
    tazkartiEventId: string | null;
    /** Tazkarti user id from the verified login (notifications need a logged-in visitor). */
    userId: string;
    kind: "turn_near" | "eligible";
    /** Estimated seconds until eligible (0 when eligible). */
    etaSec: number;
    /** Where the visitor resumes (the queue page URL for the room). */
    resumeUrl: string;
  }
>;
export type ConsumedEvent = OrderCompletedEvent | CheckoutHealthEvent | EventSoldOutEvent;
export type EmittedEvent = RoomPhaseChangedEvent | RoomStatsMinuteEvent | VisitorNotifyEvent;

/** One row of `room_stats_minute` (doc 40 §2). Counters are for the minute; gauges at its end. */
export interface RoomStatsMinute {
  roomId: string;
  minute: string; // ISO-8601, UTC, second = 0
  enqueued: number;
  redeemed: number;
  cancelled: number;
  completed: number;
  rejectedPow: number;
  rejectedCaptcha: number;
  rejectedRule: number;
  queueSize: number;
  theta: number;
  outflowTargetPerMin: number;
  outflowEffectivePerMin: number;
  redeemThrottled: number;
  /** null when no visitor was redeemed in the minute. */
  waitP50Sec: number | null;
  waitP95Sec: number | null;
}

// ---------- Safety net (doc 30 §4.7, §5.4; wave 5) ----------
/**
 * Dormant → active when inflow over the last minute ≥ `activatePerMin`.
 * Active → dormant when the queue is empty AND inflow stayed < `deactivatePerMin` for
 * `deactivateAfterMin` consecutive minutes (hysteresis: deactivatePerMin < activatePerMin).
 * Inflow = try-pass calls counted per pod in memory and flushed every second to
 * `flowgate:{R}:inflow` (field `{podId}:{epochSec}`), summed by the controller over 60 s.
 */
export interface SafetyNetConfig {
  activatePerMin: number;
  deactivatePerMin: number;
  deactivateAfterMin: number;
  /** Connector behaviour when try-pass times out or errors while the room is DORMANT. */
  timeoutPolicy: "open" | "closed";
  /** Session minutes for an `rt=timeout` fail-open pass (Queue-it parity: 3). */
  timeoutSessionMin: number;
  /** Connector try-pass timeout, 300..800 ms. */
  tryPassTimeoutMs: number;
}

/** `POST /v1/rooms/{rid}/try-pass`, connector → Front API, signed like consume/cancel. */
export interface TryPassRequest {
  clientIpHash: string; // iph (connector computes with the shared pepper)
  ua: string; // truncated to 256 chars
  url: string; // the protected URL (becomes `tgt` when passing)
  idh?: string;
}
export type TryPassResponse =
  | { decision: "pass"; admissionToken: string; expiresIn: number } // rt=safetynet
  | { decision: "queue"; queueUrl: string };

/**
 * Review H1 (fail policy, ADR-0008 / doc 30 §4.8). The connector applies `timeoutPolicy` ONLY when
 * no HTTP response arrived (timeout, connection error). ANY HTTP response other than 200 (429,
 * 503, 404, 400, 401/403, 5xx) means the Front API decided or is degraded: the connector fails
 * CLOSED for that request (queue redirect when it can build one, else 503). Additionally the
 * connector remembers the last try-pass answer per room for `TRY_PASS_ACTIVE_MEMORY_SEC`: if the
 * room was last answered "queue", a later timeout also fails closed. The Front API never sheds
 * (429) try-pass; it answers "queue" when the room is active and overloaded.
 */
export const TRY_PASS_ACTIVE_MEMORY_SEC = 60;

// ---------- Access rules (ADR-0014; wave 5) ----------
/**
 * Conditions are ANDed; each list matches if ANY entry matches. A rule with no conditions never
 * matches. `iphs` are IP-prefix hashes (as in tickets), so analytics can produce rules without raw IPs.
 * Actions: `block` → 403 BLOCKED_BY_RULE at challenge/enqueue; `challenge` → CAPTCHA required even if
 * the room's captcha mode is off/risk; `allow` → exempt from PoW/CAPTCHA (trusted partner networks;
 * never from the queue itself).
 */
export interface AccessRule {
  id: string;
  action: "block" | "challenge" | "allow";
  conditions: {
    cidrs?: string[]; // IPv4/IPv6 CIDR, checked against the trusted client IP
    iphs?: string[];
    countries?: string[]; // ISO-3166 alpha-2 from CF-IPCountry
    asns?: number[]; // from the edge header configured in FRONT_ASN_HEADER (optional)
    uaContains?: string[]; // case-insensitive substrings
  };
  expiresAt: string | null; // ISO-8601; expired rules are dropped at publish and ignored at runtime
  note: string | null;
}

// ---------- Native apps (ADR-0016, D19; wave 5) ----------
/**
 * `POST /v1/rooms/{rid}/challenge` may carry an attestation (body below, JSON). When it verifies,
 * the challenge has `att` set and `diff = attestedPowDiff`. Unverifiable or absent → normal challenge.
 * The plain `GET`/body-less form keeps working for the web.
 */
export interface ChallengeRequest {
  attestation?: {
    platform: "android" | "ios";
    /** Android: Play Integrity token. iOS: base64 App Attest assertion (CBOR). */
    token: string;
    /** iOS: App Attest key id (attested once via POST /v1/attest/ios/register). */
    keyId?: string;
  };
}

// ---------- Integration config snapshot (control plane → connectors) ----------
export type TriggerValidator = "url" | "path" | "host" | "cookie" | "header" | "user-agent";
export type TriggerOperator =
  "equals" | "contains" | "starts-with" | "ends-with" | "regex" | "exists";
export interface TriggerPart {
  validator: TriggerValidator;
  /** Cookie or header name (cookie / header validators). */
  name?: string;
  operator: TriggerOperator;
  values: string[]; // any value matches
  negate: boolean;
  ignoreCase: boolean;
}
export interface Trigger {
  parts: TriggerPart[];
  logic: "and" | "or";
}
export interface IntegrationAction {
  type: "queue" | "cancel" | "ignore";
  rid: string;
  layoutId?: string;
  locale?: "ar" | "en";
}
export interface IntegrationRule {
  name: string;
  triggers: Trigger[]; // a rule matches if ANY trigger matches
  action: IntegrationAction;
}
export interface ConnectorRoomConfig {
  rid: string;
  enabled: boolean;
  mode: RoomMode;
  sessionValidityMin: number;
  sessionMode: SessionMode;
  cookieDomain: string | null;
  singleUseAdmission: boolean;
  consumeFailPolicy: "open" | "closed";
  identityRequired: boolean;
  /**
   * Wave 7 (review #112): the room uses the visitor's login (identityPolicy ≠ "none"). When the
   * connector knows the user, it appends an identity hand-off to the queue URL fragment.
   * Optional for snapshots published before wave 7 (absent = false).
   */
  identityHandoff?: boolean;
  /** A valid session for any of these rooms also passes this room (rt=exempt). */
  linkedRoomIds: string[];
  /** mode = "safety_net": try-pass settings (null otherwise). */
  safetyNet: Pick<
    SafetyNetConfig,
    "timeoutPolicy" | "timeoutSessionMin" | "tryPassTimeoutMs"
  > | null;
}
/** Served by `GET /v1/integrations/{iid}/config` as a JWS (typ flowgate-snap+jws, see JWS_TYP). */
export interface IntegrationConfigSnapshot {
  v: 1;
  iid: string;
  version: number;
  queueBaseUrl: string; // e.g. https://queue.tazkarti.com
  rooms: Record<string, ConnectorRoomConfig>;
  rules: IntegrationRule[]; // evaluated in order; the first match wins
  publishedAt: string;
}

/** Queue page URL: `{queueBaseUrl}/r/{rid}?target=<url>[&l=<layoutId>][&lang=ar|en]`. */
export function queueUrl(
  queueBaseUrl: string,
  rid: string,
  target: string,
  opts: { layoutId?: string; locale?: "ar" | "en" } = {},
): string {
  const u = new URL(`/r/${encodeURIComponent(rid)}`, queueBaseUrl);
  u.searchParams.set("target", target);
  if (opts.layoutId) u.searchParams.set("l", opts.layoutId);
  if (opts.locale) u.searchParams.set("lang", opts.locale);
  return u.toString();
}

// ---------- Connector ↔ client protocol ----------
export const HEADERS = {
  ajax: "x-flowgate-ajax",
  redirect: "x-flowgate-redirect",
  queue: "x-flowgate-queue", // native API clients: 403 + this header
  token: "x-flowgate-token",
  session: "x-flowgate-session",
  ticket: "x-flowgate-ticket", // GET /tickets/{qid}
  client: "x-flowgate-client", // "native" from the Tazkarti apps (ADR-0016)
  /** Wave 7: identity hand-off (`IdentityHandoff` token) sent by the queue page on challenge/enqueue. */
  identity: "x-flowgate-identity",
  /** Wave 7: `RepublishResult` JSON on admin responses whose change republished rooms (review #117). */
  republish: "x-flowgate-republish",
} as const;

// ---------- Wave 7: web login hand-off (review #112) ----------
/**
 * The queue page cannot read Tazkarti's login, so the connector (which knows the user and holds the
 * integration's HMAC keys) hands it over on the redirect to the queue:
 *
 *   {queueUrl}#idt=<token>        (URL fragment: never sent to servers, CDNs or logs)
 *   token = iid "." kid "." b64u(JSON IdentityHandoffClaims) "." b64u(HMAC-SHA256(secret, input))
 *   input = "flowgate-idt.v1." iid "." kid "." b64u(JSON claims)
 *
 * `secret` is the integration's connector key `kid` (the same keyring as connector request signing,
 * FRONT_INTEGRATION_KEYS on the Front API). The queue page removes the fragment with
 * `history.replaceState`, keeps the token in memory (sessionStorage across reloads) and sends it in
 * `x-flowgate-identity` on challenge and enqueue. The Front API accepts either a Tazkarti bearer JWT
 * (native apps) or a valid hand-off: `rid` must match, `exp − iat ≤ 600`, now ≤ exp, active or
 * retiring key. It is not single use (it only carries who the visitor is; the queue place is
 * deduped by idh). An invalid or expired hand-off is treated as "no login" (identityPolicy
 * "required" → ROOM_REQUIRES_LOGIN), never as an error that reveals why.
 */
export interface IdentityHandoffClaims {
  v: 1;
  rid: string;
  /** Tazkarti user id (the same value the connector checks against `idh`). */
  sub: string;
  iat: number;
  exp: number;
}
export const IDENTITY_HANDOFF_FRAGMENT = "idt";
export const IDENTITY_HANDOFF_MAX_TTL_SEC = 600;
export const QUERY_TOKEN = "flowgate_token";
export const cookieName = (rid: string) => `flowgate_s_${rid}`;

// ---------- Client-side helpers' contract ----------
export interface QueuePosition {
  eligible: boolean;
  usersAhead: number | null; // null before T0 (D10: no position in pre-queue)
  etaSec: number | null;
}
