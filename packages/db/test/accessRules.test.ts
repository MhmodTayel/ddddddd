import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildRoomSnapshot,
  getRoom,
  insertRoomIfAbsent,
  mergeAbuseRows,
  queryAbuseReport,
  ruleHitsLastHour,
  upsertAbuseMinutes,
  upsertRuleHits,
  upsertTenant,
} from "../src/index.ts";
import { migrate } from "../src/migrate.ts";
import { newPool, newRoom, uid } from "./helpers.ts";

let pool: Pool;
const tenant = uid("ten");
const otherTenant = uid("ten");
beforeAll(async () => {
  pool = newPool();
  await migrate(pool);
  await upsertTenant(pool, tenant, "t");
  await upsertTenant(pool, otherTenant, "o");
});
afterAll(async () => {
  await pool.end();
});

async function addRule(
  t: string,
  roomId: string | null,
  priority: number,
  action: string,
  conditions: object,
  expires: string | null = null,
): Promise<string> {
  const { rows } = await pool.query(
    `INSERT INTO access_rule (tenant_id, room_id, priority, action, conditions, expires_at, note)
     VALUES ($1,$2,$3,$4,$5::jsonb,$6,'n') RETURNING id::text`,
    [t, roomId, priority, action, JSON.stringify(conditions), expires],
  );
  return rows[0].id as string;
}

describe("snapshot access rules", () => {
  it("includes non-expired room + tenant-wide rules ordered by priority then id; not other rooms/tenants", async () => {
    const a = uid("ar");
    const b = uid("ar");
    await insertRoomIfAbsent(pool, newRoom({ id: a, tenantId: tenant }));
    await insertRoomIfAbsent(pool, newRoom({ id: b, tenantId: tenant }));
    const wide = await addRule(tenant, null, 5, "challenge", { countries: ["RU"] });
    const late = await addRule(tenant, a, 50, "block", { cidrs: ["10.0.0.0/8"] });
    const tieA = await addRule(tenant, a, 10, "allow", { asns: [64500] });
    const tieB = await addRule(tenant, a, 10, "block", { iphs: ["x".repeat(22)] });
    await addRule(tenant, a, 1, "block", { countries: ["CN"] }, "2000-01-01T00:00:00Z"); // expired
    await addRule(tenant, b, 1, "block", { countries: ["EG"] }); // other room
    await addRule(otherTenant, null, 1, "block", { countries: ["EG"] }); // other tenant

    const room = await getRoom(pool, a);
    expect(room?.accessRules?.map((r) => r.id)).toEqual([wide, tieA, tieB, late]);
    expect(room?.accessRules?.[0]).toEqual({
      id: wide,
      action: "challenge",
      conditions: { countries: ["RU"] },
      expiresAt: null,
      note: "n",
    });
    const snap = buildRoomSnapshot(room as NonNullable<typeof room>, 1);
    expect(snap.accessRules.map((r) => r.id)).toEqual([wide, tieA, tieB, late]);
    const roomB = await getRoom(pool, b);
    expect(roomB?.accessRules).toHaveLength(2);
  });

  it("legacy 'bypass' rows were migrated to 'allow'", async () => {
    const { rows } = await pool.query("SELECT 1 FROM access_rule WHERE action = 'bypass'");
    expect(rows).toHaveLength(0);
    await expect(addRule(tenant, null, 1, "bypass", { countries: ["EG"] })).rejects.toThrow();
  });
});

describe("abuse analytics repo", () => {
  const minute = new Date(Math.floor(Date.now() / 60_000) * 60_000);

  it("mergeAbuseRows sums rows with the same key", () => {
    const m = mergeAbuseRows([
      { rid: "r", minute, iph: "a", country: null, reason: "pow_failed", count: 1 },
      { rid: "r", minute, iph: "a", country: "EG", reason: "pow_failed", count: 2 },
      { rid: "r", minute, iph: "a", country: null, reason: "rate_limited", count: 5 },
    ]);
    expect(m).toHaveLength(2);
    expect(m.find((x) => x.reason === "pow_failed")).toMatchObject({ count: 3, country: "EG" });
  });

  it("upserts additively and reports series + top prefixes (batched, many rows)", async () => {
    const rid = uid("ab");
    const rows = Array.from({ length: 2500 }, (_, i) => ({
      rid,
      minute,
      iph: `ip${i}`.padEnd(22, "-"),
      country: i % 2 ? "EG" : null,
      reason: "pow_failed" as const,
      count: 1,
    }));
    await upsertAbuseMinutes(pool, rows);
    await upsertAbuseMinutes(pool, [
      { rid, minute, iph: rows[0]?.iph as string, country: null, reason: "pow_failed", count: 9 },
    ]);
    const rep = await queryAbuseReport(pool, rid, new Date(minute.getTime() - 1000), new Date());
    expect(rep.series).toEqual([{ minute: minute.toISOString(), counts: { pow_failed: 2509 } }]);
    expect(rep.topPrefixes).toHaveLength(20);
    expect(rep.topPrefixes[0]).toMatchObject({ iph: rows[0]?.iph, total: 10 });
    // empty window
    const none = await queryAbuseReport(pool, rid, new Date("2001-01-01"), new Date("2001-01-02"));
    expect(none.series).toEqual([]);
  });

  it("rule hits: last hour only, ignores non-numeric ids", async () => {
    const rid = uid("ab");
    const id = await addRule(tenant, null, 1, "block", { countries: ["RU"] });
    await upsertRuleHits(pool, [
      { ruleId: id, rid, minute, count: 2 },
      { ruleId: id, rid, minute, count: 3 },
      { ruleId: id, rid, minute: new Date(minute.getTime() - 2 * 3600_000), count: 50 },
      { ruleId: "not-a-number", rid, minute, count: 1 },
    ]);
    const hits = await ruleHitsLastHour(pool, [id, "zzz"]);
    expect(hits.get(id)).toBe(5);
    expect((await ruleHitsLastHour(pool, [])).size).toBe(0);
  });
});
