import { makePool, upsertAbuseMinutes, upsertRuleHits } from "@flowgate/db";
import type { AccessRuleInput, RoomConfigSnapshot } from "@flowgate/protocol";
import { roomKeys } from "@flowgate/redis-scripts";
import { Redis } from "ioredis";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { normalizeCidr, parseAccessRuleInput } from "../src/rules/validate.ts";
import { type Api, makeApi, roomBody, uid } from "./helpers.ts";

let api: Api;
let redis: Redis;
let pool: Pool;
beforeAll(async () => {
  api = await makeApi();
  redis = new Redis(api.cfg.redisUrl);
  pool = makePool(api.cfg.databaseUrl, 3);
});
afterAll(async () => {
  await api.app.close();
  redis.disconnect();
  await pool.end();
});

const rule = (over: Partial<AccessRuleInput> = {}): AccessRuleInput => ({
  roomId: null,
  priority: 10,
  action: "block",
  conditions: { cidrs: ["203.0.113.0/24"] },
  expiresAt: null,
  note: null,
  ...over,
});
const post = (b: unknown, who: "operator" | "admin" | "viewer" | "roomEditor" = "operator") =>
  api.call("POST", "/access-rules", who, b);

async function mkRoom(publish: boolean): Promise<string> {
  const id = uid("ar");
  expect((await api.call("POST", "/rooms", "roomEditor", roomBody(id))).status).toBe(201);
  if (publish)
    expect((await api.call("POST", `/rooms/${id}/publish`, "roomEditor")).status).toBe(200);
  return id;
}
const published = async (rid: string): Promise<RoomConfigSnapshot> =>
  JSON.parse((await redis.get(roomKeys(rid).config)) as string);

const IM = (n: number) => ({ "if-match": `"${n}"` });

describe("validation (pure)", () => {
  it("normalises and validates CIDRs for v4 and v6", () => {
    expect(normalizeCidr("10.0.0.0/8")).toBe("10.0.0.0/8");
    expect(normalizeCidr("1.2.3.4")).toBe("1.2.3.4/32");
    expect(normalizeCidr("2001:DB8::/32")).toBe("2001:db8::/32");
    expect(normalizeCidr("::1")).toBe("::1/128");
    expect(normalizeCidr("::ffff:1.2.3.0/120")).toBe("::ffff:1.2.3.0/120");
    for (const bad of [
      "10.0.0.0/33",
      "10.0.0/8",
      "nope",
      "2001:db8::/129",
      "1.2.3.4/",
      "1.2.3.4/-1",
      5,
      "1.2.3.4/8/8",
    ])
      expect(normalizeCidr(bad), String(bad)).toBeNull();
  });
  it("requires a condition, uppercases countries, dedupes, rejects unknown keys", () => {
    const empty = parseAccessRuleInput({ action: "block", conditions: {} });
    expect(empty.issues.map((i) => i.code)).toContain("required");
    const emptyLists = parseAccessRuleInput({ action: "block", conditions: { cidrs: [] } });
    expect(emptyLists.issues.map((i) => i.code)).toContain("required");
    const ok = parseAccessRuleInput({
      action: "challenge",
      conditions: { countries: ["ru", "RU", "cn"], uaContains: [" Bot "], asns: [64500] },
    });
    expect(ok.issues).toEqual([]);
    expect(ok.value.conditions).toEqual({
      countries: ["RU", "CN"],
      asns: [64500],
      uaContains: ["Bot"],
    });
    expect(ok.value.priority).toBe(100);
    const bad = parseAccessRuleInput({
      action: "ban",
      conditions: { countries: ["RUS"], iphs: ["short"], asns: [0], uaContains: [""], x: 1 },
      priority: -1,
      zzz: 1,
    });
    const paths = bad.issues.map((i) => i.path);
    for (const p of [
      "action",
      "conditions.countries[0]",
      "conditions.iphs[0]",
      "conditions.asns[0]",
      "conditions.uaContains[0]",
      "conditions.x",
      "priority",
      "zzz",
    ])
      expect(paths, p).toContain(p);
  });
  it("expiresAt must be in the future", () => {
    const now = Date.parse("2030-01-01T00:00:00Z");
    const mk = (e: string) =>
      parseAccessRuleInput(
        { action: "block", conditions: { countries: ["RU"] }, expiresAt: e },
        now,
      );
    expect(mk("2029-12-31T00:00:00Z").issues[0]?.code).toBe("past");
    expect(mk("garbage").issues[0]?.code).toBe("invalid");
    expect(mk("2030-01-02T00:00:00Z").issues).toEqual([]);
  });
});

describe("access-rule endpoints", () => {
  it("enforces permissions: viewer cannot read, operator can write, room_editor cannot write", async () => {
    expect((await api.call("GET", "/access-rules", "viewer")).status).toBe(403);
    expect((await api.call("GET", "/access-rules", "roomEditor")).status).toBe(200);
    expect((await post(rule(), "roomEditor")).status).toBe(403);
    expect((await api.call("GET", "/access-rules", null)).status).toBe(401);
  });

  it("CRUD with audit; 422 on bad input; 404 on unknown room / id", async () => {
    const rid = await mkRoom(false);
    const created = await post(rule({ roomId: rid, note: "ddos" }));
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      roomId: rid,
      priority: 10,
      action: "block",
      note: "ddos",
      createdBy: "omar",
      recentHits: 0,
    });
    const id = created.body.id as string;

    expect((await post({ ...rule(), conditions: {} })).status).toBe(422);
    expect((await post(rule({ roomId: "no-such-room" }))).status).toBe(422);
    expect((await post(rule({ expiresAt: "2001-01-01T00:00:00Z" }))).status).toBe(422);

    const upd = await api.call(
      "PUT",
      `/access-rules/${id}`,
      "operator",
      { ...rule({ roomId: rid }), action: "challenge", priority: 5 },
      IM(1),
    );
    expect(upd.status).toBe(200);
    expect(upd.body).toMatchObject({ id, action: "challenge", priority: 5, revision: 2 });
    expect(upd.headers.etag).toBe('"2"');
    expect(
      (await api.call("PUT", "/access-rules/99999999999", "operator", rule(), IM(1))).status,
    ).toBe(404);
    expect((await api.call("PUT", "/access-rules/abc", "operator", rule(), IM(1))).status).toBe(
      404,
    );

    const list = await api.call("GET", `/access-rules?roomId=${rid}`, "operator");
    expect(list.body.map((r: { id: string }) => r.id)).toContain(id);

    expect(
      (await api.call("DELETE", `/access-rules/${id}`, "operator", undefined, IM(2))).status,
    ).toBe(204);
    expect(
      (await api.call("DELETE", `/access-rules/${id}`, "operator", undefined, IM(2))).status,
    ).toBe(404);
    const audit = await pool.query(
      "SELECT action FROM audit_log WHERE entity = 'access_rule' AND entity_id = $1 ORDER BY id",
      [id],
    );
    expect(audit.rows.map((r) => r.action)).toEqual([
      "access_rule.create",
      "access_rule.update",
      "access_rule.delete",
    ]);
  });

  it("republishes the room with ordered rules; tenant-wide rules reach every published room", async () => {
    const a = await mkRoom(true);
    const b = await mkRoom(true);
    const draftOnly = await mkRoom(false);
    const v0 = (await published(a)).version;

    const r1 = await post(rule({ roomId: a, priority: 20, action: "challenge" }));
    const r2 = await post(rule({ roomId: a, priority: 10 }));
    const sa = await published(a);
    expect(sa.version).toBeGreaterThan(v0);
    expect(sa.accessRules.map((r) => r.id)).toEqual([r2.body.id, r1.body.id]);
    expect(sa.accessRules[0]).toEqual({
      id: r2.body.id,
      action: "block",
      conditions: { cidrs: ["203.0.113.0/24"] },
      expiresAt: null,
      note: null,
    });
    expect((await published(b)).accessRules).toEqual([]);

    const wide = await post(rule({ roomId: null, priority: 1, conditions: { countries: ["XX"] } }));
    for (const rid of [a, b]) {
      const s = await published(rid);
      expect(s.accessRules[0]?.id).toBe(wide.body.id);
    }
    expect(await redis.get(roomKeys(draftOnly).config)).toBeNull();

    // Deleting republishes again; a draft room publishing later sees the tenant-wide rule.
    expect(
      (await api.call("DELETE", `/access-rules/${wide.body.id}`, "operator", undefined, IM(1)))
        .status,
    ).toBe(204);
    expect((await published(b)).accessRules).toEqual([]);
    const wide2 = await post(rule({ conditions: { asns: [64512] }, priority: 3 }));
    expect((await api.call("POST", `/rooms/${draftOnly}/publish`, "roomEditor")).status).toBe(200);
    expect((await published(draftOnly)).accessRules.map((r) => r.id)).toEqual([wide2.body.id]);
    await api.call("DELETE", `/access-rules/${wide2.body.id}`, "operator", undefined, IM(1));
  });

  it("expired rules are dropped at publish and never appear in snapshots", async () => {
    const rid = await mkRoom(true);
    const r = await post(
      rule({ roomId: rid, expiresAt: new Date(Date.now() + 60_000).toISOString() }),
    );
    expect((await published(rid)).accessRules).toHaveLength(1);
    await pool.query(
      "UPDATE access_rule SET expires_at = now() - interval '1 minute' WHERE id = $1",
      [r.body.id],
    );
    expect((await api.call("POST", `/rooms/${rid}/publish`, "roomEditor")).status).toBe(200);
    expect((await published(rid)).accessRules).toEqual([]);
    // still listed for the console (with its expiry)
    const list = await api.call("GET", `/access-rules?roomId=${rid}`, "operator");
    expect(list.body.find((x: { id: string }) => x.id === r.body.id)).toBeTruthy();
  });

  it("If-Match: 428 when missing, 409 when stale, revision increments (review #107)", async () => {
    const rid = await mkRoom(true);
    const r = await post(rule({ roomId: rid }));
    const id = r.body.id as string;
    expect(r.body.revision).toBe(1);
    expect(r.headers.etag).toBe('"1"');
    expect(
      (await api.call("PUT", `/access-rules/${id}`, "operator", rule({ roomId: rid }))).status,
    ).toBe(428);
    expect((await api.call("DELETE", `/access-rules/${id}`, "operator")).body.code).toBe(
      "PRECONDITION_REQUIRED",
    );
    const stale = await api.call(
      "PUT",
      `/access-rules/${id}`,
      "operator",
      rule({ roomId: rid }),
      IM(7),
    );
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe("CONFLICT");
    expect(
      (await api.call("DELETE", `/access-rules/${id}`, "operator", undefined, IM(7))).status,
    ).toBe(409);
    const ok = await api.call(
      "PUT",
      `/access-rules/${id}`,
      "operator",
      rule({ roomId: rid }),
      IM(1),
    );
    expect(ok.body.revision).toBe(2);
    // the first writer's revision is now stale
    expect(
      (await api.call("PUT", `/access-rules/${id}`, "operator", rule({ roomId: rid }), IM(1)))
        .status,
    ).toBe(409);
    const list = await api.call("GET", `/access-rules?roomId=${rid}`, "operator");
    expect(list.body.find((x: { id: string }) => x.id === id).revision).toBe(2);
    expect(
      (await api.call("DELETE", `/access-rules/${id}`, "operator", undefined, IM(2))).status,
    ).toBe(204);
  });

  it("moving a rule to another room republishes both", async () => {
    const a = await mkRoom(true);
    const b = await mkRoom(true);
    const r = await post(rule({ roomId: a }));
    expect((await published(a)).accessRules).toHaveLength(1);
    await api.call("PUT", `/access-rules/${r.body.id}`, "operator", rule({ roomId: b }), IM(1));
    expect((await published(a)).accessRules).toHaveLength(0);
    expect((await published(b)).accessRules).toHaveLength(1);
  });
});

describe("abuse analytics", () => {
  it("GET /rooms/:id/abuse returns series and top prefixes; rule recentHits counts the last hour", async () => {
    const rid = await mkRoom(false);
    const r = await post(rule({ roomId: rid }));
    const m0 = new Date(Math.floor(Date.now() / 60_000) * 60_000);
    const m1 = new Date(m0.getTime() - 60_000);
    const iphA = "A".repeat(22);
    const iphB = "B".repeat(22);
    await upsertAbuseMinutes(pool, [
      { rid, minute: m0, iph: iphA, country: "RU", reason: "rule_blocked", count: 7 },
      { rid, minute: m0, iph: iphA, country: "RU", reason: "pow_failed", count: 2 },
      { rid, minute: m1, iph: iphB, country: null, reason: "rate_limited", count: 1 },
      { rid, minute: m1, iph: iphA, country: "RU", reason: "rule_blocked", count: 3 },
      // same key twice in one batch + a second flush: additive
      { rid, minute: m1, iph: iphA, country: "RU", reason: "rule_blocked", count: 1 },
    ]);
    await upsertAbuseMinutes(pool, [
      { rid, minute: m1, iph: iphA, country: "RU", reason: "rule_blocked", count: 1 },
    ]);
    await upsertRuleHits(pool, [
      { ruleId: r.body.id, rid, minute: m0, count: 7 },
      { ruleId: r.body.id, rid, minute: m1, count: 5 },
      { ruleId: r.body.id, rid, minute: new Date(m0.getTime() - 2 * 3600_000), count: 100 },
    ]);

    const rep = await api.call("GET", `/rooms/${rid}/abuse`, "operator");
    expect(rep.status).toBe(200);
    expect(rep.body.rid).toBe(rid);
    expect(rep.body.series).toEqual([
      { minute: m1.toISOString(), counts: { rate_limited: 1, rule_blocked: 5 } },
      { minute: m0.toISOString(), counts: { rule_blocked: 7, pow_failed: 2 } },
    ]);
    expect(rep.body.topPrefixes[0]).toEqual({
      iph: iphA,
      country: "RU",
      total: 14,
      byReason: { rule_blocked: 12, pow_failed: 2 },
    });
    expect(rep.body.topPrefixes[1]).toMatchObject({ iph: iphB, country: null, total: 1 });

    const list = await api.call("GET", `/access-rules?roomId=${rid}`, "operator");
    expect(list.body.find((x: { id: string }) => x.id === r.body.id).recentHits).toBe(12);
  });

  it("validates the range and the room", async () => {
    const rid = await mkRoom(false);
    expect((await api.call("GET", "/rooms/nope-room/abuse", "operator")).status).toBe(404);
    expect((await api.call("GET", `/rooms/${rid}/abuse?from=zzz`, "operator")).status).toBe(422);
    expect(
      (
        await api.call(
          "GET",
          `/rooms/${rid}/abuse?from=2030-01-02T00:00:00Z&to=2030-01-01T00:00:00Z`,
          "operator",
        )
      ).status,
    ).toBe(422);
    expect(
      (
        await api.call(
          "GET",
          `/rooms/${rid}/abuse?from=2030-01-01T00:00:00Z&to=2030-01-03T00:00:00Z`,
          "operator",
        )
      ).status,
    ).toBe(422);
    expect((await api.call("GET", `/rooms/${rid}/abuse`, "viewer")).status).toBe(403);
    const empty = await api.call("GET", `/rooms/${rid}/abuse`, "operator");
    expect(empty.body).toMatchObject({ series: [], topPrefixes: [] });
  });
});
