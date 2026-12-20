import type {
  DynamicOutflowConfig,
  RoomDraft,
  RoomPhase,
  RoomStatus,
  SafetyNetConfig,
  ValidationIssue,
} from "@flowgate/protocol";
import { intlLocale, t } from "../i18n/index.ts";
import { formatDateTime } from "../lib/datetime.ts";

export const ROOM_ID_RE = /^[a-z0-9][a-z0-9-]{1,62}$/;

export function defaultRoomDraft(id = ""): RoomDraft {
  return {
    id,
    displayName: { en: "", ar: "" },
    venue: null,
    mode: "scheduled",
    enabled: true,
    schedule: { prequeueStartAt: null, startAt: null, endAt: null, timezone: "Africa/Cairo" },
    outflowPerMin: 3000,
    tickMs: 1000,
    bucketBurstSec: 10,
    queueNumberValiditySec: 3600,
    maxRedirects: 3,
    itemTtlSec: 900,
    session: { validityMin: 15, mode: "f" },
    admissionTtlSec: 60,
    singleUseAdmission: true,
    identityPolicy: "none",
    pow: { enabled: true, diff: 16 },
    captcha: { mode: "off", siteKey: null },
    failPolicy: "closed",
    targetAllowlist: ["https://tazkarti.com/"],
    afterRedirectUrl: null,
    layoutId: null,
    allowedLayoutIds: [],
    defaultLocale: "ar",
    showUsersAhead: true,
    usersAheadCap: null,
    pollAfterSec: 5,
    noShow: { enabled: true, alpha: 0.3, beta: 0.1 },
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
}

/** Starting values when a room is switched to "safety net" (Queue-it parity for the session). */
export function defaultSafetyNet(): SafetyNetConfig {
  return {
    activatePerMin: 3000,
    deactivatePerMin: 1000,
    deactivateAfterMin: 15,
    timeoutPolicy: "open",
    timeoutSessionMin: 3,
    tryPassTimeoutMs: 500,
  };
}

/**
 * Mode change keeping `safetyNet` consistent with the API: required (and defaulted) for
 * "safety_net", `null` for every other mode (otherwise the API answers with an "ignored" warning).
 */
export function withMode(d: RoomDraft, mode: RoomDraft["mode"]): Partial<RoomDraft> {
  if (mode === "safety_net") return { mode, safetyNet: d.safetyNet ?? defaultSafetyNet() };
  return { mode, safetyNet: null };
}

/**
 * Starting values when dynamic outflow is switched on (doc 30 §6.4: decrease 0.7), scaled to the
 * room's fixed outflow so `min ≤ outflowPerMin ≤ max` holds from the start.
 */
export function defaultDynamicOutflow(outflowPerMin: number): DynamicOutflowConfig {
  const base = Number.isInteger(outflowPerMin) && outflowPerMin > 0 ? outflowPerMin : 1000;
  return {
    backend: "",
    minPerMin: Math.max(1, Math.round(base * 0.2)),
    maxPerMin: Math.min(1_000_000, base * 2),
    increasePct: 10,
    decreaseFactor: 0.7,
    stepSec: 30,
    sloP95Ms: 1500,
    sloErrorRate: 0.02,
    staleAfterSec: 90,
  };
}

const err = (path: string, code: string, message: string): ValidationIssue => ({
  path,
  code,
  message,
  severity: "error",
});

const isInt = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n);

function intRange(
  out: ValidationIssue[],
  path: string,
  v: number,
  min: number,
  max: number,
  label: string,
): void {
  if (!isInt(v) || v < min || v > max) {
    out.push(err(path, "range", t.validation.range(label, min, max)));
  }
}

/** Mirrors the API's `safetyNetShape` (admin-api rooms/draft.ts); paths are `safetyNet.<field>`. */
export function validateSafetyNet(sn: SafetyNetConfig): ValidationIssue[] {
  const V = t.validation;
  const L = V.labels;
  const out: ValidationIssue[] = [];
  const int = (k: keyof SafetyNetConfig, min: number, max: number, label: string) => {
    const v = sn[k];
    if (!isInt(v) || v < min || v > max) {
      out.push(err(`safetyNet.${k}`, "range", V.range(label, min, max)));
    }
  };
  const atLeast = (k: "activatePerMin" | "deactivatePerMin", min: number, label: string) => {
    const v = sn[k];
    if (!isInt(v) || v < min) out.push(err(`safetyNet.${k}`, "range", V.atLeast(label, min)));
  };
  atLeast("activatePerMin", 1, L.snActivate);
  atLeast("deactivatePerMin", 0, L.snDeactivate);
  int("deactivateAfterMin", 1, 1440, L.snAfter);
  int("timeoutSessionMin", 1, 30, L.snSession);
  int("tryPassTimeoutMs", 300, 800, L.snTimeout);
  if (
    isInt(sn.activatePerMin) &&
    isInt(sn.deactivatePerMin) &&
    sn.deactivatePerMin >= sn.activatePerMin
  ) {
    out.push(err("safetyNet.deactivatePerMin", "order", V.snHysteresis));
  }
  if (sn.timeoutPolicy !== "open" && sn.timeoutPolicy !== "closed") {
    out.push(err("safetyNet.timeoutPolicy", "invalid", V.snPolicy));
  }
  return out;
}

const isHttps = (s: string) => /^https:\/\/[^\s/]+\S*$/.test(s);

/** Mirrors the contract (`RoomDraft`, `RoomConfigSnapshot`): returns all issues, empty = valid. */
export function validateRoomDraft(d: RoomDraft, opts: { isNew?: boolean } = {}): ValidationIssue[] {
  const V = t.validation;
  const L = V.labels;
  const out: ValidationIssue[] = [];
  if (opts.isNew && !ROOM_ID_RE.test(d.id)) out.push(err("id", "pattern", V.id));
  if (!d.displayName.en.trim()) out.push(err("displayName.en", "required", V.nameEn));
  if (!d.displayName.ar.trim()) out.push(err("displayName.ar", "required", V.nameAr));
  const v = d.venue;
  if (v && (!v.en.trim() || !v.ar.trim())) out.push(err("venue", "required", V.venue));
  const s = d.schedule;
  if (d.mode === "scheduled" && !s.startAt) {
    out.push(err("schedule.startAt", "required", V.startRequired));
  }
  const ms = (x: string | null) => (x ? Date.parse(x) : null);
  const pre = ms(s.prequeueStartAt);
  const start = ms(s.startAt);
  const end = ms(s.endAt);
  if (pre !== null && start !== null && pre > start) {
    out.push(err("schedule.prequeueStartAt", "order", V.preOrder));
  }
  if (start !== null && end !== null && end <= start) {
    out.push(err("schedule.endAt", "order", V.endOrder));
  }
  intRange(out, "outflowPerMin", d.outflowPerMin, 1, 1_000_000, L.outflow);
  intRange(out, "tickMs", d.tickMs, 250, 5000, L.tick);
  intRange(out, "bucketBurstSec", d.bucketBurstSec, 1, 120, L.burst);
  intRange(out, "queueNumberValiditySec", d.queueNumberValiditySec, 60, 86_400, L.qnv);
  intRange(out, "maxRedirects", d.maxRedirects, 1, 20, L.redirects);
  intRange(out, "itemTtlSec", d.itemTtlSec, 30, 86_400, L.itemTtl);
  intRange(out, "session.validityMin", d.session.validityMin, 1, 1440, L.sessionValidity);
  intRange(out, "admissionTtlSec", d.admissionTtlSec, 5, 120, L.admissionTtl);
  intRange(out, "pollAfterSec", d.pollAfterSec, 1, 60, L.poll);
  if (d.pow.enabled) intRange(out, "pow.diff", d.pow.diff, 1, 28, L.pow);
  if (!bucketHoldsAToken(d)) out.push(err("bucket.capacity", "capacity", V.bucketCapacity));
  // Review H4: risk mode has no engine yet; the API refuses it (422 captcha.riskUnavailable).
  if (d.captcha.mode === "risk") out.push(err("captcha.mode", "riskUnavailable", V.captchaRisk));
  if (d.captcha.mode !== "off" && !(d.captcha.siteKey ?? "").trim()) {
    out.push(err("captcha.siteKey", "required", V.siteKey));
  }
  d.targetAllowlist.forEach((u, i) => {
    if (!isHttps(u)) out.push(err(`targetAllowlist[${i}]`, "https", V.https));
  });
  if (d.targetAllowlist.length === 0) {
    out.push(err("targetAllowlist", "required", V.allowlistRequired));
  }
  if (d.afterRedirectUrl && !isHttps(d.afterRedirectUrl)) {
    out.push(err("afterRedirectUrl", "https", V.httpsUrl));
  }
  if (d.usersAheadCap !== null && (!isInt(d.usersAheadCap) || d.usersAheadCap < 1)) {
    out.push(err("usersAheadCap", "range", V.capRange));
  }
  if (d.noShow.enabled) {
    for (const k of ["alpha", "beta"] as const) {
      const x = d.noShow[k];
      if (typeof x !== "number" || x < 0 || x > 1) {
        out.push(err(`noShow.${k}`, "range", V.noShowRange(k)));
      }
    }
  }
  if (d.message && !d.message.en.trim() && !d.message.ar.trim()) {
    out.push(err("message", "required", V.messageEmpty));
  }
  if (d.expectedPeak !== null && (!isInt(d.expectedPeak) || d.expectedPeak < 1)) {
    out.push(err("expectedPeak", "range", V.peakRange));
  }
  if (d.layoutId && d.allowedLayoutIds.length > 0 && !d.allowedLayoutIds.includes(d.layoutId)) {
    out.push(err("layoutId", "allowed", V.layoutAllowed));
  }
  if (!d.redisInstance.trim()) out.push(err("redisInstance", "required", V.redisRequired));
  if (d.mode === "safety_net") {
    if (d.safetyNet === null) out.push(err("safetyNet", "required", V.snRequired));
    else out.push(...validateSafetyNet(d.safetyNet));
  }
  const a = d.attestedPowDiff;
  if (a !== null) {
    if (!isInt(a) || a < 0 || a > 24) out.push(err("attestedPowDiff", "range", V.attestedRange));
    else if (a > d.pow.diff) out.push(err("attestedPowDiff", "range", V.attestedOrder));
  }
  out.push(...validateWave6(d));
  return out;
}

/** True for a finite number (decimals allowed). */
const isNum = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

/** Mirrors the API's `dynamicOutflow` shape and "Wave 6 rules" (admin.ts); paths `dynamicOutflow.<field>`. */
export function validateDynamicOutflow(
  c: DynamicOutflowConfig,
  d: Pick<RoomDraft, "outflowPerMin" | "bucketBurstSec">,
): ValidationIssue[] {
  const V = t.validation;
  const L = V.labels;
  const out: ValidationIssue[] = [];
  const p = (k: keyof DynamicOutflowConfig) => `dynamicOutflow.${k}`;
  if (!c.backend.trim() || c.backend.trim().length > 64) {
    out.push(err(p("backend"), "required", V.doBackend));
  }
  intRange(out, p("minPerMin"), c.minPerMin, 1, 1_000_000, L.doMin);
  intRange(out, p("maxPerMin"), c.maxPerMin, 1, 1_000_000, L.doMax);
  if (!(isNum(c.increasePct) && c.increasePct >= 1 && c.increasePct <= 50)) {
    out.push(err(p("increasePct"), "range", V.numRange(L.doIncrease, 1, 50)));
  }
  if (!(isNum(c.decreaseFactor) && c.decreaseFactor >= 0.3 && c.decreaseFactor <= 0.95)) {
    out.push(err(p("decreaseFactor"), "range", V.numRange(L.doDecrease, 0.3, 0.95)));
  }
  intRange(out, p("stepSec"), c.stepSec, 10, 300, L.doStep);
  intRange(out, p("sloP95Ms"), c.sloP95Ms, 1, 3_600_000, L.doSloP95);
  if (!(isNum(c.sloErrorRate) && c.sloErrorRate >= 0 && c.sloErrorRate <= 1)) {
    out.push(err(p("sloErrorRate"), "range", V.numRange(L.doSloError, 0, 1)));
  }
  intRange(out, p("staleAfterSec"), c.staleAfterSec, 30, 600, L.doStale);
  if (isInt(c.minPerMin) && isInt(c.maxPerMin) && c.minPerMin > c.maxPerMin) {
    out.push(err(p("maxPerMin"), "order", V.doMinMax));
  }
  if (isInt(c.minPerMin) && isInt(d.outflowPerMin) && d.outflowPerMin < c.minPerMin) {
    out.push(err(p("minPerMin"), "order", V.doMinAboveOutflow(d.outflowPerMin)));
  }
  if (isInt(c.maxPerMin) && isInt(d.outflowPerMin) && d.outflowPerMin > c.maxPerMin) {
    out.push(err(p("maxPerMin"), "order", V.doMaxBelowOutflow(d.outflowPerMin)));
  }
  if (isInt(c.minPerMin) && c.minPerMin >= 1 && d.bucketBurstSec * c.minPerMin < 60) {
    out.push(err(p("minPerMin"), "bucket.capacity", V.doBucketAtMin(d.bucketBurstSec)));
  }
  return out;
}

/** Wave 6 room settings: access, dynamic outflow, concurrency cap, notifications, event id. */
export function validateWave6(d: RoomDraft): ValidationIssue[] {
  const V = t.validation;
  const out: ValidationIssue[] = [];
  if (d.access !== "public" && d.access !== "invite") {
    out.push(err("access", "invalid", V.accessInvalid));
  }
  if (d.dynamicOutflow) out.push(...validateDynamicOutflow(d.dynamicOutflow, d));
  if (d.concurrencyCap !== null) {
    if (d.session.mode !== "f")
      out.push(err("concurrencyCap", "concurrencyCap.sliding", V.capSliding));
    else intRange(out, "concurrencyCap", d.concurrencyCap, 1, 10_000_000, V.labels.concurrency);
  }
  if (d.notify.enabled && d.identityPolicy === "none") {
    out.push(err("notify.enabled", "notify.identity", V.notifyIdentity));
  }
  intRange(out, "notify.leadSec", d.notify.leadSec, 0, 3600, V.labels.notifyLead);
  const ev = d.tazkartiEventId;
  if (ev !== null && (!ev.trim() || ev.trim().length > 64 || /\s/.test(ev.trim()))) {
    out.push(err("tazkartiEventId", "pattern", V.eventId));
  }
  return out;
}

/**
 * Redeem-bucket capacity rule (review #65, API wave-4 rule): the bucket holds
 * `outflowPerMin / 60 × bucketBurstSec` tokens and must hold at least one, i.e.
 * `bucketBurstSec × outflowPerMin ≥ 60`. Same check as `buildRoomSnapshot` and the API (422 `bucket.capacity`).
 */
export const bucketHoldsAToken = (d: Pick<RoomDraft, "bucketBurstSec" | "outflowPerMin">) =>
  d.bucketBurstSec * d.outflowPerMin >= 60;

/**
 * The Valkey instance cannot change while the room is published and its phase is not idle/post
 * (API: 409 CONFLICT). A room with no live state (`null` phase) can still be moved.
 */
export function redisInstanceLocked(status: RoomStatus, phase: RoomPhase | null): boolean {
  if (status !== "published") return false;
  return phase !== null && phase !== "idle" && phase !== "post";
}

/** Issues keyed by path (first message wins) for inline field errors. */
export function issuesByPath(issues: ValidationIssue[]): Record<string, string> {
  const m: Record<string, string> = {};
  for (const i of issues) if (!(i.path in m)) m[i.path] = i.message;
  return m;
}

/** Only the top-level fields that differ: the body of `PATCH /rooms/:id`. */
export function buildPatch(base: RoomDraft, edited: RoomDraft): Partial<RoomDraft> {
  const patch: Record<string, unknown> = {};
  for (const k of Object.keys(edited) as (keyof RoomDraft)[]) {
    if (k === "id") continue;
    if (!same(base[k], edited[k])) patch[k] = edited[k];
  }
  return patch as Partial<RoomDraft>;
}

export interface DiffLine {
  /** Dotted path, e.g. "pow.diff" (stable id). */
  field: string;
  /** Human label in the UI language. */
  label: string;
  from: string;
  to: string;
}

type Kind =
  | "text"
  | "num"
  | "bool"
  | "time"
  | "list"
  | "mode"
  | "sessionMode"
  | "identity"
  | "captcha"
  | "failPolicy"
  | "timeoutPolicy"
  | "locale"
  | "access"
  | "percent";

interface Leaf {
  path: string;
  kind: Kind;
  get: (d: RoomDraft) => unknown;
}

const SAFETY_NET_LEAVES: Leaf[] = (
  [
    ["activatePerMin", "num"],
    ["deactivatePerMin", "num"],
    ["deactivateAfterMin", "num"],
    ["timeoutPolicy", "timeoutPolicy"],
    ["timeoutSessionMin", "num"],
    ["tryPassTimeoutMs", "num"],
  ] as const
).map(([k, kind]) => ({
  path: `safetyNet.${k}`,
  kind,
  get: (d: RoomDraft) => d.safetyNet?.[k],
}));

const DYNAMIC_LEAVES: Leaf[] = (
  [
    ["backend", "text"],
    ["minPerMin", "num"],
    ["maxPerMin", "num"],
    ["increasePct", "num"],
    ["decreaseFactor", "num"],
    ["stepSec", "num"],
    ["sloP95Ms", "num"],
    ["sloErrorRate", "percent"],
    ["staleAfterSec", "num"],
  ] as const
).map(([k, kind]) => ({
  path: `dynamicOutflow.${k}`,
  kind,
  get: (d: RoomDraft) => d.dynamicOutflow?.[k],
}));

const LEAVES: Leaf[] = [
  { path: "displayName.en", kind: "text", get: (d) => d.displayName.en },
  { path: "displayName.ar", kind: "text", get: (d) => d.displayName.ar },
  { path: "venue.en", kind: "text", get: (d) => d.venue?.en },
  { path: "venue.ar", kind: "text", get: (d) => d.venue?.ar },
  { path: "mode", kind: "mode", get: (d) => d.mode },
  { path: "enabled", kind: "bool", get: (d) => d.enabled },
  { path: "schedule.timezone", kind: "text", get: (d) => d.schedule.timezone },
  { path: "schedule.prequeueStartAt", kind: "time", get: (d) => d.schedule.prequeueStartAt },
  { path: "schedule.startAt", kind: "time", get: (d) => d.schedule.startAt },
  { path: "schedule.endAt", kind: "time", get: (d) => d.schedule.endAt },
  { path: "outflowPerMin", kind: "num", get: (d) => d.outflowPerMin },
  { path: "tickMs", kind: "num", get: (d) => d.tickMs },
  { path: "bucketBurstSec", kind: "num", get: (d) => d.bucketBurstSec },
  { path: "queueNumberValiditySec", kind: "num", get: (d) => d.queueNumberValiditySec },
  { path: "maxRedirects", kind: "num", get: (d) => d.maxRedirects },
  { path: "itemTtlSec", kind: "num", get: (d) => d.itemTtlSec },
  { path: "session.validityMin", kind: "num", get: (d) => d.session.validityMin },
  { path: "session.mode", kind: "sessionMode", get: (d) => d.session.mode },
  { path: "admissionTtlSec", kind: "num", get: (d) => d.admissionTtlSec },
  { path: "singleUseAdmission", kind: "bool", get: (d) => d.singleUseAdmission },
  { path: "identityPolicy", kind: "identity", get: (d) => d.identityPolicy },
  { path: "pow.enabled", kind: "bool", get: (d) => d.pow.enabled },
  { path: "pow.diff", kind: "num", get: (d) => d.pow.diff },
  { path: "captcha.mode", kind: "captcha", get: (d) => d.captcha.mode },
  { path: "captcha.siteKey", kind: "text", get: (d) => d.captcha.siteKey },
  { path: "failPolicy", kind: "failPolicy", get: (d) => d.failPolicy },
  { path: "targetAllowlist", kind: "list", get: (d) => d.targetAllowlist },
  { path: "afterRedirectUrl", kind: "text", get: (d) => d.afterRedirectUrl },
  { path: "layoutId", kind: "text", get: (d) => d.layoutId },
  { path: "allowedLayoutIds", kind: "list", get: (d) => d.allowedLayoutIds },
  { path: "defaultLocale", kind: "locale", get: (d) => d.defaultLocale },
  { path: "showUsersAhead", kind: "bool", get: (d) => d.showUsersAhead },
  { path: "usersAheadCap", kind: "num", get: (d) => d.usersAheadCap },
  { path: "pollAfterSec", kind: "num", get: (d) => d.pollAfterSec },
  { path: "noShow.enabled", kind: "bool", get: (d) => d.noShow.enabled },
  { path: "noShow.alpha", kind: "num", get: (d) => d.noShow.alpha },
  { path: "noShow.beta", kind: "num", get: (d) => d.noShow.beta },
  { path: "message.en", kind: "text", get: (d) => d.message?.en },
  { path: "message.ar", kind: "text", get: (d) => d.message?.ar },
  { path: "linkedRoomIds", kind: "list", get: (d) => d.linkedRoomIds },
  { path: "expectedPeak", kind: "num", get: (d) => d.expectedPeak },
  { path: "redisInstance", kind: "text", get: (d) => d.redisInstance },
  { path: "attestedPowDiff", kind: "num", get: (d) => d.attestedPowDiff },
  ...SAFETY_NET_LEAVES,
  { path: "access", kind: "access", get: (d) => d.access },
  { path: "dynamicOutflow.enabled", kind: "bool", get: (d) => d.dynamicOutflow !== null },
  ...DYNAMIC_LEAVES,
  { path: "concurrencyCap", kind: "num", get: (d) => d.concurrencyCap },
  { path: "notify.enabled", kind: "bool", get: (d) => d.notify.enabled },
  { path: "notify.leadSec", kind: "num", get: (d) => d.notify.leadSec },
  { path: "tazkartiEventId", kind: "text", get: (d) => d.tazkartiEventId },
];

function formatValue(kind: Kind, v: unknown, tz: string): string {
  const D = t.diff;
  if (v === null || v === undefined || v === "") return D.empty;
  switch (kind) {
    case "bool":
      return v ? D.yes : D.no;
    case "time":
      return formatDateTime(String(v), tz, intlLocale());
    case "list":
      return (v as string[]).length ? (v as string[]).join(", ") : D.empty;
    case "mode":
      return t.fields.modes[v as RoomDraft["mode"]] ?? String(v);
    case "sessionMode":
      return t.fields.sessionModes[v as "f" | "s"] ?? String(v);
    case "identity":
      return t.fields.identities[v as RoomDraft["identityPolicy"]] ?? String(v);
    case "captcha":
      return t.fields.captchaModes[v as RoomDraft["captcha"]["mode"]] ?? String(v);
    case "failPolicy":
      return t.fields.failPolicies[v as RoomDraft["failPolicy"]] ?? String(v);
    case "timeoutPolicy":
      return t.fields.timeoutPolicies[v as SafetyNetConfig["timeoutPolicy"]] ?? String(v);
    case "locale":
      return t.fields.locales[v as "ar" | "en"] ?? String(v);
    case "access":
      return t.fields.accessModes[v as RoomDraft["access"]] ?? String(v);
    case "percent":
      return `${Math.round(Number(v) * 10000) / 100}%`;
    default:
      return String(v);
  }
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Field-level, human-readable diff of two drafts (labels and values in the UI language), for the
 * publish dialog. `published` is `RoomDetail.publishedDraft` (null = never published → empty
 * list; the dialog shows "first publish" instead).
 */
export function diffRoom(published: RoomDraft | null, draft: RoomDraft): DiffLine[] {
  if (!published) return [];
  const out: DiffLine[] = [];
  for (const leaf of LEAVES) {
    const a = leaf.get(published);
    const b = leaf.get(draft);
    if (same(a ?? null, b ?? null)) continue;
    out.push({
      field: leaf.path,
      label: t.diff.labels[leaf.path] ?? leaf.path,
      from: formatValue(leaf.kind, a, published.schedule.timezone),
      to: formatValue(leaf.kind, b, draft.schedule.timezone),
    });
  }
  return out;
}
