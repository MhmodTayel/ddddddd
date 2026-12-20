import { createHash } from "node:crypto";
import type { AccessRule, RoomConfigSnapshot } from "@flowgate/protocol";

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
  version: number;
  /** Non-expired access rules for this room (room + tenant-wide); loaded by `getRoom`. */
  accessRules?: AccessRule[];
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

export function validateRoomRow(r: RoomRow): string[] {
  const issues: string[] = [];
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
    safetyNet: null,
    accessRules: r.accessRules ?? [],
    attestedPowDiff: null,
    publishedAt: publishedAt.toISOString(),
  };
}

export const sha256Hex = (s: string): string =>
  createHash("sha256").update(s, "utf8").digest("hex");
