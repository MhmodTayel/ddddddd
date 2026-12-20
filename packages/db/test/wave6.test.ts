import type { DynamicOutflowConfig } from "@flowgate/protocol";
import { roomKeys } from "@flowgate/redis-scripts";
import type { Redis } from "ioredis";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  backfillInviteUsed,
  buildRoomSnapshot,
  ConfigValidationError,
  getRoom,
  INVITES_LOADED,
  insertRoomIfAbsent,
  publishRoom,
  rebuildInvitesSet,
  republishRoom,
  saddBatched,
  sremBatched,
  upsertTenant,
} from "../src/index.ts";
import { migrate } from "../src/migrate.ts";
import { newPool, newRedis, newRoom, retireTenantRooms, roomRow, uid } from "./helpers.ts";

const dyn: DynamicOutflowConfig = {
  backend: "co",
  minPerMin: 120,
  maxPerMin: 1200,
  increasePct: 10,
  decreaseFactor: 0.7,
  stepSec: 30,
  sloP95Ms: 800,
  sloErrorRate: 0.02,
  staleAfterSec: 60,
};
const build = (over: Parameters<typeof roomRow>[0]) => () => buildRoomSnapshot(roomRow(over), 1);

describe("wave 6 snapshot mapping and validation", () => {
  it("carries access, dynamicOutflow, concurrencyCap and notify", () => {
    const s = buildRoomSnapshot(
      roomRow({
        access: "invite",
        dynamicOutflow: dyn,
        concurrencyCap: 300,
        identityPolicy: "required",
        notify: { enabled: true, leadSec: 60 },
        tazkartiEventId: "e1",
      }),
      1,
    );
    expect(s).toMatchObject({
      access: "invite",
      dynamicOutflow: dyn,
      concurrencyCap: 300,
      notify: { enabled: true, leadSec: 60 },
    });
  });

  it("rejects bad dynamicOutflow (ranges, order, bucket rule at the minimum)", () => {
    for (const over of [
      { increasePct: 0 },
      { increasePct: 51 },
      { decreaseFactor: 0.2 },
      { decreaseFactor: 1 },
      { stepSec: 5 },
      { staleAfterSec: 10 },
      { sloErrorRate: -0.1 },
      { backend: "" },
      { minPerMin: 2000 },
    ])
      expect(build({ dynamicOutflow: { ...dyn, ...over } }), JSON.stringify(over)).toThrow(
        ConfigValidationError,
      );
    expect(build({ outflowPerMin: 100, dynamicOutflow: dyn })).toThrow(/within \[minPerMin/);
    expect(build({ dynamicOutflow: { ...dyn, minPerMin: 5 } })).toThrow(/bucket\.capacity/);
    expect(build({ dynamicOutflow: { ...dyn, minPerMin: 6 } })).not.toThrow();
  });

  it("concurrencyCap > 0 and only with sessionMode f", () => {
    expect(build({ concurrencyCap: 0 })).toThrow(ConfigValidationError);
    expect(build({ concurrencyCap: 10, sessionMode: "s" })).toThrow(/concurrencyCap\.sliding/);
    expect(build({ concurrencyCap: 10, sessionMode: "f" })).not.toThrow();
  });

  it("notify needs a login and a sane leadSec; tazkartiEventId <= 64", () => {
    expect(build({ notify: { enabled: true, leadSec: 0 } })).toThrow(/identityPolicy/);
    expect(build({ identityPolicy: "optional", notify: { enabled: true, leadSec: 3601 } })).toThrow(
      /leadSec/,
    );
    expect(
      build({ identityPolicy: "optional", notify: { enabled: true, leadSec: 5 } }),
    ).not.toThrow();
    expect(build({ tazkartiEventId: "x".repeat(65) })).toThrow(/tazkartiEventId/);
    expect(build({ access: "private" as never })).toThrow(/access/);
  });
});

describe("wave 6 persistence", () => {
  let pool: Pool;
  let redis: Redis;
  const tenant = uid("ten");
  beforeAll(async () => {
    pool = newPool();
    redis = newRedis();
    await migrate(pool);
    await upsertTenant(pool, tenant, "t");
  });
  afterAll(async () => {
    await retireTenantRooms(pool, redis, tenant);
    await pool.end();
    redis.disconnect();
  });
  const mkRoom = async (set = "") => {
    const id = uid("w6");
    await insertRoomIfAbsent(pool, newRoom({ id, tenantId: tenant }));
    if (set) await pool.query(`UPDATE room SET ${set} WHERE id = $1`, [id]);
    return id;
  };
  const addList = async (rid: string, hashes: string[], type = "code") => {
    const { rows } = await pool.query(
      "INSERT INTO invite_list (room_id, type, name) VALUES ($1,$2,'l') RETURNING id::text AS id",
      [rid, type],
    );
    await pool.query(
      "INSERT INTO invite_entry (list_id, key_hash) SELECT $1::bigint, unnest($2::text[])",
      [rows[0].id, hashes],
    );
    return rows[0].id as string;
  };
  const set = (rid: string) => redis.smembers(roomKeys(rid).invites);

  it("getRoom maps the wave 6 columns (defaults and values)", async () => {
    const plain = await getRoom(pool, await mkRoom());
    expect(plain).toMatchObject({
      access: "public",
      dynamicOutflow: null,
      concurrencyCap: null,
      notify: { enabled: false, leadSec: 0 },
      tazkartiEventId: null,
    });
    const rid = await mkRoom(
      `access_mode = 'invite', concurrency_cap = 40, tazkarti_event_id = 'ev-9',
       dynamic_outflow = '${JSON.stringify(dyn)}'::jsonb, notify = '{"enabled":false,"leadSec":30}'::jsonb`,
    );
    expect(await getRoom(pool, rid)).toMatchObject({
      access: "invite",
      concurrencyCap: 40,
      tazkartiEventId: "ev-9",
      dynamicOutflow: dyn,
      notify: { enabled: false, leadSec: 30 },
    });
  });

  it("publishing an invite room without lists fails with access.noLists; with a list it loads the set", async () => {
    const rid = await mkRoom("access_mode = 'invite'");
    await expect(publishRoom(pool, redis, rid, "a")).rejects.toThrow(/access\.noLists/);
    const { rows } = await pool.query("SELECT version FROM room WHERE id = $1", [rid]);
    expect(rows[0].version).toBe(0);
    await addList(rid, ["h1", "h2"]);
    const r = await publishRoom(pool, redis, rid, "a");
    expect(r.redisPushed).toBe(true);
    expect((await set(rid)).sort()).toEqual([INVITES_LOADED, "h1", "h2"].sort());
    // republishRoom (the retry path) also rebuilds
    await redis.del(roomKeys(rid).invites);
    await republishRoom(pool, redis, rid);
    expect((await set(rid)).length).toBe(3);
  });

  it("public rooms never touch the invites set", async () => {
    const rid = await mkRoom();
    await publishRoom(pool, redis, rid, "a");
    expect(await redis.exists(roomKeys(rid).invites)).toBe(0);
  });

  it("backfill is a no-op while the set is not marked loaded (lost set ≠ everything used)", async () => {
    const rid = await mkRoom("access_mode = 'invite'");
    await addList(rid, ["a", "b"]);
    await pool.query("UPDATE invite_entry SET created_at = now() - interval '1 hour'");
    expect(await backfillInviteUsed(pool, redis, rid)).toBe(0);
    await rebuildInvitesSet(pool, redis, rid);
    await redis.srem(roomKeys(rid).invites, "a");
    expect(await backfillInviteUsed(pool, redis, rid)).toBe(1);
    const { rows } = await pool.query(
      "SELECT key_hash FROM invite_entry e JOIN invite_list l ON l.id = e.list_id WHERE l.room_id = $1 AND used_at IS NOT NULL",
      [rid],
    );
    expect(rows).toEqual([{ key_hash: "a" }]);
    expect(await backfillInviteUsed(pool, redis, rid)).toBe(0);
  });

  it("entries younger than the grace period are not judged used", async () => {
    const rid = await mkRoom("access_mode = 'invite'");
    await addList(rid, ["x", "y"]);
    await rebuildInvitesSet(pool, redis, rid);
    await redis.srem(roomKeys(rid).invites, "x");
    expect(await backfillInviteUsed(pool, redis, rid)).toBe(0); // just created
  });

  it("saddBatched / sremBatched move large sets in batches of 1000", async () => {
    const key = roomKeys(uid("w6b")).invites;
    const hashes = Array.from({ length: 2345 }, (_, i) => `h${i}`);
    await saddBatched(redis, key, hashes);
    expect(await redis.scard(key)).toBe(2345);
    await sremBatched(redis, key, hashes.slice(0, 2000));
    expect(await redis.scard(key)).toBe(345);
    await redis.del(key);
  });

  it("rebuild skips deleted lists and shared hashes count once", async () => {
    const rid = await mkRoom("access_mode = 'invite'");
    const a = await addList(rid, ["s", "only-a"]);
    await addList(rid, ["s", "only-b"]);
    await pool.query("UPDATE invite_list SET deleted_at = now() WHERE id = $1", [a]);
    expect(await rebuildInvitesSet(pool, redis, rid)).toBe(2);
    expect((await set(rid)).sort()).toEqual([INVITES_LOADED, "only-b", "s"].sort());
  });
});
