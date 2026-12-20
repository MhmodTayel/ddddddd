import {
  type IntegrationConfigSnapshot,
  JWS_TYP,
  type RoomConfigSnapshot,
} from "@flowgate/protocol";
import { newKeyringEntry, parseKeyring, verifyJws } from "@flowgate/protocol/node";
import { CONFIG_CHANNEL, roomKeys } from "@flowgate/redis-scripts";
import type { Redis } from "ioredis";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ConfigValidationError,
  getRoom,
  insertIntegrationIfAbsent,
  insertRoomIfAbsent,
  listAudit,
  listPublishedRooms,
  publishIntegration,
  publishRoom,
  republishRoom,
  upsertTenant,
} from "../src/index.ts";
import { migrate } from "../src/migrate.ts";
import type { NewRoom } from "../src/repos.ts";
import { newPool, newRedis, newRoom, uid } from "./helpers.ts";

let pool: Pool;
let redis: Redis;
let sub: Redis;
const tenant = uid("ten");

beforeAll(async () => {
  pool = newPool();
  redis = newRedis();
  sub = newRedis();
  await migrate(pool);
  await upsertTenant(pool, tenant, "Test tenant");
});
afterAll(async () => {
  await pool.end();
  redis.disconnect();
  sub.disconnect();
});

const mkRoom = async (over: Partial<NewRoom> = {}) => {
  const id = uid("room");
  await insertRoomIfAbsent(pool, newRoom({ id, tenantId: tenant, ...over }));
  return id;
};

describe("publishRoom", () => {
  it("increments version, stores snapshot+hash, pushes Redis, notifies, audits", async () => {
    const rid = await mkRoom();
    const got: string[] = [];
    await sub.subscribe(CONFIG_CHANNEL);
    sub.on("message", (_c, m) => got.push(m));

    const r1 = await publishRoom(pool, redis, rid, "alice");
    expect(r1.version).toBe(1);
    expect(r1.redisPushed).toBe(true);
    const r2 = await publishRoom(pool, redis, rid, "alice");
    expect(r2.version).toBe(2);

    const raw = await redis.get(roomKeys(rid).config);
    const { rows } = await pool.query(
      "SELECT snapshot, hash FROM room_config_version WHERE room_id=$1 AND version=2",
      [rid],
    );
    expect(JSON.parse(raw as string)).toEqual(rows[0].snapshot);
    expect((JSON.parse(raw as string) as RoomConfigSnapshot).version).toBe(2);
    expect(rows[0].hash).toBe(r2.hash);
    expect(rows[0].hash).toMatch(/^[0-9a-f]{64}$/);

    const room = await getRoom(pool, rid);
    expect(room?.status).toBe("published");
    expect(room?.version).toBe(2);
    expect((await listPublishedRooms(pool)).some((x) => x.id === rid)).toBe(true);

    await expect.poll(() => got.filter((m) => m === rid).length).toBe(2);
    const audit = await listAudit(pool, "room", rid);
    expect(audit.map((a) => a.action)).toEqual(["room.publish", "room.publish"]);
    expect(audit[0]?.actor).toBe("alice");
    expect(audit[1]?.after).toMatchObject({ version: 2, status: "published" });
  });

  it("invalid config rolls back: no version, no Redis key, no audit", async () => {
    const rid = await mkRoom({ targetUrlAllowlist: ["http://evil.example.com/"] });
    await expect(publishRoom(pool, redis, rid, "bob")).rejects.toBeInstanceOf(
      ConfigValidationError,
    );
    expect((await getRoom(pool, rid))?.version).toBe(0);
    expect(await redis.exists(roomKeys(rid).config)).toBe(0);
    expect(await listAudit(pool, "room", rid)).toHaveLength(0);
  });

  it("unknown room rejects", async () => {
    await expect(publishRoom(pool, redis, uid("nope"), "x")).rejects.toMatchObject({
      code: "ROOM_NOT_FOUND",
    });
  });

  it("concurrent publishes get distinct consecutive versions", async () => {
    const rid = await mkRoom();
    const rs = await Promise.all([1, 2, 3].map(() => publishRoom(pool, redis, rid, "c")));
    expect(rs.map((r) => r.version).sort()).toEqual([1, 2, 3]);
  });

  it("Redis failure after commit is reported and republishRoom repairs it", async () => {
    const rid = await mkRoom();
    const broken = {
      set: () => Promise.reject(new Error("redis down")),
      publish: () => Promise.reject(new Error("redis down")),
    } as unknown as Redis;
    const r = await publishRoom(pool, broken, rid, "ops");
    expect(r.redisPushed).toBe(false);
    expect(r.redisError).toMatch(/redis down/);
    expect((await getRoom(pool, rid))?.version).toBe(1); // PostgreSQL is not behind
    expect(await redis.exists(roomKeys(rid).config)).toBe(0);

    const fixed = await republishRoom(pool, redis, rid);
    expect(fixed.redisPushed).toBe(true);
    expect(fixed.version).toBe(1);
    const again = await republishRoom(pool, redis, rid); // idempotent
    expect(again.hash).toBe(fixed.hash);
    expect(
      (JSON.parse((await redis.get(roomKeys(rid).config)) as string) as RoomConfigSnapshot).version,
    ).toBe(1);
    expect((await getRoom(pool, rid))?.version).toBe(1);
  });

  it("republishRoom on a never-published room rejects", async () => {
    const rid = await mkRoom();
    await expect(republishRoom(pool, redis, rid)).rejects.toMatchObject({ code: "ROOM_NOT_FOUND" });
  });
});

describe("publishIntegration", () => {
  it("signs a snapshot verifiable with the snapshot keyring and stores it", async () => {
    const rid = await mkRoom();
    const linked = await mkRoom();
    await pool.query("UPDATE room SET linked_room_ids = $2 WHERE id = $1", [rid, [linked]]);
    const iid = uid("integ");
    await insertIntegrationIfAbsent(pool, {
      id: iid,
      tenantId: tenant,
      name: "t",
      hmacKid: "k1",
      readKeyHash: "00",
      queueBaseUrl: "https://queue.example.com",
      cookieDomain: ".example.com",
      rules: [
        {
          name: "book",
          triggers: [
            {
              parts: [
                {
                  validator: "path",
                  operator: "starts-with",
                  values: ["/book/"],
                  negate: false,
                  ignoreCase: true,
                },
              ],
              logic: "and",
            },
          ],
          action: { type: "queue", rid },
        },
      ],
    });
    const kr = parseKeyring(JSON.stringify([newKeyringEntry("snap-1")]), "T");
    const r1 = await publishIntegration(pool, iid, "alice", kr);
    const r2 = await publishIntegration(pool, iid, "alice", kr);
    expect([r1.version, r2.version]).toEqual([1, 2]);

    const snap = verifyJws<IntegrationConfigSnapshot>(r2.jws, {
      typs: [JWS_TYP.snapshot],
      keys: kr.verify,
    });
    expect(snap).toEqual(r2.snapshot);
    expect(Object.keys(snap.rooms).sort()).toEqual([rid, linked].sort());
    expect(snap.rooms[rid]).toMatchObject({
      cookieDomain: ".example.com",
      consumeFailPolicy: "closed",
      identityRequired: false,
      linkedRoomIds: [linked],
    });
    expect(snap.queueBaseUrl).toBe("https://queue.example.com");

    const { rows } = await pool.query(
      "SELECT snapshot, jws, hash FROM integration_config_version WHERE integration_id=$1 AND version=2",
      [iid],
    );
    expect(rows[0].jws).toBe(r2.jws);
    expect(rows[0].snapshot).toEqual(snap);
    expect(await listAudit(pool, "integration", iid)).toHaveLength(2);
  });

  it("fails when a rule references an unknown room", async () => {
    const iid = uid("integ");
    await insertIntegrationIfAbsent(pool, {
      id: iid,
      tenantId: tenant,
      name: "t",
      hmacKid: "k",
      readKeyHash: "00",
      queueBaseUrl: "https://q.example.com",
      cookieDomain: null,
      rules: [{ name: "x", triggers: [], action: { type: "queue", rid: "ghost-room" } }],
    });
    const kr = parseKeyring(JSON.stringify([newKeyringEntry("s")]), "T");
    await expect(publishIntegration(pool, iid, "a", kr)).rejects.toMatchObject({ code: "INVALID" });
  });
});
