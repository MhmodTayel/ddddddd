import type {
  AccessRule,
  AccessRuleInput,
  AccessRuleRecord,
  ValidationIssue,
} from "@flowgate/protocol";
import { t } from "../i18n/index.ts";

/** Mirrors the API (`services/admin-api/src/rules/validate.ts`); keep the limits in step. */
export const MAX_LIST = 100;
export const MAX_UA_LEN = 64;
export const MAX_NOTE = 500;
export const IPH_RE = /^[A-Za-z0-9_-]{22}$/;
const COUNTRY_RE = /^[A-Za-z]{2}$/;
const IPV4_RE = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const HEX_GROUP_RE = /^[0-9a-f]{1,4}$/i;

export const isIPv4 = (s: string): boolean => IPV4_RE.test(s);

export function isIPv6(s: string): boolean {
  if (!s.includes(":") || s.includes("%")) return false;
  const halves = s.split("::");
  if (halves.length > 2) return false;
  const groups = (x: string | undefined) => (x ? x.split(":") : []);
  const head = groups(halves[0]);
  const tail = groups(halves[1]);
  const all = [...head, ...tail];
  const compressed = halves.length === 2;
  let count = 0;
  for (const [i, g] of all.entries()) {
    const last = i === all.length - 1 && (!compressed || tail.length > 0);
    if (last && g.includes(".")) {
      if (!isIPv4(g)) return false;
      count += 2;
    } else if (HEX_GROUP_RE.test(g)) count += 1;
    else return false;
  }
  return compressed ? count <= 7 : count === 8;
}

/** `1.2.3.4`, `1.2.3.0/24`, `2001:DB8::/32` → lowercase `addr/prefix`; null when invalid. */
export function normalizeCidr(raw: string): string | null {
  const s = raw.trim();
  const slash = s.indexOf("/");
  const addr = slash === -1 ? s : s.slice(0, slash);
  const v4 = isIPv4(addr);
  if (!v4 && !isIPv6(addr)) return null;
  const max = v4 ? 32 : 128;
  let prefix = max;
  if (slash !== -1) {
    const p = s.slice(slash + 1);
    if (!/^\d{1,3}$/.test(p)) return null;
    prefix = Number(p);
    if (prefix > max) return null;
  }
  return `${addr.toLowerCase()}/${prefix}`;
}

export const isValidCidr = (s: string): boolean => normalizeCidr(s) !== null;

export type CondKey = keyof AccessRule["conditions"];
export const COND_KEYS: CondKey[] = ["cidrs", "iphs", "countries", "asns", "uaContains"];

/** The editable form: list conditions are text (one entry per line). */
export interface RuleForm {
  roomId: string | null;
  priority: number | null;
  action: AccessRule["action"];
  cidrs: string;
  iphs: string;
  countries: string;
  asns: string;
  uaContains: string;
  expiresAt: string | null;
  note: string;
}

export const blankRuleForm = (roomId: string | null = null): RuleForm => ({
  roomId,
  priority: 100,
  action: "block",
  cidrs: "",
  iphs: "",
  countries: "",
  asns: "",
  uaContains: "",
  expiresAt: null,
  note: "",
});

export function ruleToForm(r: AccessRuleInput): RuleForm {
  const c = r.conditions;
  return {
    roomId: r.roomId,
    priority: r.priority,
    action: r.action,
    cidrs: (c.cidrs ?? []).join("\n"),
    iphs: (c.iphs ?? []).join("\n"),
    countries: (c.countries ?? []).join("\n"),
    asns: (c.asns ?? []).join("\n"),
    uaContains: (c.uaContains ?? []).join("\n"),
    expiresAt: r.expiresAt,
    note: r.note ?? "",
  };
}

/** Entries of a text list: lines (and, unless `linesOnly`, commas / spaces), trimmed, non-empty. */
export function splitList(text: string, linesOnly = false): string[] {
  return text
    .split(linesOnly ? /\r?\n/ : /[\s,]+/)
    .map((x) => x.trim())
    .filter(Boolean);
}

const err = (path: string, code: string, message: string): ValidationIssue => ({
  path,
  code,
  message,
  severity: "error",
});

function listIssues<T>(
  out: ValidationIssue[],
  key: CondKey,
  raw: string[],
  each: (x: string) => T | null,
  what: string,
): T[] {
  const items: T[] = [];
  if (raw.length > MAX_LIST) {
    out.push(err(`conditions.${key}`, "invalid", t.rules.validation.tooMany(MAX_LIST)));
    return items;
  }
  for (const [i, x] of raw.entries()) {
    const n = each(x);
    if (n === null) out.push(err(`conditions.${key}[${i}]`, "invalid", what.replace("{}", x)));
    else if (!items.includes(n)) items.push(n);
  }
  return items;
}

/** Validates the form like the API does and returns the normalised input (valid only if no issues). */
export function parseRuleForm(
  f: RuleForm,
  nowMs: number = Date.now(),
): { input: AccessRuleInput; issues: ValidationIssue[] } {
  const V = t.rules.validation;
  const issues: ValidationIssue[] = [];
  const conditions: AccessRule["conditions"] = {};
  const cidrs = listIssues(issues, "cidrs", splitList(f.cidrs), normalizeCidr, V.cidr("{}"));
  const iphs = listIssues(
    issues,
    "iphs",
    splitList(f.iphs),
    (x) => (IPH_RE.test(x) ? x : null),
    V.iph("{}"),
  );
  const countries = listIssues(
    issues,
    "countries",
    splitList(f.countries),
    (x) => (COUNTRY_RE.test(x) ? x.toUpperCase() : null),
    V.country("{}"),
  );
  const asns = listIssues(
    issues,
    "asns",
    splitList(f.asns),
    (x) => {
      const n = /^\d{1,10}$/.test(x) ? Number(x) : Number.NaN;
      return Number.isInteger(n) && n >= 1 && n <= 4_294_967_295 ? n : null;
    },
    V.asn("{}"),
  );
  const uas = listIssues(
    issues,
    "uaContains",
    splitList(f.uaContains, true),
    (x) => (x.length >= 1 && x.length <= MAX_UA_LEN ? x : null),
    V.ua(MAX_UA_LEN),
  );
  if (cidrs.length) conditions.cidrs = cidrs;
  if (iphs.length) conditions.iphs = iphs;
  if (countries.length) conditions.countries = countries;
  if (asns.length) conditions.asns = asns;
  if (uas.length) conditions.uaContains = uas;
  if (Object.keys(conditions).length === 0 && !issues.some((i) => i.path.startsWith("conditions")))
    issues.push(err("conditions", "required", V.conditionsRequired));

  const p = f.priority;
  if (p === null || !Number.isInteger(p) || p < 0 || p > 1_000_000)
    issues.push(err("priority", "invalid", V.priority));

  let expiresAt: string | null = null;
  if (f.expiresAt) {
    const ms = Date.parse(f.expiresAt);
    if (Number.isNaN(ms)) issues.push(err("expiresAt", "invalid", V.expiresInvalid));
    else if (ms <= nowMs) issues.push(err("expiresAt", "past", V.expiresPast));
    else expiresAt = new Date(ms).toISOString();
  }
  if (f.note.length > MAX_NOTE) issues.push(err("note", "invalid", V.note(MAX_NOTE)));

  return {
    input: {
      roomId: f.roomId,
      priority: p ?? 100,
      action: f.action,
      conditions,
      expiresAt,
      note: f.note.trim() || null,
    },
    issues,
  };
}

/** Issues keyed by path; list entries (`conditions.cidrs[2]`) roll up under their list. */
export function ruleErrors(issues: ValidationIssue[]): Record<string, string> {
  const m: Record<string, string> = {};
  for (const i of issues) {
    const key = i.path.replace(/\[\d+\]$/, "");
    if (!(key in m)) m[key] = i.message;
  }
  return m;
}

/** Condition entries for display: only the non-empty lists, in a fixed order. */
export function conditionEntries(
  c: AccessRule["conditions"],
): { key: CondKey; values: string[] }[] {
  const out: { key: CondKey; values: string[] }[] = [];
  for (const key of COND_KEYS) {
    const v = c[key];
    if (v && v.length > 0) out.push({ key, values: v.map(String) });
  }
  return out;
}

/** The part of a record that is editable (drops id, audit fields and the hit counter). */
export const recordInput = (r: AccessRuleRecord): AccessRuleInput => ({
  roomId: r.roomId,
  priority: r.priority,
  action: r.action,
  conditions: r.conditions,
  expiresAt: r.expiresAt,
  note: r.note,
});

/** True when two records have the same editable content (used to detect a concurrent edit). */
export const sameRuleContent = (a: AccessRuleRecord, b: AccessRuleRecord): boolean =>
  JSON.stringify(recordInput(a)) === JSON.stringify(recordInput(b));

/** Editable fields whose value differs between two records (the "compare" list on a 409). */
export function changedRuleFields(
  a: AccessRuleRecord,
  b: AccessRuleRecord,
): (keyof AccessRuleInput)[] {
  const x = recordInput(a);
  const y = recordInput(b);
  return (Object.keys(x) as (keyof AccessRuleInput)[]).filter(
    (k) => JSON.stringify(x[k]) !== JSON.stringify(y[k]),
  );
}

export const isExpired = (r: Pick<AccessRuleInput, "expiresAt">, nowMs = Date.now()): boolean =>
  r.expiresAt !== null && Date.parse(r.expiresAt) <= nowMs;

/** Does `rule` apply to room `rid`? (`roomId` null = every room of the tenant.) */
export const ruleAppliesTo = (rule: Pick<AccessRuleInput, "roomId">, rid: string): boolean =>
  rule.roomId === null || rule.roomId === rid;

/** An active (not expired) `challenge` rule applies to `rid`. */
export function hasChallengeRule(
  rules: readonly Pick<AccessRuleInput, "roomId" | "action" | "expiresAt">[],
  rid: string,
  nowMs = Date.now(),
): boolean {
  return rules.some(
    (r) => r.action === "challenge" && ruleAppliesTo(r, rid) && !isExpired(r, nowMs),
  );
}

/**
 * Review #85: a `challenge` rule demands a CAPTCHA even when the room's mode is off/risk, but
 * without a site key the widget cannot render. True when the room needs attention.
 */
export const needsCaptchaKey = (
  rules: readonly Pick<AccessRuleInput, "roomId" | "action" | "expiresAt">[],
  rid: string,
  siteKey: string | null,
  nowMs = Date.now(),
): boolean => !(siteKey ?? "").trim() && hasChallengeRule(rules, rid, nowMs);
