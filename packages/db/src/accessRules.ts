import type { AbuseReason, AbuseReport, AccessRule } from "@flowgate/protocol";
import type { Db } from "./repos.ts";

// biome-ignore lint/suspicious/noExplicitAny: raw pg row (snake_case, untyped) mapped once here
type Raw = Record<string, any>;

/** An `access_rule` row as stored: the contract rule plus scoping/editing metadata. */
export interface AccessRuleRow {
  rule: AccessRule;
  roomId: string | null;
  priority: number;
  createdAt: Date;
  createdBy: string | null;
  revision: number;
}

export const ACCESS_RULE_COLUMNS =
  "id, tenant_id, room_id, priority, action, conditions, expires_at, note, created_at, created_by, revision";

export function rowToAccessRule(x: Raw): AccessRuleRow {
  return {
    rule: {
      id: String(x.id),
      action: x.action,
      conditions: x.conditions ?? {},
      expiresAt: x.expires_at ? (x.expires_at as Date).toISOString() : null,
      note: x.note ?? null,
    },
    roomId: x.room_id ?? null,
    priority: x.priority,
    createdAt: x.created_at,
    createdBy: x.created_by ?? null,
    revision: x.revision ?? 1,
  };
}

/**
 * The rules a room's snapshot carries: non-expired, room-specific plus tenant-wide
 * (`room_id IS NULL`), ordered by priority then id (first match wins at runtime).
 */
export async function loadSnapshotAccessRules(
  db: Db,
  tenantId: string,
  rid: string,
): Promise<AccessRule[]> {
  const { rows } = await db.query(
    `SELECT ${ACCESS_RULE_COLUMNS} FROM access_rule
      WHERE (room_id = $1 OR (room_id IS NULL AND tenant_id = $2))
        AND (expires_at IS NULL OR expires_at > now())
      ORDER BY priority, id`,
    [rid, tenantId],
  );
  return rows.map((r) => rowToAccessRule(r).rule);
}

// ---------- abuse analytics (Front API → PostgreSQL, off the request path) ----------

export interface AbuseCountRow {
  rid: string;
  /** Start of the minute. */
  minute: Date;
  iph: string;
  country: string | null;
  reason: AbuseReason;
  count: number;
}
export interface RuleHitRow {
  ruleId: string;
  rid: string;
  minute: Date;
  count: number;
}

const CHUNK = 2000;

/** Collapses rows that share a primary key (country: first non-null wins). */
export function mergeAbuseRows(rows: AbuseCountRow[]): AbuseCountRow[] {
  const m = new Map<string, AbuseCountRow>();
  for (const r of rows) {
    const k = `${r.rid}\u0000${r.minute.getTime()}\u0000${r.iph}\u0000${r.reason}`;
    const cur = m.get(k);
    if (cur) {
      cur.count += r.count;
      cur.country ??= r.country;
    } else m.set(k, { ...r });
  }
  return [...m.values()];
}

/** One batched upsert per chunk; counts are additive so several pods can flush the same minute. */
export async function upsertAbuseMinutes(db: Db, rows: AbuseCountRow[]): Promise<void> {
  const merged = mergeAbuseRows(rows);
  for (let i = 0; i < merged.length; i += CHUNK) {
    const c = merged.slice(i, i + CHUNK);
    await db.query(
      `INSERT INTO abuse_minute (room_id, minute, iph, country, reason, count)
       SELECT * FROM unnest($1::text[], $2::timestamptz[], $3::text[], $4::text[], $5::text[], $6::int[])
       ON CONFLICT (room_id, minute, iph, reason) DO UPDATE
         SET count = abuse_minute.count + EXCLUDED.count,
             country = COALESCE(abuse_minute.country, EXCLUDED.country)`,
      [
        c.map((r) => r.rid),
        c.map((r) => r.minute),
        c.map((r) => r.iph),
        c.map((r) => r.country),
        c.map((r) => r.reason),
        c.map((r) => r.count),
      ],
    );
  }
}

export async function upsertRuleHits(db: Db, rows: RuleHitRow[]): Promise<void> {
  const m = new Map<string, RuleHitRow>();
  for (const r of rows) {
    const k = `${r.ruleId}\u0000${r.rid}\u0000${r.minute.getTime()}`;
    const cur = m.get(k);
    if (cur) cur.count += r.count;
    else m.set(k, { ...r });
  }
  const merged = [...m.values()].filter((r) => /^\d+$/.test(r.ruleId));
  for (let i = 0; i < merged.length; i += CHUNK) {
    const c = merged.slice(i, i + CHUNK);
    await db.query(
      `INSERT INTO access_rule_hit (rule_id, room_id, minute, count)
       SELECT * FROM unnest($1::bigint[], $2::text[], $3::timestamptz[], $4::int[])
       ON CONFLICT (rule_id, room_id, minute) DO UPDATE SET count = access_rule_hit.count + EXCLUDED.count`,
      [c.map((r) => r.ruleId), c.map((r) => r.rid), c.map((r) => r.minute), c.map((r) => r.count)],
    );
  }
}

/** rule id → blocked requests in the last hour. */
export async function ruleHitsLastHour(db: Db, ruleIds: string[]): Promise<Map<string, number>> {
  const ids = ruleIds.filter((i) => /^\d+$/.test(i));
  const out = new Map<string, number>();
  if (ids.length === 0) return out;
  const { rows } = await db.query(
    `SELECT rule_id::text AS id, sum(count)::int AS n FROM access_rule_hit
      WHERE rule_id = ANY($1::bigint[]) AND minute >= now() - interval '1 hour'
      GROUP BY rule_id`,
    [ids],
  );
  for (const r of rows) out.set(r.id as string, r.n as number);
  return out;
}

export const ABUSE_TOP_PREFIXES = 20;

export async function queryAbuseReport(
  db: Db,
  rid: string,
  from: Date,
  to: Date,
): Promise<AbuseReport> {
  const { rows } = await db.query(
    `SELECT minute, iph, max(country) AS country, reason, sum(count)::int AS n
       FROM abuse_minute WHERE room_id = $1 AND minute >= $2 AND minute <= $3
      GROUP BY minute, iph, reason ORDER BY minute`,
    [rid, from, to],
  );
  const series = new Map<string, Partial<Record<AbuseReason, number>>>();
  const prefixes = new Map<string, AbuseReport["topPrefixes"][number]>();
  for (const r of rows) {
    const reason = r.reason as AbuseReason;
    const key = (r.minute as Date).toISOString();
    const counts = series.get(key) ?? {};
    counts[reason] = (counts[reason] ?? 0) + (r.n as number);
    series.set(key, counts);
    const p = prefixes.get(r.iph) ?? {
      iph: r.iph as string,
      country: null,
      total: 0,
      byReason: {},
    };
    p.country ??= (r.country as string | null) ?? null;
    p.total += r.n as number;
    p.byReason[reason] = (p.byReason[reason] ?? 0) + (r.n as number);
    prefixes.set(r.iph, p);
  }
  return {
    rid,
    from: from.toISOString(),
    to: to.toISOString(),
    series: [...series].map(([minute, counts]) => ({ minute, counts })),
    topPrefixes: [...prefixes.values()]
      .sort((a, b) => b.total - a.total || (a.iph < b.iph ? -1 : 1))
      .slice(0, ABUSE_TOP_PREFIXES),
  };
}
