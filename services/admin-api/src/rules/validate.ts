import { isIP } from "node:net";
import type { AccessRule, AccessRuleInput, ValidationIssue } from "@flowgate/protocol";
import { issue } from "../errors.ts";
import { ROOM_ID_RE } from "../rooms/draft.ts";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

export const MAX_LIST = 100;
export const MAX_UA_LEN = 64;
export const IPH_RE = /^[A-Za-z0-9_-]{22}$/;
const COUNTRY_RE = /^[A-Za-z]{2}$/;
const ACTIONS: readonly AccessRule["action"][] = ["block", "challenge", "allow"];
const COND_KEYS = ["cidrs", "iphs", "countries", "asns", "uaContains"] as const;

/** Normalises `1.2.3.4`, `1.2.3.0/24`, `2001:DB8::/32` → lowercase `addr/prefix`; null if invalid. */
export function normalizeCidr(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  const slash = s.indexOf("/");
  const addr = slash === -1 ? s : s.slice(0, slash);
  const fam = isIP(addr);
  if (fam === 0) return null;
  const max = fam === 4 ? 32 : 128;
  let prefix = max;
  if (slash !== -1) {
    const p = s.slice(slash + 1);
    if (!/^\d{1,3}$/.test(p)) return null;
    prefix = Number(p);
    if (prefix > max) return null;
  }
  return `${addr.toLowerCase()}/${prefix}`;
}

function list<T>(
  path: string,
  v: unknown,
  each: (x: unknown) => T | null,
  what: string,
  out: ValidationIssue[],
): T[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length > MAX_LIST) {
    out.push(issue(path, "invalid", `must be an array of up to ${MAX_LIST} ${what}`));
    return undefined;
  }
  const items: T[] = [];
  for (const [i, x] of v.entries()) {
    const n = each(x);
    if (n === null)
      out.push(issue(`${path}[${i}]`, "invalid", `not a valid ${what.replace(/s$/, "")}`));
    else if (!items.includes(n)) items.push(n);
  }
  return items;
}

/** Validates and normalises the conditions object; at least one non-empty condition is required. */
export function parseConditions(v: unknown, out: ValidationIssue[]): AccessRule["conditions"] {
  const c: AccessRule["conditions"] = {};
  if (!isObj(v)) {
    out.push(issue("conditions", "invalid", "must be an object"));
    return c;
  }
  for (const k of Object.keys(v))
    if (!(COND_KEYS as readonly string[]).includes(k))
      out.push(issue(`conditions.${k}`, "unknown_field", "unknown condition"));
  const base = "conditions";
  const cidrs = list(`${base}.cidrs`, v.cidrs, normalizeCidr, "CIDRs", out);
  const iphs = list(
    `${base}.iphs`,
    v.iphs,
    (x) => (typeof x === "string" && IPH_RE.test(x) ? x : null),
    "IP-prefix hashes (22 base64url chars)",
    out,
  );
  const countries = list(
    `${base}.countries`,
    v.countries,
    (x) => (typeof x === "string" && COUNTRY_RE.test(x) ? x.toUpperCase() : null),
    "ISO-3166 alpha-2 country codes",
    out,
  );
  const asns = list(
    `${base}.asns`,
    v.asns,
    (x) =>
      typeof x === "number" && Number.isInteger(x) && x >= 1 && x <= 4_294_967_295 ? x : null,
    "ASNs (1..4294967295)",
    out,
  );
  const uas = list(
    `${base}.uaContains`,
    v.uaContains,
    (x) => {
      if (typeof x !== "string") return null;
      const t = x.trim();
      return t.length >= 1 && t.length <= MAX_UA_LEN ? t : null;
    },
    `user-agent substrings (1..${MAX_UA_LEN} chars)`,
    out,
  );
  if (cidrs?.length) c.cidrs = cidrs;
  if (iphs?.length) c.iphs = iphs;
  if (countries?.length) c.countries = countries;
  if (asns?.length) c.asns = asns;
  if (uas?.length) c.uaContains = uas;
  if (Object.keys(c).length === 0 && !out.some((i) => i.path.startsWith("conditions")))
    out.push(issue("conditions", "required", "at least one condition is required"));
  return c;
}

const KEYS = ["roomId", "priority", "action", "conditions", "expiresAt", "note"];

/** Shape + semantic checks for `AccessRuleInput`. `nowMs` makes `expiresAt` testable. */
export function parseAccessRuleInput(
  body: unknown,
  nowMs: number = Date.now(),
): { value: AccessRuleInput; issues: ValidationIssue[] } {
  const issues: ValidationIssue[] = [];
  const empty = {} as AccessRuleInput;
  if (!isObj(body))
    return { value: empty, issues: [issue("", "type", "body must be a JSON object")] };
  for (const k of Object.keys(body))
    if (!KEYS.includes(k)) issues.push(issue(k, "unknown_field", "unknown field"));
  const roomId = body.roomId ?? null;
  if (roomId !== null && !(typeof roomId === "string" && ROOM_ID_RE.test(roomId)))
    issues.push(issue("roomId", "invalid", "must be a room id or null"));
  const priority = body.priority ?? 100;
  if (
    !(
      typeof priority === "number" &&
      Number.isInteger(priority) &&
      priority >= 0 &&
      priority <= 1_000_000
    )
  )
    issues.push(issue("priority", "invalid", "must be an integer in 0..1000000"));
  const action = body.action;
  if (!ACTIONS.includes(action as AccessRule["action"]))
    issues.push(issue("action", "invalid", ACTIONS.join(" | ")));
  const conditions = parseConditions(body.conditions, issues);
  let expiresAt: string | null = null;
  if (body.expiresAt !== undefined && body.expiresAt !== null) {
    const t = typeof body.expiresAt === "string" ? Date.parse(body.expiresAt) : Number.NaN;
    if (Number.isNaN(t)) issues.push(issue("expiresAt", "invalid", "must be ISO-8601 or null"));
    else if (t <= nowMs) issues.push(issue("expiresAt", "past", "must be in the future"));
    else expiresAt = new Date(t).toISOString();
  }
  const note = body.note ?? null;
  if (note !== null && !(typeof note === "string" && note.length <= 500))
    issues.push(issue("note", "invalid", "must be a string up to 500 chars or null"));
  return {
    value: {
      roomId: roomId as string | null,
      priority: priority as number,
      action: action as AccessRule["action"],
      conditions,
      expiresAt,
      note: (note as string | null) || null,
    },
    issues,
  };
}
