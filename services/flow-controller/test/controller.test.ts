import { verifyState } from "@flowgate/protocol/node";
import type { RedisPool } from "@flowgate/redis-pool";
import { enqueue, roomKeys } from "@flowgate/redis-scripts";
import type { Redis } from "ioredis";
import type pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Controller } from "../src/controller.ts";
import {
  cleanupRoom,
  cleanupSeeded,
  connectPg,
  keyring,
  makeController,
  makeRedisPool,
  seedRoom,
  sleep,
  waitFor,
} from "./harness.ts";

let redisPool: RedisPool;
let redis: Redis;
let pool: pg.Pool;
const rooms: string[] = [];
const controllers: Controller[] = [];

beforeAll(async () => {
  redisPool = makeRedisPool();
  redis = redisPool.get("default");
  pool = await connectPg();
  // Leftovers of crashed earlier runs would otherwise be discovered and led too. Only rooms idle
  // for 10+ minutes: suites running in parallel (other files, other sessions) keep theirs (#160).
  const { rows } = await pool.query<{ id: string }>(
    "SELECT id FROM room WHERE id LIKE 'fc-%' AND updated_at < now() - interval '10 minutes'",
  );
  const stale = rows.map((r) => r.id);
  if (stale.length > 0) {
    for (const t of [
      "room_checkpoint",
      "room_checkpoint_latest",
      "room_secret",
      "room_config_version",
    ])
      await pool.query(`DELETE FROM ${t} WHERE room_id = ANY($1)`, [stale]);
    await pool.query("DELETE FROM room WHERE id = ANY($1)", [stale]);
  }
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

async function seed(o: Parameters<typeof seedRoom>[2] = {}) {
  const s = await seedRoom(redis, pool, o);
  rooms.push(s.rid);
  return s;
}

function start(id: string, over: Parameters<typeof makeController>[3] = {}) {
  const c = makeController(redisPool, pool, id, over);
  controllers.push(c);
  return c;
}

const stateOf = (rid: string) => redis.hgetall(roomKeys(rid).state);
const roomExists = async (rid: string) =>
  ["pre", "queue"].includes((await redis.hget(roomKeys(rid).state, "phase")) ?? "");
const readDoc = async (rid: string) => {
  const jws = await redis.get(roomKeys(rid).stateJws);
  return jws ? verifyState(jws, { keys: keyring.verify, nowSec: 0 }) : null;
};

async function enqueueMany(rid: string, n: number) {
  for (let i = 0; i < n; i++) {
    const r = await enqueue(redis, {
      rid,
      qid: `q${i}-${Math.random().toString(36).slice(2)}`,
      kRand: Math.floor(Math.random() * 2 ** 40),
      tgt: "https://tazkarti.example/book",
      itemTtlMs: 60_000,
    });
    if (!r.ok) throw new Error(`enqueue failed: ${r.code}`);
  }
}

describe("flow controller (real Valkey + PostgreSQL)", () => {
  it("runs T0 on schedule, advances theta at the configured rate, signs state, reveals the key only after T0", async () => {
    const { rid } = await seed({ startInMs: 1500, outflowPerMin: 600, tickMs: 250 });
    const c = start("ctl-a");
    await c.start();
    await waitFor(() => roomExists(rid));
    await enqueueMany(rid, 60);

    // Before T0: signed state exists, phase pre, no reveal key.
    const pre = await waitFor(async () => {
      const d = await readDoc(rid);
      return d && d.phase === "pre" ? d : null;
    });
    expect(pre.revealKey).toBeNull();
    expect(pre.rid).toBe(rid);
    expect(pre.rateTargetPerMin).toBe(600);
    expect(pre.message).toEqual({ en: "hello", ar: "مرحبا" });

    const post = await waitFor(async () => {
      const d = await readDoc(rid);
      return d && d.phase === "queue" ? d : null;
    }, 5000);
    expect(post.revealKey).toBeTruthy();
    expect(post.cohortN).toBe(60);
    expect(post.v).toBeGreaterThan(pre.v);
    expect((await redis.get(roomKeys(rid).reveal)) === post.revealKey).toBe(true);
    expect(await redis.pttl(roomKeys(rid).stateJws)).toBeGreaterThan(0);

    // Rate: ~10 positions/s. Sample admitted over 1.5 s.
    await sleep(600);
    const a0 = (await readDoc(rid))?.admittedCohort ?? 0;
    const t0 = Date.now();
    await sleep(1500);
    const a1 = (await readDoc(rid))?.admittedCohort ?? 0;
    const perSec = (a1 - a0) / ((Date.now() - t0) / 1000);
    expect(perSec).toBeGreaterThan(6);
    expect(perSec).toBeLessThan(14);
    const final = await readDoc(rid);
    expect(final?.theta).toBeGreaterThan(0);
    expect(c.roomsLed()).toContain(rid);
    expect(c.metrics.render()).toContain(`flowgate_room_theta{rid="${rid}"}`);
  });

  it("runs a room pinned to 'second' on that instance only (lease, ticks, reveal key, metrics)", async () => {
    const second = redisPool.get("second");
    const s = await seedRoom(second, pool, { startInMs: 200, instance: "second" });
    rooms.push(s.rid);
    const c = start("ctl-second");
    await c.start();
    await waitFor(() => c.roomsLed().includes(s.rid));
    const phase = await waitFor(async () => {
      const p = await second.hget(roomKeys(s.rid).state, "phase");
      return p === "queue" ? p : null;
    });
    expect(phase).toBe("queue");
    expect(await second.get(roomKeys(s.rid).lease)).toMatch(/^ctl-second:/);
    expect(await second.get(roomKeys(s.rid).stateJws)).not.toBeNull();
    expect(await second.get(roomKeys(s.rid).reveal)).not.toBeNull();
    // Nothing was written to the default instance.
    expect(
      await redis.exists(roomKeys(s.rid).state, roomKeys(s.rid).lease, roomKeys(s.rid).reveal),
    ).toBe(0);
    const text = c.metrics.render();
    expect(text).toContain(`flowgate_controller_leading{rid="${s.rid}"} 1`);
    expect(text).toMatch(
      /flowgate_redis_command_duration_seconds_count\{instance="second",script="tick"\} [1-9]/,
    );
  });

  it("skips a room pinned to an unconfigured instance and keeps serving the others", async () => {
    const bad = await seedRoom(redis, pool, { instance: "nowhere" });
    rooms.push(bad.rid);
    const good = await seed({ startInMs: 200 });
    const c = start("ctl-unknown-instance");
    await c.start();
    await waitFor(() => c.roomsLed().includes(good.rid));
    expect(c.runner(bad.rid)).toBeUndefined();
  });

  it("writes checkpoint rows (latest + history)", async () => {
    const { rid } = await seed({ startInMs: 300 });
    const c = start("ctl-cp");
    await c.start();
    const latest = await waitFor(async () => {
      const r = await pool.query(
        "SELECT * FROM room_checkpoint_latest WHERE room_id=$1 AND phase='queue'",
        [rid],
      );
      return r.rows[0] ?? null;
    });
    expect(Number(latest.epoch)).toBeGreaterThan(0);
    await sleep(700);
    const hist = await pool.query(
      "SELECT count(*)::int AS n FROM room_checkpoint WHERE room_id=$1",
      [rid],
    );
    expect(hist.rows[0].n).toBeGreaterThanOrEqual(2);
    await c.stop();
  });

  it("two controllers: exactly one ticks; the survivor takes over within the lease TTL with a higher epoch", async () => {
    const ttl = 1000;
    const { rid } = await seed({ startInMs: 200, outflowPerMin: 600 });
    const a = start("ctl-1", { leaseTtlMs: ttl });
    const b = start("ctl-2", { leaseTtlMs: ttl });
    await a.start();
    await b.start();
    await waitFor(() => roomExists(rid));
    await enqueueMany(rid, 5);
    const leads = (c: Controller) => c.roomsLed().includes(rid);
    await waitFor(() => leads(a) || leads(b));
    await sleep(800);
    expect(Number(leads(a)) + Number(leads(b))).toBe(1);
    const [holder, other] = leads(a) ? [a, b] : [b, a];
    const epoch1 = holder.runner(rid)?.currentEpoch as number;
    expect(await redis.get(roomKeys(rid).lease)).toBe(`${holder.controllerId}:${epoch1}`);
    const ticksBefore = Number((await stateOf(rid)).sv);
    expect(ticksBefore).toBeGreaterThan(2);
    // The follower never ticks.
    expect(other.metrics.render()).not.toContain(`flowgate_room_theta{rid="${rid}"}`);

    await holder.stop(); // "kill": loops stop, lease is left to expire
    const killedAt = Date.now();
    await waitFor(() => other.roomsLed().includes(rid), ttl * 3);
    const tookOver = Date.now() - killedAt;
    expect(tookOver).toBeLessThanOrEqual(ttl + ttl / 3 + 700);
    const epoch2 = other.runner(rid)?.currentEpoch as number;
    expect(epoch2).toBeGreaterThan(epoch1);
    // The new leader keeps producing state.
    const sv = Number((await stateOf(rid)).sv);
    await sleep(800);
    expect(Number((await stateOf(rid)).sv)).toBeGreaterThan(sv);
    expect(Number((await stateOf(rid)).epoch)).toBe(epoch2);
  });

  it("restores a wiped room from its checkpoint, paused, with theta >= the checkpoint", async () => {
    const { rid } = await seed({ startInMs: 200, outflowPerMin: 1200 });
    const c = start("ctl-wipe");
    await c.start();
    await waitFor(() => roomExists(rid));
    await enqueueMany(rid, 40);
    const cp = await waitFor(async () => {
      const r = await pool.query(
        "SELECT theta::text FROM room_checkpoint_latest WHERE room_id=$1 AND phase='queue' AND theta > 0",
        [rid],
      );
      return r.rows[0] ?? null;
    });
    const cpTheta = Number(cp.theta);
    // Wipe all room keys (config included: the runner keeps its cached config).
    const { deleteRoom } = await import("@flowgate/redis-scripts");
    await deleteRoom(redis, rid);
    const restored = await waitFor(async () => {
      const s = await stateOf(rid);
      return s.phase === "paused" ? s : null;
    }, 6000);
    expect(Number(restored.theta)).toBeGreaterThanOrEqual(cpTheta);
    expect(Number(await redis.get(roomKeys(rid).seq))).toBeGreaterThanOrEqual(1000); // seq floor
    // Stays paused: theta frozen.
    const th = Number((await stateOf(rid)).theta);
    await sleep(700);
    expect(Number((await stateOf(rid)).theta)).toBe(th);
    expect((await stateOf(rid)).phase).toBe("paused");
  });

  it("pause and resume commands work; invalid commands are dropped", async () => {
    const { rid } = await seed({ startInMs: 200, outflowPerMin: 1200 });
    const c = start("ctl-cmd");
    await c.start();
    await waitFor(() => roomExists(rid));
    await enqueueMany(rid, 80);
    await waitFor(async () => (await stateOf(rid)).phase === "queue");
    const cmds = roomKeys(rid).cmds;
    await redis.rpush(cmds, "garbage", JSON.stringify({ cmd: "explode" }));
    await sleep(900);
    expect(await redis.llen(cmds)).toBe(0);
    expect((await stateOf(rid)).phase).toBe("queue");

    await redis.rpush(cmds, JSON.stringify({ cmd: "pause", by: "ops", at: Date.now() }));
    await waitFor(async () => (await stateOf(rid)).phase === "paused");
    const th = Number((await stateOf(rid)).theta);
    await sleep(800);
    expect(Number((await stateOf(rid)).theta)).toBe(th);
    expect((await readDoc(rid))?.phase).toBe("paused");

    await redis.rpush(cmds, JSON.stringify({ cmd: "resume", by: "ops", at: Date.now() }));
    await waitFor(async () => (await stateOf(rid)).phase === "queue");
    await waitFor(async () => Number((await stateOf(rid)).theta) > th, 4000);
    expect(Number((await stateOf(rid)).pausedTotalMs)).toBeGreaterThan(500);
  });

  it("fails closed: a fenced leader stops ticking and publishes nothing", async () => {
    const { rid } = await seed({ startInMs: 200 });
    const c = start("ctl-fence");
    await c.start();
    await waitFor(() => c.roomsLed().includes(rid));
    // Another holder steals the lease with a higher epoch.
    await redis.set(roomKeys(rid).lease, "thief:999999", "PX", 30_000);
    await redis.hset(roomKeys(rid).state, "epoch", "999999");
    await waitFor(() => !c.roomsLed().includes(rid), 3000);
    const sv = Number((await stateOf(rid)).sv);
    await redis.del(roomKeys(rid).stateJws);
    await sleep(700);
    expect(Number((await stateOf(rid)).sv)).toBe(sv);
    expect(await redis.get(roomKeys(rid).stateJws)).toBeNull();
  });

  it("ending a room caps end_at so discovery drops it after the grace window (#90)", async () => {
    const { rid } = await seed({ startInMs: 200 });
    const c = start("ctl-end");
    await c.start();
    await waitFor(() => roomExists(rid));
    await redis.rpush(
      roomKeys(rid).cmds,
      JSON.stringify({ cmd: "post", by: "ops", at: Date.now() }),
    );
    await waitFor(async () => (await stateOf(rid)).phase === "post");
    const endAt = await waitFor(async () => {
      const r = await pool.query("SELECT end_at FROM room WHERE id = $1", [rid]);
      const v = r.rows[0]?.end_at as Date | null;
      return v && v.getTime() <= Date.now() + 1000 ? v : null;
    });
    expect(endAt).toBeInstanceOf(Date);
  });
});
