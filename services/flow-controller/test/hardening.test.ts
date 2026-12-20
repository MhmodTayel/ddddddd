import { Writable } from "node:stream";
import type { RedisPool } from "@flowgate/redis-pool";
import { deleteRoom, enqueue, redeem, roomKeys } from "@flowgate/redis-scripts";
import type { Redis } from "ioredis";
import type pg from "pg";
import { pino } from "pino";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Controller } from "../src/controller.ts";
import {
  cleanupRoom,
  cleanupSeeded,
  connectPg,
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
const phaseIs = (rid: string, p: string) => async () => (await stateOf(rid)).phase === p;

async function enqueueMany(rid: string, n: number): Promise<string[]> {
  const qids: string[] = [];
  for (let i = 0; i < n; i++) {
    const qid = `q${i}-${Math.random().toString(36).slice(2)}`;
    const r = await enqueue(redis, {
      rid,
      qid,
      kRand: Math.floor(Math.random() * 2 ** 40),
      tgt: "https://tazkarti.example/book",
      itemTtlMs: 60_000,
    });
    if (!r.ok) throw new Error(`enqueue failed: ${r.code}`);
    qids.push(qid);
  }
  return qids;
}

/** A pino logger that records every line. */
function captureLog() {
  const lines: Record<string, unknown>[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      for (const l of String(chunk).split("\n")) if (l) lines.push(JSON.parse(l));
      cb();
    },
  });
  return { lines, log: pino({ level: "warn" }, stream) };
}

describe("H7: operator commands survive fencing", () => {
  it("a pause sent while the leader is deposed is executed by the new leader", async () => {
    const { rid } = await seed({ startInMs: 200, outflowPerMin: 600 });
    // Long lease TTL: the old leader's lease loop does not notice the theft, its tick does.
    const a = start("ctl-old", { leaseTtlMs: 30_000 });
    await a.start();
    await waitFor(phaseIs(rid, "queue"));
    await waitFor(() => a.roomsLed().includes(rid));
    const realEpoch = (await stateOf(rid)).epoch as string;
    // A thief takes the lease with a newer epoch → A's next tick is FENCED.
    await redis.set(roomKeys(rid).lease, "thief:999999", "PX", 30_000);
    await redis.hset(roomKeys(rid).state, "epoch", "999999");
    await redis.rpush(
      roomKeys(rid).cmds,
      JSON.stringify({ cmd: "pause", by: "ops", at: Date.now() }),
    );
    await waitFor(() => !a.roomsLed().includes(rid), 4000);
    // The command was not lost: it is back at the head of the list.
    expect(await redis.llen(roomKeys(rid).cmds)).toBe(1);
    expect((await stateOf(rid)).phase).toBe("queue");
    // The thief goes away; a new leader takes over and runs the pause.
    await a.stop();
    await redis.del(roomKeys(rid).lease);
    await redis.hset(roomKeys(rid).state, "epoch", realEpoch);
    const b = start("ctl-new", { leaseTtlMs: 1000 });
    await b.start();
    await waitFor(phaseIs(rid, "paused"), 8000);
    expect(await redis.llen(roomKeys(rid).cmds)).toBe(0);
  });

  it("a genuinely invalid transition is dropped and logged at warn level with the command", async () => {
    const { rid } = await seed({ startInMs: 200, outflowPerMin: 600 });
    const cap = captureLog();
    const c = start("ctl-bad", { log: cap.log });
    await c.start();
    await waitFor(phaseIs(rid, "queue"));
    await redis.rpush(
      roomKeys(rid).cmds,
      JSON.stringify({ cmd: "resume", by: "ops-bad", at: Date.now() }), // queue → resume is invalid
    );
    await waitFor(() =>
      cap.lines.find((l) => String(l.msg).includes("invalid transition") && l.cmd === "resume"),
    );
    const line = cap.lines.find((l) => String(l.msg).includes("invalid transition"));
    expect(line).toMatchObject({ level: 40, cmd: "resume", by: "ops-bad", code: "BAD_REQUEST" });
    await sleep(600);
    expect(await redis.llen(roomKeys(rid).cmds)).toBe(0);
    expect((await stateOf(rid)).phase).toBe("queue");
  });
});

describe("H8: WAIT coverage and failover detection", () => {
  it("counts WAITs that were acked by fewer replicas than required", async () => {
    const { rid } = await seed({ startInMs: 200, outflowPerMin: 1200 });
    const cap = captureLog();
    // A standalone Valkey has no replicas: WAIT 1 returns 0.
    const c = start("ctl-wait", { waitReplicas: 1, log: cap.log });
    await c.start();
    await waitFor(phaseIs(rid, "queue"));
    await waitFor(() => c.metrics.waitShort > 0);
    expect(c.metrics.render()).toMatch(/flowgate_controller_wait_short_total [1-9]/);
    expect(cap.lines.some((l) => String(l.msg).includes("fewer replicas acked"))).toBe(true);
  });

  it("applies the restore floors when Redis is behind the checkpoint at lease acquisition", async () => {
    const { rid } = await seed({ startInMs: 200, outflowPerMin: 3000 });
    const a = start("ctl-fo-a", { leaseTtlMs: 1000 });
    await a.start();
    await waitFor(phaseIs(rid, "queue"));
    await enqueueMany(rid, 30);
    const cp = await waitFor(async () => {
      const r = await pool.query(
        `SELECT theta::text, seq_hwm::text, (extract(epoch from at)*1000)::bigint::text AS at_ms
           FROM room_checkpoint_latest WHERE room_id=$1 AND theta > 0 AND seq_hwm >= 30`,
        [rid],
      );
      return r.rows[0] ?? null;
    });
    await a.stop();
    // Failover to a replica that missed the last writes: seq/θ/counters/sv are behind the checkpoint.
    await redis.set(roomKeys(rid).seq, "3");
    await redis.hset(
      roomKeys(rid).state,
      "theta",
      "0",
      "admittedSeq",
      "0",
      "admittedCohort",
      "0",
      "sv",
      "5",
    );
    await redis.del(roomKeys(rid).lease);
    const b = start("ctl-fo-b", { leaseTtlMs: 1000, restoreSeqMargin: 1000 });
    await b.start();
    await waitFor(() => b.roomsLed().includes(rid));
    const st = await stateOf(rid);
    expect(Number(st.theta)).toBeGreaterThanOrEqual(Number(cp.theta));
    expect(Number(await redis.get(roomKeys(rid).seq))).toBeGreaterThanOrEqual(
      Number(cp.seq_hwm) + 1000,
    );
    expect(Number(st.sv)).toBeGreaterThanOrEqual(Number(cp.at_ms));
    expect(b.metrics.render()).toMatch(/flowgate_controller_failover_floors_total 1/);
    // The room was not wiped or paused: it keeps running.
    await sleep(600);
    expect((await stateOf(rid)).phase).toBe("queue");
  });

  it("does nothing when Redis is not behind", async () => {
    const { rid } = await seed({ startInMs: 200 });
    const a = start("ctl-nf-a", { leaseTtlMs: 1000 });
    await a.start();
    await waitFor(phaseIs(rid, "queue"));
    await sleep(600);
    await a.stop();
    await redis.del(roomKeys(rid).lease);
    const b = start("ctl-nf-b", { leaseTtlMs: 1000 });
    await b.start();
    await waitFor(() => b.roomsLed().includes(rid));
    expect(b.metrics.render()).toMatch(/flowgate_controller_failover_floors_total 0/);
  });
});

describe("H5: a restored room's state version never goes backwards", () => {
  it("sv ≥ the checkpoint's wall time after a wipe + restore", async () => {
    const { rid } = await seed({ startInMs: 200, outflowPerMin: 1200 });
    const c = start("ctl-h5");
    await c.start();
    await waitFor(phaseIs(rid, "queue"));
    await enqueueMany(rid, 20);
    const cp = await waitFor(async () => {
      const r = await pool.query(
        `SELECT (extract(epoch from at)*1000)::bigint::text AS at_ms
           FROM room_checkpoint_latest WHERE room_id=$1 AND phase='queue' AND theta > 0`,
        [rid],
      );
      return r.rows[0] ?? null;
    });
    await deleteRoom(redis, rid);
    const restored = await waitFor(async () => {
      const s = await stateOf(rid);
      return s.phase === "paused" ? s : null;
    }, 6000);
    expect(Number(restored.sv)).toBeGreaterThanOrEqual(Number(cp.at_ms));
    // The outage counted as a pause (review H6).
    expect(Number(restored.pausedTotalMs)).toBeGreaterThan(0);
  });
});

describe("H11: outcomes are drained from the Redis stream to PostgreSQL", () => {
  it("redeem and cancel outcomes land in queue_item_outcome and the stream is trimmed", async () => {
    const { rid } = await seed({ startInMs: 200, outflowPerMin: 6000 });
    const c = start("ctl-h11");
    await c.start();
    await waitFor(phaseIs(rid, "queue"));
    const qids = await enqueueMany(rid, 3);
    await waitFor(
      async () =>
        Number((await stateOf(rid)).theta) > 0 && Number((await stateOf(rid)).admittedSeq) >= 3,
    );
    for (const qid of qids.slice(0, 2)) {
      const r = await redeem(redis, { rid, qid, validityMs: 60_000, maxRedirects: 3 });
      expect(r.ok).toBe(true);
    }
    const { cancel } = await import("@flowgate/redis-scripts");
    await cancel(redis, { rid, qid: qids[2] as string, reason: "cancelled" });
    const rows = await waitFor(async () => {
      const r = await pool.query(
        "SELECT qid, status FROM queue_item_outcome WHERE room_id=$1 ORDER BY status, qid",
        [rid],
      );
      return r.rows.length === 3 ? r.rows : null;
    });
    expect(rows.map((r) => r.status).sort()).toEqual(["cancelled", "redeemed", "redeemed"]);
    await waitFor(async () => (await redis.xlen(roomKeys(rid).outcomes)) === 0);
    expect(c.metrics.render()).toMatch(/flowgate_controller_outcomes_drained_total [3-9]/);
  });

  it("outcomes recorded while no controller leads survive and are drained by the next leader", async () => {
    const { rid } = await seed({ startInMs: 200, outflowPerMin: 6000 });
    const a = start("ctl-h11-a", { leaseTtlMs: 1000 });
    await a.start();
    await waitFor(phaseIs(rid, "queue"));
    const qids = await enqueueMany(rid, 1);
    await waitFor(async () => Number((await stateOf(rid)).admittedSeq) >= 1);
    await a.stop();
    await redeem(redis, { rid, qid: qids[0] as string, validityMs: 60_000, maxRedirects: 3 });
    expect(await redis.xlen(roomKeys(rid).outcomes)).toBe(1);
    await redis.del(roomKeys(rid).lease);
    const b = start("ctl-h11-b", { leaseTtlMs: 1000 });
    await b.start();
    await waitFor(async () => {
      const r = await pool.query("SELECT 1 FROM queue_item_outcome WHERE room_id=$1", [rid]);
      return r.rows.length === 1;
    });
    // Replaying the same stream entry is idempotent (re-insert after a failover).
    await redis.xadd(
      roomKeys(rid).outcomes,
      "*",
      "qid",
      qids[0] as string,
      "status",
      "redeemed",
      "redirects",
      "1",
      "at",
      String(Date.now()),
    );
    await waitFor(async () => (await redis.xlen(roomKeys(rid).outcomes)) === 0);
    const n = await pool.query(
      "SELECT count(*)::int AS n FROM queue_item_outcome WHERE room_id=$1",
      [rid],
    );
    expect(n.rows[0].n).toBe(1);
  });
});
