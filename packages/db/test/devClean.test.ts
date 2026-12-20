import { afterAll, describe, expect, it } from "vitest";
import { cleanDevRooms, isLocalUrl, isTestRoomId } from "../src/devClean.ts";
import { insertRoomIfAbsent, upsertTenant } from "../src/index.ts";
import { newPool, newRedis, newRoom, uid } from "./helpers.ts";

describe("dev clean helpers", () => {
  it("matches the test room id prefixes only", () => {
    for (const id of ["e2e-abc", "fc-1", "w7-x", "w10-y", "room-1", "sn-1", "drill-ctl-1"])
      expect(isTestRoomId(id)).toBe(true);
    for (const id of ["demo-final", "final-2026", "wx-1", "tazkarti-cup"])
      expect(isTestRoomId(id)).toBe(false);
  });
  it("accepts only local URLs", () => {
    expect(isLocalUrl("postgres://u:p@localhost:5432/db")).toBe(true);
    expect(isLocalUrl("redis://127.0.0.1:6379")).toBe(true);
    expect(isLocalUrl("postgres://u:p@db.prod.example:5432/db")).toBe(false);
    expect(isLocalUrl("not a url")).toBe(false);
  });
});

describe("cleanDevRooms", () => {
  const pool = newPool();
  const redis = newRedis();
  const tenant = uid("ten");
  const ids: string[] = [];
  afterAll(async () => {
    for (const id of ids) await pool.query("DELETE FROM room WHERE id = $1", [id]);
    await pool.end();
    redis.disconnect();
  });

  it("archives old published test rooms and their Redis keys, leaves others, honours dryRun", async () => {
    await upsertTenant(pool, tenant, "Test tenant");
    const mk = async (id: string, status: string) => {
      ids.push(id);
      await insertRoomIfAbsent(pool, newRoom({ id, tenantId: tenant }));
      await pool.query(
        "UPDATE room SET status = $2, updated_at = now() - interval '1 hour' WHERE id = $1",
        [id, status],
      );
    };
    const pub = uid("room");
    const draft = uid("room");
    const foreign = uid("tazkarti");
    await mk(pub, "published");
    await mk(draft, "draft");
    await mk(foreign, "published");
    await redis.set(`flowgate:{${pub}}:state`, "x");

    const dry = await cleanDevRooms(pool, redis, { dryRun: true });
    expect(dry.archived).toContain(pub);
    expect(await redis.exists(`flowgate:{${pub}}:state`)).toBe(1);

    const r = await cleanDevRooms(pool, redis);
    expect(r.archived).toContain(pub);
    expect(r.archived).not.toContain(foreign);
    expect(r.archived).not.toContain(draft);
    const status = async (id: string) =>
      (await pool.query("SELECT status FROM room WHERE id = $1", [id])).rows[0].status;
    expect(await status(pub)).toBe("archived");
    expect(await status(draft)).toBe("draft");
    expect(await status(foreign)).toBe("published");
    expect(await redis.exists(`flowgate:{${pub}}:state`)).toBe(0);
  });
});
