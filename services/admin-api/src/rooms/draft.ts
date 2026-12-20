import {
  checkAllowlistEntry,
  dynamicOutflowShape,
  ITEM_TTL_ARCHIVE_GRACE_SEC,
  notifyProblems,
} from "@flowgate/db";
import type { RoomDraft, ValidationIssue } from "@flowgate/protocol";
import { issue } from "../errors.ts";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isInt = (v: unknown, min: number, max = 2_147_483_647): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
const isBool = (v: unknown): v is boolean => typeof v === "boolean";
const isStrArr = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr);
const isIso = (v: unknown): boolean => isStr(v) && !Number.isNaN(Date.parse(v));
const oneOf = <T extends string>(v: unknown, set: readonly T[]): v is T =>
  isStr(v) && (set as readonly string[]).includes(v);

export const ROOM_ID_RE = /^[a-z0-9][a-z0-9-]{1,62}$/;
const MAX_TEXT = 500;
const bilingual = (v: unknown): boolean =>
  isObj(v) && isStr(v.en) && isStr(v.ar) && v.en.length <= MAX_TEXT && v.ar.length <= MAX_TEXT;

const tzOk = (tz: unknown): boolean => {
  if (!isStr(tz)) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

/** Table defaults (doc 40 §2 / migration 0001) used when POST omits optional fields. */
export const DRAFT_DEFAULTS: Omit<RoomDraft, "id" | "displayName" | "outflowPerMin"> = {
  venue: null,
  mode: "scheduled",
  enabled: true,
  schedule: { prequeueStartAt: null, startAt: null, endAt: null, timezone: "Africa/Cairo" },
  tickMs: 1000,
  bucketBurstSec: 10,
  queueNumberValiditySec: 600,
  maxRedirects: 3,
  itemTtlSec: 86400,
  session: { validityMin: 20, mode: "f" },
  admissionTtlSec: 120,
  singleUseAdmission: true,
  identityPolicy: "none",
  pow: { enabled: true, diff: 8 },
  captcha: { mode: "off", siteKey: null },
  failPolicy: "closed",
  targetAllowlist: [],
  afterRedirectUrl: null,
  layoutId: null,
  allowedLayoutIds: [],
  defaultLocale: "ar",
  showUsersAhead: true,
  usersAheadCap: null,
  pollAfterSec: 15,
  noShow: { enabled: true, alpha: 0.5, beta: 0.5 },
  message: null,
  linkedRoomIds: [],
  expectedPeak: null,
  redisInstance: "default",
  safetyNet: null,
  attestedPowDiff: null,
  access: "public",
  dynamicOutflow: null,
  concurrencyCap: null,
  notify: { enabled: false, leadSec: 0 },
  tazkartiEventId: null,
};

const nullable =
  (f: (v: unknown) => boolean) =>
  (v: unknown): boolean =>
    v === null || f(v);

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** Shape + range checks for `SafetyNetConfig` (admin.ts "Wave 5 rules"). */
function safetyNetShape(v: unknown): string | null {
  if (!isObj(v)) return "must be an object or null";
  if (!isInt(v.activatePerMin, 1)) return "activatePerMin must be an integer >= 1";
  if (!isInt(v.deactivatePerMin, 0)) return "deactivatePerMin must be an integer >= 0";
  if (v.deactivatePerMin >= v.activatePerMin) return "deactivatePerMin must be < activatePerMin";
  if (!isInt(v.deactivateAfterMin, 1, 1440)) return "deactivateAfterMin must be 1..1440";
  if (!oneOf(v.timeoutPolicy, ["open", "closed"])) return "timeoutPolicy must be open | closed";
  if (!isInt(v.timeoutSessionMin, 1, 30)) return "timeoutSessionMin must be 1..30";
  if (!isInt(v.tryPassTimeoutMs, 300, 800)) return "tryPassTimeoutMs must be 300..800";
  const extra = Object.keys(v).filter((k) => !SAFETY_NET_KEYS.includes(k));
  return extra.length > 0 ? `unknown field(s): ${extra.join(", ")}` : null;
}
const SAFETY_NET_KEYS = [
  "activatePerMin",
  "deactivatePerMin",
  "deactivateAfterMin",
  "timeoutPolicy",
  "timeoutSessionMin",
  "tryPassTimeoutMs",
];

/** Per-field shape checks. Each returns a message when invalid, else null. */
const FIELD_CHECKS: { [K in keyof RoomDraft]: (v: unknown) => string | null } = {
  id: (v) => (isStr(v) && ROOM_ID_RE.test(v) ? null : "must match ^[a-z0-9][a-z0-9-]{1,62}$"),
  displayName: (v) => (bilingual(v) ? null : "must be {en, ar} strings"),
  venue: (v) => (nullable(bilingual)(v) ? null : "must be {en, ar} or null"),
  mode: (v) => (oneOf(v, ["scheduled", "safety_net", "always"]) ? null : "invalid mode"),
  enabled: (v) => (isBool(v) ? null : "must be boolean"),
  schedule: (v) =>
    isObj(v) &&
    nullable(isIso)(v.prequeueStartAt) &&
    nullable(isIso)(v.startAt) &&
    nullable(isIso)(v.endAt) &&
    tzOk(v.timezone)
      ? null
      : "must be {prequeueStartAt, startAt, endAt (ISO or null), timezone (IANA)}",
  outflowPerMin: (v) => (isInt(v, 1) ? null : "must be an integer >= 1"),
  tickMs: (v) => (isInt(v, 250, 5000) ? null : "must be an integer in 250..5000"),
  bucketBurstSec: (v) => (isInt(v, 1, 60) ? null : "must be an integer in 1..60"),
  queueNumberValiditySec: (v) => (isInt(v, 1) ? null : "must be an integer >= 1"),
  maxRedirects: (v) => (isInt(v, 1, 100) ? null : "must be an integer in 1..100"),
  itemTtlSec: (v) => (isInt(v, 60) ? null : "must be an integer >= 60"),
  session: (v) =>
    isObj(v) && isInt(v.validityMin, 1, 1440) && oneOf(v.mode, ["f", "s"])
      ? null
      : "must be {validityMin: 1..1440, mode: f|s}",
  admissionTtlSec: (v) => (isInt(v, 10, 120) ? null : "must be an integer in 10..120"),
  singleUseAdmission: (v) => (isBool(v) ? null : "must be boolean"),
  identityPolicy: (v) =>
    oneOf(v, ["none", "optional", "required"]) ? null : "none | optional | required",
  pow: (v) =>
    isObj(v) && isBool(v.enabled) && isInt(v.diff, 0, 24)
      ? null
      : "must be {enabled: boolean, diff: 0..24}",
  captcha: (v) =>
    isObj(v) && oneOf(v.mode, ["off", "risk", "always"]) && nullable(isStr)(v.siteKey)
      ? null
      : "must be {mode: off|risk|always, siteKey: string|null}",
  failPolicy: (v) => (oneOf(v, ["open", "closed"]) ? null : "open | closed"),
  targetAllowlist: (v) => {
    if (!isStrArr(v) || v.length > 100) return "must be an array of URL strings (max 100)";
    for (const e of v) {
      const m = checkAllowlistEntry(e);
      if (m) return m;
    }
    return null;
  },
  afterRedirectUrl: (v) => {
    if (v === null) return null;
    if (!isStr(v)) return "must be a string or null";
    return checkAllowlistEntry(v)?.replace("targetAllowlist entry", "URL") ?? null;
  },
  layoutId: (v) => (nullable(isStr)(v) ? null : "must be a string or null"),
  allowedLayoutIds: (v) => (isStrArr(v) && v.length <= 50 ? null : "must be an array of ids"),
  defaultLocale: (v) => (oneOf(v, ["ar", "en"]) ? null : "ar | en"),
  showUsersAhead: (v) => (isBool(v) ? null : "must be boolean"),
  usersAheadCap: (v) =>
    nullable((x) => isInt(x, 0))(v) ? null : "must be an integer >= 0 or null",
  pollAfterSec: (v) => (isInt(v, 1, 3600) ? null : "must be an integer in 1..3600"),
  noShow: (v) =>
    isObj(v) &&
    isBool(v.enabled) &&
    finite(v.alpha) &&
    finite(v.beta) &&
    v.alpha >= 0 &&
    v.beta >= 0
      ? null
      : "must be {enabled: boolean, alpha >= 0, beta >= 0}",
  message: (v) => (nullable(bilingual)(v) ? null : "must be {en, ar} or null"),
  linkedRoomIds: (v) => (isStrArr(v) && v.every((x) => ROOM_ID_RE.test(x)) ? null : "room ids"),
  expectedPeak: (v) => (nullable((x) => isInt(x, 1))(v) ? null : "must be an integer >= 1 or null"),
  redisInstance: (v) =>
    isStr(v) && /^[a-z0-9][a-z0-9-]{0,62}$/.test(v) ? null : "must be a Valkey instance name",
  safetyNet: (v) => (v === null ? null : safetyNetShape(v)),
  attestedPowDiff: (v) => (nullable((x) => isInt(x, 0, 24))(v) ? null : "must be 0..24 or null"),
  // Wave 6 (admin.ts "Wave 6 rules"); cross-field rules are in `crossCheckDraft`.
  access: (v) => (oneOf(v, ["public", "invite"]) ? null : "must be public or invite"),
  dynamicOutflow: (v) => (v === null ? null : (dynamicOutflowShape(v)[0] ?? null)),
  concurrencyCap: (v) =>
    nullable((x) => isInt(x, 1))(v) ? null : "must be an integer >= 1 or null",
  notify: (v) => notifyProblems(v)[0] ?? null,
  tazkartiEventId: (v) => (nullable((x) => isStr(x) && x.length <= 64)(v) ? null : "max 64 chars"),
};

const KEYS = Object.keys(FIELD_CHECKS) as (keyof RoomDraft)[];

/** Shape-checks the keys present in `input`. Unknown keys are rejected. */
export function checkDraftFields(input: unknown): {
  value: Partial<RoomDraft>;
  issues: ValidationIssue[];
} {
  const issues: ValidationIssue[] = [];
  if (!isObj(input))
    return { value: {}, issues: [issue("", "type", "body must be a JSON object")] };
  for (const k of Object.keys(input)) {
    if (!(KEYS as string[]).includes(k)) issues.push(issue(k, "unknown_field", "unknown field"));
  }
  const value: Obj = {};
  for (const k of KEYS) {
    if (!(k in input)) continue;
    const msg = FIELD_CHECKS[k](input[k]);
    if (msg) issues.push(issue(k, "invalid", msg));
    else value[k] = input[k];
  }
  return { value: value as Partial<RoomDraft>, issues };
}

/** Issue code for `captcha.mode: "risk"` (no risk engine exists yet; not in the architect-owned admin.ts). */
export const CAPTCHA_RISK_UNAVAILABLE = "captcha.riskUnavailable";

/** Cross-field rules on a complete draft (mirrors the table CHECKs and `validateRoomRow`). */
export function crossCheckDraft(d: RoomDraft): ValidationIssue[] {
  const out: ValidationIssue[] = [];
  const t = (s: string | null) => (s ? Date.parse(s) : null);
  if (d.captcha.mode === "risk")
    out.push(
      issue(
        "captcha.mode",
        CAPTCHA_RISK_UNAVAILABLE,
        'captcha mode "risk" is not available yet (no risk engine): use "off" or "always"',
      ),
    );
  const { prequeueStartAt: p0, startAt: s0, endAt: e0 } = d.schedule;
  const [p, s, e] = [t(p0), t(s0), t(e0)];
  if (p !== null && s !== null && p > s)
    out.push(issue("schedule.prequeueStartAt", "order", "must be <= startAt"));
  if (s !== null && e !== null && s > e)
    out.push(issue("schedule.startAt", "order", "must be <= endAt"));
  if (p !== null && e !== null && p > e)
    out.push(issue("schedule.prequeueStartAt", "order", "must be <= endAt"));
  if (d.queueNumberValiditySec < 3 * d.pollAfterSec)
    out.push(issue("queueNumberValiditySec", "range", "must be >= 3 x pollAfterSec"));
  // Redeem bucket capacity = outflowPerMin/60 × bucketBurstSec must hold at least one token (#65).
  if (d.bucketBurstSec * d.outflowPerMin < 60)
    out.push(
      issue(
        "bucketBurstSec",
        BUCKET_CAPACITY,
        "bucketBurstSec × outflowPerMin must be >= 60 (the redeem bucket needs capacity for 1 token)",
      ),
    );
  if (d.itemTtlSec < d.queueNumberValiditySec + ITEM_TTL_ARCHIVE_GRACE_SEC)
    out.push(
      issue(
        "itemTtlSec",
        ITEM_TTL_ARCHIVE,
        `must be >= queueNumberValiditySec + ${ITEM_TTL_ARCHIVE_GRACE_SEC} (eligible items must outlive the archive grace)`,
      ),
    );
  if (d.mode === "safety_net" && d.safetyNet === null)
    out.push(issue("safetyNet", "required", "is required when mode is safety_net"));
  if (d.mode !== "safety_net" && d.safetyNet !== null)
    out.push(issue("safetyNet", "ignored", "only used when mode is safety_net", "warning"));
  if (d.attestedPowDiff !== null && d.attestedPowDiff > d.pow.diff)
    out.push(issue("attestedPowDiff", "range", "must be <= pow.diff"));
  out.push(...crossCheckWave6(d));
  if (d.mode === "scheduled" && s === null && d.enabled)
    out.push(issue("schedule.startAt", "required", "scheduled rooms need startAt", "warning"));
  return out;
}

/** Wave 6 cross-field rules (admin.ts "Wave 6 rules"). */
function crossCheckWave6(d: RoomDraft): ValidationIssue[] {
  const out: ValidationIssue[] = [];
  if (d.concurrencyCap !== null && d.session.mode !== "f")
    out.push(
      issue(
        "concurrencyCap",
        "concurrencyCap.sliding",
        'a concurrency cap needs session.mode "f" (a sliding session has no fixed end)',
      ),
    );
  if (d.notify.enabled && d.identityPolicy === "none")
    out.push(
      issue("notify.enabled", "notify.identity", 'needs identityPolicy "optional" or "required"'),
    );
  const o = d.dynamicOutflow;
  if (o !== null) {
    if (o.minPerMin > o.maxPerMin)
      out.push(issue("dynamicOutflow.maxPerMin", "range", "must be >= minPerMin"));
    else if (d.outflowPerMin < o.minPerMin || d.outflowPerMin > o.maxPerMin)
      out.push(
        issue("outflowPerMin", "range", "must be within dynamicOutflow [minPerMin, maxPerMin]"),
      );
    if (d.bucketBurstSec * o.minPerMin < 60)
      out.push(
        issue(
          "dynamicOutflow.minPerMin",
          BUCKET_CAPACITY,
          "bucketBurstSec × minPerMin must be >= 60 (the redeem bucket needs capacity for 1 token)",
        ),
      );
  }
  return out;
}

export const BUCKET_CAPACITY = "bucket.capacity";
export const PER_MIN_RANGE = "perMin.range";
export const ITEM_TTL_ARCHIVE = "itemTtlSec.archive";

export const hasErrors = (issues: ValidationIssue[]): boolean =>
  issues.some((i) => i.severity === "error");

// ---------- DB mapping ----------
// biome-ignore lint/suspicious/noExplicitAny: raw pg row (snake_case, untyped), mapped once here
type Raw = Record<string, any>;
const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);
const dateOrNull = (s: string | null): Date | null => (s ? new Date(s) : null);

export function rowToDraft(x: Raw): RoomDraft {
  return {
    id: x.id,
    displayName: { en: x.display_name_en, ar: x.display_name_ar },
    venue:
      x.venue_en !== null || x.venue_ar !== null
        ? { en: x.venue_en ?? "", ar: x.venue_ar ?? "" }
        : null,
    mode: x.mode,
    enabled: x.enabled,
    schedule: {
      prequeueStartAt: iso(x.prequeue_start_at),
      startAt: iso(x.start_at),
      endAt: iso(x.end_at),
      timezone: x.timezone,
    },
    outflowPerMin: x.outflow_per_min,
    tickMs: x.tick_ms,
    bucketBurstSec: x.bucket_burst_sec,
    queueNumberValiditySec: x.queue_number_validity_sec,
    maxRedirects: x.max_redirects_per_qid,
    itemTtlSec: x.item_ttl_sec,
    session: { validityMin: x.session_validity_min, mode: x.session_mode },
    admissionTtlSec: x.admission_ttl_sec,
    singleUseAdmission: x.single_use_admission,
    identityPolicy: x.identity_policy,
    pow: { enabled: x.pow_enabled, diff: x.pow_diff },
    captcha: { mode: x.captcha_mode, siteKey: x.captcha_site_key },
    failPolicy: x.fail_policy,
    targetAllowlist: x.target_url_allowlist,
    afterRedirectUrl: x.after_redirect_url,
    layoutId: x.layout_id,
    allowedLayoutIds: x.allowed_layout_ids,
    defaultLocale: x.default_locale,
    showUsersAhead: x.show_users_ahead,
    usersAheadCap: x.users_ahead_cap,
    pollAfterSec: x.poll_after_sec,
    noShow: { enabled: x.noshow_comp, alpha: x.noshow_alpha, beta: x.noshow_beta },
    message:
      x.message_en !== null || x.message_ar !== null
        ? { en: x.message_en ?? "", ar: x.message_ar ?? "" }
        : null,
    linkedRoomIds: x.linked_room_ids,
    expectedPeak: x.expected_peak,
    redisInstance: x.redis_instance,
    safetyNet: x.safety_net ?? null,
    attestedPowDiff: x.attested_pow_diff ?? null,
    access: x.access_mode ?? "public",
    dynamicOutflow: x.dynamic_outflow ?? null,
    concurrencyCap: x.concurrency_cap ?? null,
    notify: x.notify ?? { enabled: false, leadSec: 0 },
    tazkartiEventId: x.tazkarti_event_id ?? null,
  };
}

/** Editable columns (excluding id/tenant/created_by), in a stable order. */
export function draftColumns(d: RoomDraft): [string, unknown][] {
  return [
    ["display_name_en", d.displayName.en],
    ["display_name_ar", d.displayName.ar],
    ["venue_en", d.venue?.en ?? null],
    ["venue_ar", d.venue?.ar ?? null],
    ["mode", d.mode],
    ["enabled", d.enabled],
    ["prequeue_start_at", dateOrNull(d.schedule.prequeueStartAt)],
    ["start_at", dateOrNull(d.schedule.startAt)],
    ["end_at", dateOrNull(d.schedule.endAt)],
    ["timezone", d.schedule.timezone],
    ["outflow_per_min", d.outflowPerMin],
    ["tick_ms", d.tickMs],
    ["bucket_burst_sec", d.bucketBurstSec],
    ["queue_number_validity_sec", d.queueNumberValiditySec],
    ["max_redirects_per_qid", d.maxRedirects],
    ["item_ttl_sec", d.itemTtlSec],
    ["session_validity_min", d.session.validityMin],
    ["session_mode", d.session.mode],
    ["admission_ttl_sec", d.admissionTtlSec],
    ["single_use_admission", d.singleUseAdmission],
    ["identity_policy", d.identityPolicy],
    ["pow_enabled", d.pow.enabled],
    ["pow_diff", d.pow.diff],
    ["captcha_mode", d.captcha.mode],
    ["captcha_site_key", d.captcha.siteKey],
    ["fail_policy", d.failPolicy],
    ["target_url_allowlist", d.targetAllowlist],
    ["after_redirect_url", d.afterRedirectUrl],
    ["layout_id", d.layoutId],
    ["allowed_layout_ids", d.allowedLayoutIds],
    ["default_locale", d.defaultLocale],
    ["show_users_ahead", d.showUsersAhead],
    ["users_ahead_cap", d.usersAheadCap],
    ["poll_after_sec", d.pollAfterSec],
    ["noshow_comp", d.noShow.enabled],
    ["noshow_alpha", d.noShow.alpha],
    ["noshow_beta", d.noShow.beta],
    ["message_en", d.message?.en ?? null],
    ["message_ar", d.message?.ar ?? null],
    ["linked_room_ids", d.linkedRoomIds],
    ["expected_peak", d.expectedPeak],
    ["redis_instance", d.redisInstance],
    ["safety_net", d.safetyNet === null ? null : JSON.stringify(d.safetyNet)],
    ["attested_pow_diff", d.attestedPowDiff],
    ["access_mode", d.access],
    ["dynamic_outflow", d.dynamicOutflow === null ? null : JSON.stringify(d.dynamicOutflow)],
    ["concurrency_cap", d.concurrencyCap],
    ["notify", JSON.stringify(d.notify)],
    ["tazkarti_event_id", d.tazkartiEventId],
  ];
}

/** Reads the room row (any tenant: callers have already scoped) and maps it to its draft. */
export async function loadDraft(
  db: { query: (sql: string, args: unknown[]) => Promise<{ rows: Raw[] }> },
  rid: string,
): Promise<RoomDraft> {
  const { rows } = await db.query("SELECT * FROM room WHERE id = $1", [rid]);
  if (!rows[0]) throw new Error(`room ${rid} not found`);
  return rowToDraft(rows[0]);
}
