import { isIP } from "node:net";
import type { AccessRule } from "@flowgate/protocol";

/**
 * In-memory evaluation of a room's `accessRules` (ADR-0014 layer 2). No I/O: the rules ride in the
 * room config snapshot. Conditions are ANDed, each list matches if ANY entry matches, a rule with
 * no (valid) conditions never matches, the first matching non-expired rule wins (the snapshot is
 * already ordered by priority then id).
 */

export interface RequestFacts {
  /** Trusted client IP (as `clientIp()` returns it; IPv4-mapped IPv6 is normalised here). */
  ip: string;
  /** IP-prefix hash, as in tickets. */
  iph: string;
  /** ISO-3166 alpha-2 from `CF-IPCountry`, upper case; null when absent or untrusted. */
  country: string | null;
  asn: number | null;
  /** User-Agent (any case). */
  ua: string;
}

export interface Verdict {
  action: AccessRule["action"];
  ruleId: string;
}

// ---------- IP / CIDR ----------

interface Addr {
  v: 4 | 6;
  n: bigint;
}

const V4_BITS = 32;
const V6_BITS = 128;
const MAPPED_PREFIX = 0xffffn;

function parseV4(s: string): bigint | null {
  const p = s.split(".");
  if (p.length !== 4) return null;
  let n = 0n;
  for (const part of p) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const x = Number(part);
    if (x > 255) return null;
    n = (n << 8n) | BigInt(x);
  }
  return n;
}

function parseV6(raw: string): bigint | null {
  let s = raw;
  let tail4: bigint | null = null;
  const lastColon = s.lastIndexOf(":");
  if (s.includes(".")) {
    tail4 = parseV4(s.slice(lastColon + 1));
    if (tail4 === null) return null;
    s = `${s.slice(0, lastColon + 1)}0:0`; // two placeholder groups, replaced below
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const toGroups = (h: string) => (h === "" ? [] : h.split(":"));
  const head = toGroups(halves[0] as string);
  const tail = halves.length === 2 ? toGroups(halves[1] as string) : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [
    ...head,
    ...new Array<string>(halves.length === 2 ? missing : 0).fill("0"),
    ...tail,
  ];
  if (groups.length !== 8) return null;
  let n = 0n;
  for (const g of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
    n = (n << 16n) | BigInt(Number.parseInt(g, 16));
  }
  if (tail4 !== null) n = (n & ~0xffffffffn) | tail4;
  return n;
}

/** Parses an IPv4/IPv6 literal. IPv4-mapped IPv6 (`::ffff:a.b.c.d`) becomes the IPv4 address. */
export function parseIp(raw: string): Addr | null {
  const s = raw.split("%")[0] as string; // drop a zone id
  const fam = isIP(s);
  if (fam === 4) {
    const n = parseV4(s);
    return n === null ? null : { v: 4, n };
  }
  if (fam === 6) {
    const n = parseV6(s);
    if (n === null) return null;
    if (n >> 32n === MAPPED_PREFIX) return { v: 4, n: n & 0xffffffffn };
    return { v: 6, n };
  }
  return null;
}

export interface Cidr {
  v: 4 | 6;
  /** Network address already masked. */
  net: bigint;
  mask: bigint;
}

/** `addr/prefix` (or a bare address). Null for anything malformed. */
export function parseCidr(raw: string): Cidr | null {
  const slash = raw.indexOf("/");
  const addrPart = slash === -1 ? raw : raw.slice(0, slash);
  if (addrPart.includes("%")) return null;
  const a = parseIp(addrPart);
  if (!a) return null;
  const isMapped = isIP(addrPart) === 6 && a.v === 4;
  const total = isMapped ? V6_BITS : a.v === 4 ? V4_BITS : V6_BITS;
  let prefix = total;
  if (slash !== -1) {
    const p = raw.slice(slash + 1);
    if (!/^\d{1,3}$/.test(p)) return null;
    prefix = Number(p);
    if (prefix > total) return null;
  }
  // A mapped-IPv6 CIDR of length >= 96 is an IPv4 CIDR; shorter ones cannot be expressed on v4.
  if (isMapped && prefix < 96) return null;
  const bits = isMapped ? prefix - 96 : prefix;
  const width = a.v === 4 ? V4_BITS : V6_BITS;
  const mask = bits === 0 ? 0n : ((1n << BigInt(bits)) - 1n) << BigInt(width - bits);
  return { v: a.v, net: a.n & mask, mask };
}

export const cidrContains = (c: Cidr, a: Addr): boolean => c.v === a.v && (a.n & c.mask) === c.net;

// ---------- compiled rules ----------

interface Compiled {
  rule: AccessRule;
  expiresMs: number | null;
  cidrs: Cidr[] | null;
  iphs: Set<string> | null;
  countries: Set<string> | null;
  asns: Set<number> | null;
  ua: string[] | null;
  /** false → malformed/empty conditions: never matches. */
  usable: boolean;
}

function compileRule(rule: AccessRule): Compiled {
  const c = rule.conditions ?? {};
  const cidrs = c.cidrs?.length
    ? c.cidrs.map(parseCidr).filter((x): x is Cidr => x !== null)
    : null;
  const out: Compiled = {
    rule,
    expiresMs: rule.expiresAt ? Date.parse(rule.expiresAt) : null,
    cidrs,
    iphs: c.iphs?.length ? new Set(c.iphs) : null,
    countries: c.countries?.length ? new Set(c.countries.map((x) => x.toUpperCase())) : null,
    asns: c.asns?.length ? new Set(c.asns) : null,
    ua: c.uaContains?.filter((s) => s !== "").map((s) => s.toLowerCase()) ?? null,
    usable: true,
  };
  if (out.ua && out.ua.length === 0) out.ua = null;
  const specified = [c.cidrs, c.iphs, c.countries, c.asns, c.uaContains].filter(
    (l) => l !== undefined && l.length > 0,
  ).length;
  const compiled = [out.cidrs, out.iphs, out.countries, out.asns, out.ua].filter(
    (l) => l !== null && (!Array.isArray(l) || l.length > 0),
  ).length;
  // A condition whose entries are all unparseable must not degrade into "match everything".
  out.usable = specified > 0 && specified === compiled;
  if (out.expiresMs !== null && Number.isNaN(out.expiresMs)) out.usable = false;
  return out;
}

function matches(r: Compiled, f: RequestFacts, addr: Addr | null): boolean {
  if (r.cidrs && !(addr && r.cidrs.some((c) => cidrContains(c, addr)))) return false;
  if (r.iphs && !r.iphs.has(f.iph)) return false;
  if (r.countries && !(f.country && r.countries.has(f.country))) return false;
  if (r.asns && !(f.asn !== null && r.asns.has(f.asn))) return false;
  if (r.ua) {
    const ua = f.ua.toLowerCase();
    if (!r.ua.some((s) => ua.includes(s))) return false;
  }
  return true;
}

/** Compiled rule set for one snapshot. */
export class RuleSet {
  private readonly compiled: Compiled[];
  constructor(rules: readonly AccessRule[]) {
    this.compiled = rules.map(compileRule);
  }

  get size(): number {
    return this.compiled.length;
  }

  /** The first non-expired rule that matches, else null. `nowMs` is epoch ms. */
  evaluate(f: RequestFacts, nowMs: number): Verdict | null {
    if (this.compiled.length === 0) return null;
    const addr = parseIp(f.ip);
    for (const r of this.compiled) {
      if (!r.usable) continue;
      if (r.expiresMs !== null && r.expiresMs <= nowMs) continue;
      if (matches(r, f, addr)) return { action: r.rule.action, ruleId: r.rule.id };
    }
    return null;
  }
}

const EMPTY = new RuleSet([]);
const cache = new WeakMap<readonly AccessRule[], RuleSet>();

/** Compiles once per snapshot (the room config cache keeps the same array until a new version). */
export function ruleSetFor(rules: readonly AccessRule[] | undefined): RuleSet {
  if (!rules || rules.length === 0) return EMPTY;
  let rs = cache.get(rules);
  if (!rs) {
    rs = new RuleSet(rules);
    cache.set(rules, rs);
  }
  return rs;
}

// ---------- request facts ----------

const COUNTRY = /^[A-Za-z]{2}$/;

export interface FactsConfig {
  /** Edge headers are only believed behind a trusted proxy. */
  trustProxy: boolean;
  /** Lower-case header name carrying the ASN (`FRONT_ASN_HEADER`), or null. */
  asnHeader: string | null;
}

type Headers = Record<string, string | string[] | undefined>;
const one = (h: Headers, name: string): string | undefined => {
  const v = h[name];
  return typeof v === "string" ? v : undefined;
};

export function requestFacts(
  headers: Headers,
  ip: string,
  iph: string,
  cfg: FactsConfig,
): RequestFacts {
  let country: string | null = null;
  let asn: number | null = null;
  if (cfg.trustProxy) {
    const c = one(headers, "cf-ipcountry");
    if (c && COUNTRY.test(c)) country = c.toUpperCase();
    const a = cfg.asnHeader ? one(headers, cfg.asnHeader) : undefined;
    if (a && /^(?:AS)?\d{1,10}$/i.test(a.trim())) asn = Number(a.trim().replace(/^as/i, ""));
  }
  return { ip, iph, country, asn, ua: (one(headers, "user-agent") ?? "").slice(0, 256) };
}
