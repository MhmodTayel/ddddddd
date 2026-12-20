/**
 * Flowgate shared contract. ARCHITECT-OWNED: do not change shapes or names without updating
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
  "queue" | "safetynet" | "bypass" | "idle" | "after" | "disabled" | "timeout" | "debug";
export type SessionMode = "f" | "s"; // fixed | sliding

/** JWS `typ` values. Verifiers MUST allowlist both alg ("EdDSA") and typ. */
export const JWS_TYP = {
  ticket: "flowgate-ticket+jws",
  admission: "flowgate-adm+jws",
  state: "flowgate-state+jws",
  challenge: "flowgate-chal+jws",
  snapshot: "flowgate-snap+jws",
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

/** Signed room state (doc 40 §3.4), served as a JWS (typ flowgate-state+jws). */
export interface RoomStateDoc {
  v: number; // monotonically increasing version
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
}
export interface EnqueueResponse {
  ticket: string;
  qid: string;
  phase: EnqueuePhase;
  stateUrl: string;
}
export interface RedeemRequest {
  ticket: string;
}
export interface RedeemResponse {
  redirectUrl: string;
  admissionToken: string;
  expiresIn: number;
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
  BAD_REQUEST: 400,
  INTERNAL: 500,
};

// ---------- Connector ↔ client protocol ----------
export const HEADERS = {
  ajax: "x-flowgate-ajax",
  redirect: "x-flowgate-redirect",
  queue: "x-flowgate-queue", // native API clients: 403 + this header
  token: "x-flowgate-token",
  session: "x-flowgate-session",
} as const;
export const QUERY_TOKEN = "flowgate_token";
export const cookieName = (rid: string) => `flowgate_s_${rid}`;

// ---------- Client-side helpers' contract ----------
export interface QueuePosition {
  eligible: boolean;
  usersAhead: number | null; // null before T0 (D10: no position in pre-queue)
  etaSec: number | null;
}
