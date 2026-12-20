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

export function validateRoomRow(r: RoomRow): string[] {
  const issues: string[] = validateSafetyNet(r);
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
