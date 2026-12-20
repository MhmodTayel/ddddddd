import { createHash } from "node:crypto";
import type {
  AccessRule,
  DynamicOutflowConfig,
  NotifyConfig,
  RoomAccessMode,
  RoomConfigSnapshot,
  SafetyNetConfig,
} from "@flowgate/protocol";

/** A `room` row in camelCase, plus the published version of its layout (LEFT JOIN). */
export interface RoomRow {
  id: string;
  tenantId: string;
  displayNameEn: string;
  displayNameAr: string;
  venueEn: string | null;
  venueAr: string | null;
  status: "draft" | "published" | "archived";
  enabled: boolean;
  mode: "scheduled" | "safety_net" | "always";
  prequeueStartAt: Date | null;
  startAt: Date | null;
  endAt: Date | null;
  outflowPerMin: number;
  tickMs: number;
  bucketBurstSec: number;
  sessionValidityMin: number;
  sessionMode: "f" | "s";
  queueNumberValiditySec: number;
  maxRedirectsPerQid: number;
  itemTtlSec: number;
  admissionTtlSec: number;
  noshowComp: boolean;
  noshowAlpha: number;
  noshowBeta: number;
  identityPolicy: "none" | "optional" | "required";
  captchaMode: "off" | "risk" | "always";
  captchaSiteKey: string | null;
  powEnabled: boolean;
  powDiff: number;
  failPolicy: "open" | "closed";
  targetUrlAllowlist: string[];
  afterRedirectUrl: string | null;
  layoutId: string | null;
  layoutPublishedVersion: number | null;
  defaultLocale: "ar" | "en";
  usersAheadCap: number | null;
  showUsersAhead: boolean;
  pollAfterSec: number;
  singleUseAdmission: boolean;
  linkedRoomIds: string[];
  messageEn: string | null;
  messageAr: string | null;
  /** `room.safety_net` jsonb; required when mode = safety_net. */
  safetyNet: SafetyNetConfig | null;
  version: number;
  /** Non-expired access rules for this room (room + tenant-wide); loaded by `getRoom`. */
  accessRules?: AccessRule[];
  /** `room.attested_pow_diff` (wave 5, review #103: was never mapped). */
  attestedPowDiff?: number | null;
  /** Wave 6 columns (migration 0008); optional until every caller maps them. */
  access?: RoomAccessMode;
  dynamicOutflow?: DynamicOutflowConfig | null;
  concurrencyCap?: number | null;
  notify?: NotifyConfig;
  tazkartiEventId?: string | null;
}

export class ConfigValidationError extends Error {
  constructor(
    readonly rid: string,
    readonly issues: string[],
  ) {
    super(`room ${rid} config invalid: ${issues.join("; ")}`);
    this.name = "ConfigValidationError";
  }
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** https always; http only for localhost. Returns an issue string or null. */
export function checkAllowlistEntry(entry: string): string | null {
  let u: URL;
  try {
    u = new URL(entry);
  } catch {
    return `targetAllowlist entry is not a URL: ${entry}`;
  }
  if (u.protocol === "https:") return null;
  if (u.protocol === "http:" && LOCAL_HOSTS.has(u.hostname)) return null;
  return `targetAllowlist entry must be https (http only for localhost): ${entry}`;
}

const isInt = (v: unknown, min: number, max: number): boolean =>
  typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;

/** Validates `room.safety_net` (required for mode safety_net; ignored otherwise). */
export function validateSafetyNet(r: Pick<RoomRow, "mode" | "safetyNet">): string[] {
  if (r.mode !== "safety_net") return [];
  const s = r.safetyNet;
  if (!s) return ["safetyNet is required when mode is safety_net"];
  const issues: string[] = [];
  if (!isInt(s.activatePerMin, 1, 1e9))
    issues.push("safetyNet.activatePerMin must be an integer >= 1");
  if (!isInt(s.deactivatePerMin, 0, 1e9))
    issues.push("safetyNet.deactivatePerMin must be an integer >= 0");
  if (
    isInt(s.activatePerMin, 1, 1e9) &&
    isInt(s.deactivatePerMin, 0, 1e9) &&
    s.deactivatePerMin >= s.activatePerMin
  )
    issues.push("safetyNet.deactivatePerMin must be < activatePerMin");
  if (!isInt(s.deactivateAfterMin, 1, 1440))
    issues.push("safetyNet.deactivateAfterMin must be an integer 1..1440");
  if (s.timeoutPolicy !== "open" && s.timeoutPolicy !== "closed")
    issues.push('safetyNet.timeoutPolicy must be "open" or "closed"');
  if (!isInt(s.timeoutSessionMin, 1, 30))
    issues.push("safetyNet.timeoutSessionMin must be an integer 1..30");
  if (!isInt(s.tryPassTimeoutMs, 300, 800))
    issues.push("safetyNet.tryPassTimeoutMs must be an integer 300..800");
  return issues;
}

const isNum = (v: unknown, min: number, max: number): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= min && v <= max;

const DYNAMIC_OUTFLOW_KEYS = [
  "backend",
  "minPerMin",
  "maxPerMin",
  "increasePct",
  "decreaseFactor",
  "stepSec",
  "sloP95Ms",
  "sloErrorRate",
  "staleAfterSec",
];

/**
 * Shape and range problems of a `DynamicOutflowConfig` (contract.ts comments), plus the
 * relation to the room: outflowPerMin within [minPerMin, maxPerMin] and the redeem-bucket rule
 * (`bucketBurstSec × minPerMin ≥ 60`) at the minimum. Pure; messages are prefixed with a code.
 */
export function dynamicOutflowProblems(
  v: unknown,
  room: { outflowPerMin: number; bucketBurstSec: number },
): string[] {
  const shape = dynamicOutflowShape(v);
  if (shape.length > 0) return shape;
  const d = v as Record<string, unknown>;
  const out: string[] = [];
  const min = d.minPerMin as number;
  const max = d.maxPerMin as number;
  if (min > max) out.push("dynamicOutflow.minPerMin must be <= maxPerMin");
  else if (room.outflowPerMin < min || room.outflowPerMin > max)
    out.push("dynamicOutflow: outflowPerMin must be within [minPerMin, maxPerMin]");
  if (room.bucketBurstSec * min < 60)
    out.push(
      `bucket.capacity: dynamicOutflow.minPerMin x bucketBurstSec must be >= 60 (got ${min} x ${room.bucketBurstSec})`,
    );
  return out;
}

/** Shape and per-field range problems of a `DynamicOutflowConfig` (no relation to the room). */
export function dynamicOutflowShape(v: unknown): string[] {
  if (typeof v !== "object" || v === null || Array.isArray(v))
    return ["dynamicOutflow must be an object or null"];
  const d = v as Record<string, unknown>;
  const out: string[] = [];
  if (typeof d.backend !== "string" || d.backend.trim() === "" || d.backend.length > 64)
    out.push("dynamicOutflow.backend must be a non-empty string (max 64 chars)");
  if (!isInt(d.minPerMin, 1, 1e9)) out.push("dynamicOutflow.minPerMin must be an integer >= 1");
  if (!isInt(d.maxPerMin, 1, 1e9)) out.push("dynamicOutflow.maxPerMin must be an integer >= 1");
  if (!isNum(d.increasePct, 1, 50)) out.push("dynamicOutflow.increasePct must be 1..50");
  if (!isNum(d.decreaseFactor, 0.3, 0.95))
    out.push("dynamicOutflow.decreaseFactor must be 0.3..0.95");
  if (!isInt(d.stepSec, 10, 300)) out.push("dynamicOutflow.stepSec must be an integer 10..300");
  if (!isNum(d.sloP95Ms, 1, 3_600_000)) out.push("dynamicOutflow.sloP95Ms must be > 0");
  if (!isNum(d.sloErrorRate, 0, 1)) out.push("dynamicOutflow.sloErrorRate must be 0..1");
  if (!isInt(d.staleAfterSec, 30, 600))
    out.push("dynamicOutflow.staleAfterSec must be an integer 30..600");
  const extra = Object.keys(d).filter((k) => !DYNAMIC_OUTFLOW_KEYS.includes(k));
  if (extra.length > 0) out.push(`dynamicOutflow has unknown field(s): ${extra.join(", ")}`);
  return out;
}

/** Shape problems of `NotifyConfig`. */
export function notifyProblems(v: unknown): string[] {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return ["notify must be an object"];
  const n = v as Record<string, unknown>;
  const out: string[] = [];
  if (typeof n.enabled !== "boolean") out.push("notify.enabled must be boolean");
  if (!isInt(n.leadSec, 0, 3600)) out.push("notify.leadSec must be an integer 0..3600");
  const extra = Object.keys(n).filter((k) => k !== "enabled" && k !== "leadSec");
  if (extra.length > 0) out.push(`notify has unknown field(s): ${extra.join(", ")}`);
  return out;
}

/** Wave 6 room rules (admin.ts "Wave 6 rules"). Messages that carry a code are `code: text`. */
export function validateWave6(r: RoomRow): string[] {
  const issues: string[] = [];
  if (r.access !== undefined && r.access !== "public" && r.access !== "invite")
    issues.push("access must be public or invite");
  if (r.dynamicOutflow != null) issues.push(...dynamicOutflowProblems(r.dynamicOutflow, r));
  if (r.concurrencyCap != null) {
    if (!isInt(r.concurrencyCap, 1, 1e9)) issues.push("concurrencyCap must be an integer >= 1");
    else if (r.sessionMode !== "f")
      issues.push(
        'concurrencyCap.sliding: concurrencyCap needs sessionMode "f" (a sliding session has no fixed end)',
      );
  }
  if (r.notify !== undefined) {
    const np = notifyProblems(r.notify);
    issues.push(...np);
    if (np.length === 0 && r.notify.enabled && r.identityPolicy === "none")
      issues.push('notify.identity: notify.enabled needs identityPolicy other than "none"');
  }
  if (
    r.tazkartiEventId != null &&
    (typeof r.tazkartiEventId !== "string" || r.tazkartiEventId.length > 64)
  )
    issues.push("tazkartiEventId must be a string of at most 64 chars");
  return issues;
}

/** Seconds an eligible item must outlive its queue-number validity (archive grace, review #125). */
export const ITEM_TTL_ARCHIVE_GRACE_SEC = 900;

export function validateRoomRow(r: RoomRow): string[] {
  const issues: string[] = [...validateSafetyNet(r), ...validateWave6(r)];
  if (!(r.outflowPerMin > 0)) issues.push("outflowPerMin must be > 0");
  // The redeem bucket must hold at least one whole token (review #65): burst seconds x per-minute
  // rate >= 60, otherwise capacity < 1 and nobody could ever be admitted.
  if (r.outflowPerMin > 0 && r.bucketBurstSec * r.outflowPerMin < 60)
    issues.push(
      `bucket.capacity: bucketBurstSec x outflowPerMin must be >= 60 (got ${r.bucketBurstSec} x ${r.outflowPerMin}); raise the burst or the outflow`,
    );
  const t = (d: Date | null) => (d ? d.getTime() : null);
  const [p, s, e] = [t(r.prequeueStartAt), t(r.startAt), t(r.endAt)];
  if (p !== null && s !== null && p > s) issues.push("prequeueStartAt must be <= startAt");
  if (s !== null && e !== null && s > e) issues.push("startAt must be <= endAt");
  if (p !== null && e !== null && p > e) issues.push("prequeueStartAt must be <= endAt");
  if (r.queueNumberValiditySec < 3 * r.pollAfterSec)
    issues.push("queueNumberValiditySec must be >= 3 x pollAfterSec");
  if (r.itemTtlSec < r.queueNumberValiditySec + ITEM_TTL_ARCHIVE_GRACE_SEC)
    issues.push(
      `itemTtlSec.archive: itemTtlSec must be >= queueNumberValiditySec + ${ITEM_TTL_ARCHIVE_GRACE_SEC} (got ${r.itemTtlSec} vs ${r.queueNumberValiditySec})`,
    );
  for (const entry of r.targetUrlAllowlist) {
    const issue = checkAllowlistEntry(entry);
    if (issue) issues.push(issue);
  }
  return issues;
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);

/** Pure mapping room row → RoomConfigSnapshot. Throws ConfigValidationError on invalid config. */
export function buildRoomSnapshot(
  r: RoomRow,
  version: number,
  publishedAt: Date = new Date(),
): RoomConfigSnapshot {
  const issues = validateRoomRow(r);
  if (issues.length > 0) throw new ConfigValidationError(r.id, issues);
  const hasMessage = r.messageEn !== null || r.messageAr !== null;
  return {
    v: 1,
    rid: r.id,
    version,
    enabled: r.enabled,
    mode: r.mode,
    title: { en: r.displayNameEn, ar: r.displayNameAr },
    venue:
      r.venueEn !== null || r.venueAr !== null
        ? { en: r.venueEn ?? "", ar: r.venueAr ?? "" }
        : null,
    defaultLocale: r.defaultLocale,
    prequeueStartAt: iso(r.prequeueStartAt),
    startAt: iso(r.startAt),
    endAt: iso(r.endAt),
    outflowPerMin: r.outflowPerMin,
    tickMs: r.tickMs,
    bucketBurstSec: r.bucketBurstSec,
    queueNumberValiditySec: r.queueNumberValiditySec,
    maxRedirects: r.maxRedirectsPerQid,
    itemTtlSec: r.itemTtlSec,
    sessionValidityMin: r.sessionValidityMin,
    sessionMode: r.sessionMode,
    singleUseAdmission: r.singleUseAdmission,
    admissionTtlSec: r.admissionTtlSec,
    identityPolicy: r.identityPolicy,
    pow: { enabled: r.powEnabled, diff: r.powDiff },
    captcha: { mode: r.captchaMode, siteKey: r.captchaSiteKey },
    targetAllowlist: r.targetUrlAllowlist,
    afterRedirectUrl: r.afterRedirectUrl,
    // show_users_ahead=false hides the number entirely: cap 0.
    usersAheadCap: r.usersAheadCap,
    showUsersAhead: r.showUsersAhead,
    pollAfterSec: r.pollAfterSec,
    noShow: { enabled: r.noshowComp, alpha: r.noshowAlpha, beta: r.noshowBeta },
    layoutRef:
      r.layoutId !== null && r.layoutPublishedVersion !== null
        ? `${r.layoutId}@${r.layoutPublishedVersion}`
        : null,
    message: hasMessage ? { en: r.messageEn ?? "", ar: r.messageAr ?? "" } : null,
    safetyNet: r.mode === "safety_net" ? r.safetyNet : null,
    accessRules: r.accessRules ?? [],
    attestedPowDiff: r.attestedPowDiff ?? null,
    access: r.access ?? "public",
    dynamicOutflow: r.dynamicOutflow ?? null,
    concurrencyCap: r.concurrencyCap ?? null,
    notify: r.notify ?? { enabled: false, leadSec: 0 },
    publishedAt: publishedAt.toISOString(),
  };
}

export const sha256Hex = (s: string): string =>
  createHash("sha256").update(s, "utf8").digest("hex");
