import type { RoomDraft, ValidationIssue } from "@flowgate/protocol";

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
    out.push(err(path, "range", `${label} must be a whole number between ${min} and ${max}.`));
  }
}

const isHttps = (s: string) => /^https:\/\/[^\s/]+\S*$/.test(s);

/** Mirrors the contract (`RoomDraft`, `RoomConfigSnapshot`): returns all issues, empty = valid. */
export function validateRoomDraft(d: RoomDraft, opts: { isNew?: boolean } = {}): ValidationIssue[] {
  const out: ValidationIssue[] = [];
  if (opts.isNew && !ROOM_ID_RE.test(d.id)) {
    out.push(
      err(
        "id",
        "pattern",
        "Use 2–63 lowercase letters, digits or dashes; start with a letter or digit.",
      ),
    );
  }
  if (!d.displayName.en.trim())
    out.push(err("displayName.en", "required", "English name is required."));
  if (!d.displayName.ar.trim())
    out.push(err("displayName.ar", "required", "Arabic name is required."));
  const v = d.venue;
  if (v && (!v.en.trim() || !v.ar.trim())) {
    out.push(err("venue", "required", "Venue needs both English and Arabic text (or clear both)."));
  }
  const s = d.schedule;
  if (d.mode === "scheduled" && !s.startAt) {
    out.push(err("schedule.startAt", "required", "Scheduled rooms need a start time."));
  }
  const t = (x: string | null) => (x ? Date.parse(x) : null);
  const pre = t(s.prequeueStartAt);
  const start = t(s.startAt);
  const end = t(s.endAt);
  if (pre !== null && start !== null && pre > start) {
    out.push(
      err("schedule.prequeueStartAt", "order", "Pre-queue must open before the start time."),
    );
  }
  if (start !== null && end !== null && end <= start) {
    out.push(err("schedule.endAt", "order", "End time must be after the start time."));
  }
  intRange(out, "outflowPerMin", d.outflowPerMin, 1, 1_000_000, "Outflow");
  intRange(out, "tickMs", d.tickMs, 250, 5000, "Tick");
  intRange(out, "bucketBurstSec", d.bucketBurstSec, 1, 120, "Bucket burst");
  intRange(
    out,
    "queueNumberValiditySec",
    d.queueNumberValiditySec,
    60,
    86_400,
    "Queue number validity",
  );
  intRange(out, "maxRedirects", d.maxRedirects, 1, 20, "Max redirects");
  intRange(out, "itemTtlSec", d.itemTtlSec, 30, 86_400, "Item TTL");
  intRange(out, "session.validityMin", d.session.validityMin, 1, 1440, "Session validity");
  intRange(out, "admissionTtlSec", d.admissionTtlSec, 5, 120, "Admission TTL");
  intRange(out, "pollAfterSec", d.pollAfterSec, 1, 60, "Poll interval");
  if (d.pow.enabled) intRange(out, "pow.diff", d.pow.diff, 1, 28, "Proof-of-work difficulty");
  if (d.captcha.mode !== "off" && !(d.captcha.siteKey ?? "").trim()) {
    out.push(
      err("captcha.siteKey", "required", "A CAPTCHA site key is required when CAPTCHA is on."),
    );
  }
  d.targetAllowlist.forEach((u, i) => {
    if (!isHttps(u))
      out.push(err(`targetAllowlist[${i}]`, "https", "Must be an https:// URL prefix."));
  });
  if (d.targetAllowlist.length === 0) {
    out.push(err("targetAllowlist", "required", "Add at least one allowed target URL prefix."));
  }
  if (d.afterRedirectUrl && !isHttps(d.afterRedirectUrl)) {
    out.push(err("afterRedirectUrl", "https", "Must be an https:// URL."));
  }
  if (d.usersAheadCap !== null && (!isInt(d.usersAheadCap) || d.usersAheadCap < 1)) {
    out.push(err("usersAheadCap", "range", "Cap must be a positive whole number (or empty)."));
  }
  if (d.noShow.enabled) {
    for (const k of ["alpha", "beta"] as const) {
      const x = d.noShow[k];
      if (typeof x !== "number" || x < 0 || x > 1) {
        out.push(err(`noShow.${k}`, "range", `${k} must be between 0 and 1.`));
      }
    }
  }
  if (d.message && !d.message.en.trim() && !d.message.ar.trim()) {
    out.push(err("message", "required", "Message is empty: clear it or write some text."));
  }
  if (d.expectedPeak !== null && (!isInt(d.expectedPeak) || d.expectedPeak < 1)) {
    out.push(
      err("expectedPeak", "range", "Expected peak must be a positive whole number (or empty)."),
    );
  }
  if (d.layoutId && d.allowedLayoutIds.length > 0 && !d.allowedLayoutIds.includes(d.layoutId)) {
    out.push(err("layoutId", "allowed", "The default layout must be one of the allowed layouts."));
  }
  return out;
}

/** Issues keyed by path (first message wins) for inline field errors. */
export function issuesByPath(issues: ValidationIssue[]): Record<string, string> {
  const m: Record<string, string> = {};
  for (const i of issues) if (!(i.path in m)) m[i.path] = i.message;
  return m;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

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
  field: string;
  from: string;
  to: string;
}

const show = (v: unknown): string => {
  if (v === null || v === undefined || v === "") return "—";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
};

/** Human-readable version diff for the publish dialog (flattened one level into nested objects). */
export function diffSummary(published: RoomDraft | null, draft: RoomDraft): DiffLine[] {
  if (!published) return [{ field: "(first publish)", from: "—", to: "all settings" }];
  const out: DiffLine[] = [];
  const flat = (d: RoomDraft): Record<string, unknown> => {
    const r: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(d)) {
      if (v && typeof v === "object" && !Array.isArray(v)) {
        for (const [k2, v2] of Object.entries(v)) r[`${k}.${k2}`] = v2;
      } else r[k] = v;
    }
    return r;
  };
  const a = flat(published);
  const b = flat(draft);
  for (const k of Object.keys(b)) {
    if (!same(a[k], b[k])) out.push({ field: k, from: show(a[k]), to: show(b[k]) });
  }
  return out;
}
