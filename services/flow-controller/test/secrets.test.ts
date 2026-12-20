import { randomBytes } from "node:crypto";
import { ringOf } from "@flowgate/db";
import { b64uEncode } from "@flowgate/protocol";
import { decryptKey, encryptKey, encryptSecret, generateRevealKey } from "@flowgate/protocol/node";
import type { RedisPool } from "@flowgate/redis-pool";
import { deleteRoom, roomKeys } from "@flowgate/redis-scripts";
import type { Redis } from "ioredis";
import type pg from "pg";
import { pino } from "pino";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { loadKek } from "../src/config.ts";
import type { Controller } from "../src/controller.ts";
import { ensureRevealKey, restoreConfigIfMissing } from "../src/roomSecrets.ts";
import {
  cleanupRoom,
  cleanupSeeded,
  connectPg,
  makeController,
  makeRedisPool,
  newRid,
  seedRoom,
  testKek,
  waitFor,
} from "./harness.ts";

let redisPool: RedisPool;
let redis: Redis;
let pool: pg.Pool;
const rooms: string[] = [];
const controllers: Controller[] = [];
const log = pino({ level: "silent" });
const ring = ringOf(testKek);

beforeAll(async () => {
  redisPool = makeRedisPool();
  redis = redisPool.get("default");
  pool = await connectPg();
});
afterEach(async () => {
  for (const c of controllers.splice(0)) await c.stop();
});
afterAll(async () => {
  for (const rid of rooms) await cleanupRoom(redis, pool, rid);
  await cleanupSeeded(redis, pool);
  await redisPool.quit();
  await pool.end();
});

describe("loadKek (fail fast)", () => {
  const good = b64uEncode(randomBytes(32));
  it("accepts a 32-byte key and an id", () => {
    const k = loadKek({ FLOWGATE_KEK: good, FLOWGATE_KEK_ID: "kek-1" });
    expect(k.id).toBe("kek-1");
    expect(k.key.length).toBe(32);
  });
  it("throws one error listing every problem", () => {
    expect(() => loadKek({})).toThrow(/FLOWGATE_KEK: not set[\s\S]*FLOWGATE_KEK_ID/);
    expect(() => loadKek({ FLOWGATE_KEK: "AAAA", FLOWGATE_KEK_ID: "k" })).toThrow(/32 bytes/);
  });
});

describe("ensureRevealKey (finding #40)", () => {
  it("creates once, persists encrypted, and restores the same key after a Redis wipe", async () => {
    const rid = newRid();
    rooms.push(rid);
    const k1 = await ensureRevealKey(pool, redis, rid, ring, log);
    expect(await redis.get(roomKeys(rid).reveal)).toBe(k1);
    const row = await pool.query(
      "SELECT reveal_key_enc, kek_id FROM room_secret WHERE room_id=$1",
      [rid],
    );
    expect(row.rows[0].kek_id).toBe(testKek.id);
    expect(row.rows[0].reveal_key_enc).not.toContain(k1);

    await deleteRoom(redis, rid);
    expect(await redis.get(roomKeys(rid).reveal)).toBeNull();
    expect(await ensureRevealKey(pool, redis, rid, ring, log)).toBe(k1);
    expect(await redis.get(roomKeys(rid).reveal)).toBe(k1);
  });

  it("PostgreSQL wins when Redis holds a different key", async () => {
    const rid = newRid();
    rooms.push(rid);
    const k1 = await ensureRevealKey(pool, redis, rid, ring, log);
    await redis.set(roomKeys(rid).reveal, generateRevealKey());
    expect(await ensureRevealKey(pool, redis, rid, ring, log)).toBe(k1);
    expect(await redis.get(roomKeys(rid).reveal)).toBe(k1);
  });

  it("adopts an existing Redis key into PostgreSQL instead of replacing it", async () => {
    const rid = newRid();
    rooms.push(rid);
    const legacy = generateRevealKey();
    await redis.set(roomKeys(rid).reveal, legacy);
    expect(await ensureRevealKey(pool, redis, rid, ring, log)).toBe(legacy);
    await deleteRoom(redis, rid);
    expect(await ensureRevealKey(pool, redis, rid, ring, log)).toBe(legacy);
  });

  it("two racing controllers converge on one key", async () => {
    const rid = newRid();
    rooms.push(rid);
    const keys = await Promise.all(
      Array.from({ length: 6 }, () => ensureRevealKey(pool, redis, rid, ring, log)),
    );
    expect(new Set(keys).size).toBe(1);
    expect(await redis.get(roomKeys(rid).reveal)).toBe(keys[0]);
  });

  it("never generates a new key when the KEK is wrong or the kek_id differs", async () => {
    const rid = newRid();
    rooms.push(rid);
    const k1 = await ensureRevealKey(pool, redis, rid, ring, log);
    const wrong = { key: new Uint8Array(randomBytes(32)), id: testKek.id };
    await expect(ensureRevealKey(pool, redis, rid, ringOf(wrong), log)).rejects.toThrow();
    await expect(
      ensureRevealKey(pool, redis, rid, ringOf({ ...testKek, id: "other" }), log),
    ).rejects.toThrow(/kek_id/);
    const row = await pool.query("SELECT count(*)::int AS n FROM room_secret WHERE room_id=$1", [
      rid,
    ]);
    expect(row.rows[0].n).toBe(1);
    expect(await ensureRevealKey(pool, redis, rid, ring, log)).toBe(k1);
    // A row encrypted for another room id does not decrypt (AAD).
    const other = newRid();
    rooms.push(other);
    const copied = encryptSecret(new Uint8Array(randomBytes(32)), testKek.key, rid);
    await pool.query(
      "INSERT INTO room_secret (room_id, reveal_key_enc, kek_id) VALUES ($1,$2,$3)",
      [other, copied, testKek.id],
    );
    await expect(ensureRevealKey(pool, redis, other, ring, log)).rejects.toThrow();
  });
});

describe("KEK keyring (runbook F11)", () => {
  it("decrypts a row under a retired KEK, encrypts new rows with the active one", async () => {
    const oldKek = { key: new Uint8Array(randomBytes(32)), id: "kek-old" };
    const newKek = { key: new Uint8Array(randomBytes(32)), id: "kek-new" };
    const both = ringOf(newKek, [oldKek]);
    const legacyRid = newRid();
    const freshRid = newRid();
    rooms.push(legacyRid, freshRid);
    const underOld = await ensureRevealKey(pool, redis, legacyRid, ringOf(oldKek), log);
    expect(await ensureRevealKey(pool, redis, legacyRid, both, log)).toBe(underOld);
    const fresh = await ensureRevealKey(pool, redis, freshRid, both, log);
    const rows = await pool.query<{ room_id: string; kek_id: string }>(
      "SELECT room_id, kek_id FROM room_secret WHERE room_id = ANY($1)",
      [[legacyRid, freshRid]],
    );
    const by = Object.fromEntries(rows.rows.map((r) => [r.room_id, r.kek_id]));
    expect(by[legacyRid]).toBe("kek-old"); // reading never rewrites; `pnpm --filter @flowgate/db rekey` does
    expect(by[freshRid]).toBe("kek-new");
    expect(await ensureRevealKey(pool, redis, freshRid, both, log)).toBe(fresh);
    // a ring without the retired KEK refuses the old row instead of generating a new key
    await expect(ensureRevealKey(pool, redis, legacyRid, ringOf(newKek), log)).rejects.toThrow(
      /not in the KEK keyring/,
    );
  });
});

describe("restoreConfigIfMissing (finding #41)", () => {
  it("restores the latest room_config_version and publishes; leaves an existing config alone", async () => {
    const { rid, cfg } = await seedRoom(redis, pool);
    rooms.push(rid);
    for (const version of [1, 2]) {
      await pool.query(
        `INSERT INTO room_config_version (room_id, version, snapshot, hash, published_by)
         VALUES ($1,$2,$3,'h','test')`,
        [rid, version, JSON.stringify({ ...cfg, version })],
      );
    }
    const sub = redis.duplicate();
    const seen: string[] = [];
    await sub.subscribe("flowgate:config");
    sub.on("message", (_c, m) => seen.push(m));

    expect(await restoreConfigIfMissing(pool, redis, rid, log)).toBe(false); // present
    await redis.del(roomKeys(rid).config);
    expect(await restoreConfigIfMissing(pool, redis, rid, log)).toBe(true);
    const restored = JSON.parse((await redis.get(roomKeys(rid).config)) as string);
    expect(restored.version).toBe(2);
    await waitFor(() => seen.includes(rid));
    sub.disconnect();
    expect(await restoreConfigIfMissing(newPoolless(), redis, rid, log)).toBe(false);
  });

  it("returns false when the room has no published version", async () => {
    const rid = newRid();
    expect(await restoreConfigIfMissing(pool, redis, rid, log)).toBe(false);
  });
});

// A pool that must not be touched: proves the existing-config path does no PostgreSQL work.
const newPoolless = () =>
  ({ query: () => Promise.reject(new Error("unexpected query")) }) as unknown as pg.Pool;

describe("controller: Redis wiped before T0", () => {
  it("the same reveal key comes back and an old cohort ticket still decrypts", async () => {
    const { rid, cfg } = await seedRoom(redis, pool, { startInMs: 4000 });
    rooms.push(rid);
    await pool.query(
      `INSERT INTO room_config_version (room_id, version, snapshot, hash, published_by)
       VALUES ($1,1,$2,'h','test')`,
      [rid, JSON.stringify(cfg)],
    );
    const a = makeController(redisPool, pool, "ctl-wipe-a");
    controllers.push(a);
    await a.start();
    const key1 = await waitFor(() => redis.get(roomKeys(rid).reveal));
    const k = 123_456_789;
    const ke = encryptKey(k, key1); // a pre-queue ticket issued before the loss
    await a.stop();

    await deleteRoom(redis, rid); // total loss of the room's Redis data, config included
    expect(await redis.get(roomKeys(rid).config)).toBeNull();

    const b = makeController(redisPool, pool, "ctl-wipe-b");
    controllers.push(b);
    await b.start();
    // The restored room is paused for the operator, but the key the controller will reveal at T0
    // is the original one: the old ticket decrypts with it.
    const key2 = await waitFor(async () => {
      const cfgBack = await redis.get(roomKeys(rid).config);
      return cfgBack ? redis.get(roomKeys(rid).reveal) : null;
    }, 15_000);
    expect(key2).toBe(key1);
    expect(decryptKey(ke, key2)).toBe(k);
    expect(await redis.get(roomKeys(rid).config)).not.toBeNull(); // restored from PostgreSQL (#41)
  }, 30_000);
});
