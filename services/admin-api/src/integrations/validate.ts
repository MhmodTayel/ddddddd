import type { IntegrationRule, ValidationIssue } from "@flowgate/protocol";
import { issue } from "../errors.ts";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const oneOf = (v: unknown, set: readonly string[]): boolean => isStr(v) && set.includes(v);

export const INTEGRATION_ID_RE = /^[a-z0-9][a-z0-9-]{1,62}$/;
export const KID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const COOKIE_DOMAIN_RE = /^\.?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
const ROOM_ID_RE = /^[a-z0-9][a-z0-9-]{1,62}$/;

const VALIDATORS = ["url", "path", "host", "cookie", "header", "user-agent"] as const;
const OPERATORS = ["equals", "contains", "starts-with", "ends-with", "regex", "exists"] as const;
const ACTIONS = ["queue", "cancel", "ignore"] as const;
const MAX_RULES = 100;
const MAX_TRIGGERS = 20;
const MAX_PARTS = 20;
const MAX_VALUES = 50;
const MAX_VALUE_LEN = 500;

export const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** https always; http only for localhost, and only outside production. Null = valid. */
export function checkQueueBaseUrl(v: unknown, nodeEnv: string): string | null {
  if (!isStr(v)) return "must be a URL string";
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return "must be an absolute URL";
  }
  if (u.username || u.password) return "must not contain credentials";
  if (u.search || u.hash) return "must not contain a query or fragment";
  if (u.protocol === "https:") return null;
  if (u.protocol === "http:" && LOCAL_HOSTS.has(u.hostname) && nodeEnv !== "production")
    return null;
  return "must be https (http://localhost only outside production)";
}

export const checkCookieDomain = (v: unknown): string | null =>
  v === null || (isStr(v) && COOKIE_DOMAIN_RE.test(v))
    ? null
    : "must be a lowercase domain such as .tazkarti.com, or null";

function checkPart(p: unknown, at: string, out: ValidationIssue[]): void {
  if (!isObj(p)) return void out.push(issue(at, "type", "must be an object"));
  if (!oneOf(p.validator, VALIDATORS))
    out.push(issue(`${at}.validator`, "invalid", VALIDATORS.join(" | ")));
  if (!oneOf(p.operator, OPERATORS))
    out.push(issue(`${at}.operator`, "invalid", OPERATORS.join(" | ")));
  if (p.validator === "cookie" || p.validator === "header") {
    if (!isStr(p.name) || p.name === "" || p.name.length > 200)
      out.push(issue(`${at}.name`, "required", "cookie/header name is required"));
  } else if (p.name !== undefined && !isStr(p.name)) {
    out.push(issue(`${at}.name`, "invalid", "must be a string"));
  }
  const values = p.values;
  if (!Array.isArray(values) || values.length > MAX_VALUES || !values.every(isStr))
    return void out.push(issue(`${at}.values`, "invalid", `array of up to ${MAX_VALUES} strings`));
  if (p.operator !== "exists" && values.length === 0)
    out.push(issue(`${at}.values`, "required", "at least one value"));
  for (const [i, val] of values.entries()) {
    if (val.length > MAX_VALUE_LEN)
      out.push(issue(`${at}.values[${i}]`, "too_long", `up to ${MAX_VALUE_LEN} chars`));
    else if (p.operator === "regex") {
      try {
        new RegExp(val, p.ignoreCase === true ? "i" : "");
      } catch {
        out.push(issue(`${at}.values[${i}]`, "regex", "not a valid regular expression"));
      }
    }
  }
  if (typeof p.negate !== "boolean") out.push(issue(`${at}.negate`, "invalid", "boolean"));
  if (typeof p.ignoreCase !== "boolean") out.push(issue(`${at}.ignoreCase`, "invalid", "boolean"));
}

function checkRule(r: unknown, at: string, out: ValidationIssue[]): void {
  if (!isObj(r)) return void out.push(issue(at, "type", "must be an object"));
  if (!isStr(r.name) || r.name.trim() === "" || r.name.length > 120)
    out.push(issue(`${at}.name`, "invalid", "1..120 chars"));
  const triggers = r.triggers;
  if (!Array.isArray(triggers) || triggers.length === 0 || triggers.length > MAX_TRIGGERS) {
    out.push(issue(`${at}.triggers`, "invalid", `1..${MAX_TRIGGERS} triggers`));
  } else {
    for (const [i, t] of triggers.entries()) {
      const ta = `${at}.triggers[${i}]`;
      if (!isObj(t)) {
        out.push(issue(ta, "type", "must be an object"));
        continue;
      }
      if (!oneOf(t.logic, ["and", "or"])) out.push(issue(`${ta}.logic`, "invalid", "and | or"));
      if (!Array.isArray(t.parts) || t.parts.length === 0 || t.parts.length > MAX_PARTS)
        out.push(issue(`${ta}.parts`, "invalid", `1..${MAX_PARTS} parts`));
      else for (const [j, p] of t.parts.entries()) checkPart(p, `${ta}.parts[${j}]`, out);
    }
  }
  const a = r.action;
  if (!isObj(a)) return void out.push(issue(`${at}.action`, "type", "must be an object"));
  if (!oneOf(a.type, ACTIONS)) out.push(issue(`${at}.action.type`, "invalid", ACTIONS.join(" | ")));
  if (!isStr(a.rid) || !ROOM_ID_RE.test(a.rid))
    out.push(issue(`${at}.action.rid`, "invalid", "a room id"));
  if (a.layoutId !== undefined && (!isStr(a.layoutId) || a.layoutId === ""))
    out.push(issue(`${at}.action.layoutId`, "invalid", "a layout id"));
  if (a.locale !== undefined && !oneOf(a.locale, ["ar", "en"]))
    out.push(issue(`${at}.action.locale`, "invalid", "ar | en"));
}

/** Shape-checks `IntegrationRule[]` (room/layout existence is checked by the service). */
export function checkRules(v: unknown): ValidationIssue[] {
  const out: ValidationIssue[] = [];
  if (!Array.isArray(v) || v.length > MAX_RULES)
    return [issue("rules", "invalid", `array of up to ${MAX_RULES} rules`)];
  for (const [i, r] of v.entries()) checkRule(r, `rules[${i}]`, out);
  return out;
}

export const referencedRooms = (rules: IntegrationRule[]): string[] => [
  ...new Set(rules.map((r) => r.action.rid)),
];
export const referencedLayouts = (rules: IntegrationRule[]): string[] => [
  ...new Set(rules.flatMap((r) => (r.action.layoutId ? [r.action.layoutId] : []))),
];
