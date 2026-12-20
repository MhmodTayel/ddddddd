import { randomUUID } from "node:crypto";
import { b64uDecodeString, type DynamicOutflowConfig, FIFO_BASE } from "@flowgate/protocol";
import type { RedisPool } from "@flowgate/redis-pool";
import { CONFIG_CHANNEL, enqueue, itemKey, roomKeys } from "@flowgate/redis-scripts";
import type { Redis } from "ioredis";
import type pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { archiveRoomItems } from "../src/archive.ts";
import type { Controller } from "../src/controller.ts";
import { aimdStep, HealthCache } from "../src/dynamicOutflow.ts";
import { eventId } from "../src/events.ts";
import { computeHorizon, etaSeconds, resumeUrl } from "../src/notify.ts";
import { closeMinute, percentile } from "../src/stats.ts";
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
const backends: string[] = [];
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
  await pool.query("DELETE FROM backend_health WHERE backend = ANY($1)", [backends]);
  await redisPool.quit();
  await pool.end();
});

const seed = async (o: Parameters<typeof seedRoom>[2] = {}) => {
  const s = await seedRoom(redis, pool, o);
  rooms.push(s.rid);
  return s;
};
const start = (id: string, over: Parameters<typeof makeController>[3] = {}) => {
  const c = makeController(redisPool, pool, id, over);
  controllers.push(c);
  return c;
};
const state = (rid: string) => redis.hgetall(roomKeys(rid).state);
const phaseOf = async (rid: string) => (await state(rid)).phase ?? "";
interface OutboxPayload {
  id: string;
  type: string;
  at: string;
  data: {
    from?: string | null;
    to?: string;
    tazkartiEventId?: string | null;
    userId?: string;
    kind?: string;
    etaSec?: number;
    resumeUrl?: string;
    enqueued?: number;
  };
}
const outbox = async (rid: string, routingKey: string) =>
  (
    await pool.query<{ id: string; payload: OutboxPayload }>(
      `SELECT id, payload FROM event_outbox
        WHERE routing_key = $2 AND payload->'data'->>'roomId' = $1 ORDER BY payload->>'at', id`,
      [rid, routingKey],
    )
  ).rows;
const command = (rid: string, cmd: string) =>
  redis.rpush(roomKeys(rid).cmds, JSON.stringify({ cmd, by: "test", at: Date.now() }));
const newBackend = () => {
  const b = `be-${randomUUID().slice(0, 8)}`;
  backends.push(b);
  return b;
};
const setHealth = (backend: string, p95Ms: number, errorRate: number, ageSec = 0) =>
  pool.query(
    `INSERT INTO backend_health (backend, p95_ms, error_rate, window_sec, at)
     VALUES ($1,$2,$3,15, now() - make_interval(secs => $4))
     ON CONFLICT (backend) DO UPDATE SET p95_ms=$2, error_rate=$3, at=now() - make_interval(secs => $4)`,
    [backend, p95Ms, errorRate, ageSec],
  );
const dynCfg = (
  backend: string,
  over: Partial<DynamicOutflowConfig> = {},
): DynamicOutflowConfig => ({
  backend,
  minPerMin: 60,
  maxPerMin: 600,
  increasePct: 50,
  decreaseFactor: 0.5,
  stepSec: 1,
  sloP95Ms: 800,
  sloErrorRate: 0.01,
  staleAfterSec: 30,
  ...over,
});
const dyn = async (rid: string) => Number((await state(rid)).dynOutflow ?? "NaN");
const publishConfig = async (rid: string, patch: Record<string, unknown>) => {
  const k = roomKeys(rid).config;
  const cfg = { ...JSON.parse((await redis.get(k)) as string), ...patch };
  await redis.set(k, JSON.stringify(cfg));
  await redis.publish(CONFIG_CHANNEL, rid);
};
const enq = async (rid: string, qid: string, kRand: number) => {
  const r = await enqueue(redis, {
    rid,
    qid,
    kRand,
    tgt: "https://tazkarti.example/",
    itemTtlMs: 600_000,
  });
  expect(r.ok).toBe(true);
  return r.ok ? r.k : 0;
};

// ---------------------------------------------------------------------------------------------
describe("pure pieces", () => {
  const d = dynCfg("b");
  it("AIMD: healthy ×(1+p), breach ×factor, clamped, stale holds", () => {
    const fresh = { p95Ms: 100, errorRate: 0, ageSec: 1 };
    expect(aimdStep(100, d, fresh)).toEqual({ value: 150, action: "increase" });
    expect(aimdStep(500, d, fresh)).toEqual({ value: 600, action: "increase" });
    expect(aimdStep(600, d, fresh)).toEqual({ value: 600, action: "hold" });
    expect(aimdStep(200, d, { ...fresh, p95Ms: 801 })).toEqual({ value: 100, action: "decrease" });
    expect(aimdStep(200, d, { ...fresh, errorRate: 0.02 }).value).toBe(100);
    expect(aimdStep(80, d, { ...fresh, p95Ms: 5000 }).value).toBe(60); // floor
    expect(aimdStep(200, d, { ...fresh, ageSec: 31 })).toEqual({ value: 200, action: "stale" });
    expect(aimdStep(200, d, null)).toEqual({ value: 200, action: "stale" });
    expect(aimdStep(9999, d, null).value).toBe(600); // clamped even when holding
  });

  it("horizon: cohort rank while intact, quantile when not, FIFO base + n afterwards", async () => {
    const base = {
      theta: 10,
      cohortN: 100,
      admittedCohort: 20,
      admittedSeq: 0,
      raw: {},
    } as never;
    // 60/min, lead 30 s → n = 30 positions ahead → rank 50 → the score at 0-based rank 49
    expect(await computeHorizon(base, 60, 30, async (r) => 1000 + r)).toBe(1049);
    const lost = { ...(base as object), raw: { cohortQuantile: "1" } } as never;
    expect(await computeHorizon(lost, 60, 30, async () => 1)).toBe(
      Math.floor((50 / 100) * FIFO_BASE),
    );
    // lead reaches past the cohort: 100 positions → 80 cohort + 20 FIFO
    const fifo = { ...(base as object), admittedSeq: 7 } as never;
    expect(await computeHorizon(fifo, 60, 100, async () => 1)).toBe(FIFO_BASE + 7 + 20);
    // lead 0 → θ
    expect(await computeHorizon(base, 60, 0, async () => 1)).toBe(10);
    // pure FIFO room
    const f2 = {
      theta: FIFO_BASE + 5,
      cohortN: 0,
      admittedCohort: 0,
      admittedSeq: 5,
      raw: {},
    } as never;
    expect(await computeHorizon(f2, 120, 30, async () => 1)).toBe(FIFO_BASE + 5 + 60);
  });

  it("eta and resume URL", () => {
    const s = { theta: 5, cohortN: 100, admittedCohort: 20, admittedSeq: 3 } as never;
    expect(etaSeconds(s, 5, 60, null)).toBe(0);
    expect(etaSeconds(s, 6, 0, null)).toBe(0);
    expect(etaSeconds(s, FIFO_BASE + 10, 60, null)).toBe((80 + 7) * 1); // 87 positions at 1/s
    expect(etaSeconds(s, 100, 60, 29)).toBe(10); // rank 29 → 10 more advances
    expect(resumeUrl("https://q.example/", "r1")).toBe("https://q.example/r/r1");
    expect(resumeUrl("https://q.example/room?rid={rid}", "a b")).toBe(
      "https://q.example/room?rid=a%20b",
    );
  });

  it("event ids are deterministic UUIDs; percentile; health cache is one query per ttl for all rooms", async () => {
    expect(eventId("a")).toBe(eventId("a"));
    expect(eventId("a")).not.toBe(eventId("b"));
    expect(eventId("a")).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(percentile([], 0.5)).toBeNull();
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.5)).toBe(5);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.95)).toBe(10);

    let mono = 0;
    let queries = 0;
    const fake = {
      query: async () => {
        queries++;
        return { rows: [{ backend: "x", p95_ms: 10, error_rate: 0, age_sec: "2" }] };
      },
    };
    const hc = new HealthCache(fake as never, { warn() {} } as never, 5000, () => mono);
    expect(hc.peek("x")).toBeNull(); // never waits for PostgreSQL
    await hc.refresh();
    for (let i = 0; i < 20; i++) {
      hc.peek("x");
      hc.peek("y");
    }
    expect(queries).toBe(1);
    mono = 3000;
    expect(hc.peek("x")?.ageSec).toBeCloseTo(5, 1); // age keeps growing without a query
    mono = 5001;
    hc.peek("x");
    await hc.refresh();
    expect(queries).toBe(2);
  });
});

// ---------------------------------------------------------------------------------------------
describe("dynamic outflow (AIMD)", () => {
  it("steps with health, holds when stale, persists across leader change, follows operator PUT /outflow", async () => {
    const backend = newBackend();
    const { rid } = await seed({
      outflowPerMin: 100,
      tickMs: 250,
      startInMs: 100,
      dynamicOutflow: dynCfg(backend),
    });
    await setHealth(backend, 100, 0);
    const c1 = start("dyn-1", { healthTtlMs: 100 });
    await c1.start();
    // healthy: 100 → 150 → 225 → 337.5 → 506.25 → 600 (max)
    await waitFor(async () => (await dyn(rid)) === 600, 12_000);
    expect(c1.metrics.render()).toMatch(
      new RegExp(`flowgate_dynamic_outflow_per_min\\{rid="${rid}"\\} 600`),
    );
    expect(c1.metrics.render()).toMatch(
      new RegExp(`flowgate_dynamic_outflow_stale\\{rid="${rid}"\\} 0`),
    );
    // the effective value is what /state reports and what the bucket refills at
    const doc = JSON.parse(
      b64uDecodeString(
        ((await redis.get(roomKeys(rid).stateJws)) as string).split(".")[1] as string,
      ),
    );
    expect(doc.rateTargetPerMin).toBe(600);
    expect(Number(await redis.hget(roomKeys(rid).bucket, "ratePerMs"))).toBeCloseTo(
      600 / 60_000,
      9,
    );

    // breach: ×0.5 each step down to the floor 60
    await setHealth(backend, 5000, 0.2);
    const low = await waitFor(async () => {
      const v = await dyn(rid);
      return v < 600 ? v : null;
    }, 8000);
    expect(low).toBeLessThan(600);
    await waitFor(async () => (await dyn(rid)) === 60, 12_000);

    // stale health: hold (and flag it), even though the last sample was "healthy"
    await setHealth(backend, 100, 0, 300);
    await sleep(1500);
    expect(await dyn(rid)).toBe(60);
    await waitFor(() =>
      new RegExp(`flowgate_dynamic_outflow_stale\\{rid="${rid}"\\} 1`).test(c1.metrics.render()),
    );

    // leader change: the new leader reads dynOutflow back instead of restarting from outflowPerMin (100)
    await setHealth(backend, 5000, 0.2, 300); // keep stale so nothing moves
    await publishConfig(rid, { dynamicOutflow: dynCfg(backend, { minPerMin: 30 }) });
    await sleep(300);
    await c1.stop();
    const c2 = start("dyn-2", { healthTtlMs: 100 });
    await c2.start();
    await waitFor(() => c2.roomsLed().includes(rid), 10_000);
    await sleep(600);
    expect(await dyn(rid)).toBe(60);

    // operator PUT /outflow: the new published value is clamped and becomes the AIMD start
    await publishConfig(rid, { outflowPerMin: 200 });
    await waitFor(async () => (await dyn(rid)) === 200, 8000);
    await publishConfig(rid, { outflowPerMin: 5000 });
    await waitFor(async () => (await dyn(rid)) === 600, 8000);
    await publishConfig(rid, { outflowPerMin: 10 });
    await waitFor(async () => (await dyn(rid)) === 30, 8000); // clamped to the (new) min
  }, 90_000);

  it("an outflowPerMin edit made while no controller leads restarts AIMD on takeover (#126)", async () => {
    const backend = newBackend();
    const { rid } = await seed({
      outflowPerMin: 100,
      tickMs: 250,
      startInMs: 100,
      dynamicOutflow: dynCfg(backend),
    });
    await setHealth(backend, 5000, 0.2, 300); // stale: AIMD holds
    const c1 = start("dyn-base-1", { healthTtlMs: 100 });
    await c1.start();
    await waitFor(async () => (await state(rid)).dynOutflowBase === "100", 8000);
    expect(await dyn(rid)).toBe(100);
    await c1.stop();
    // edit the published config with nobody leading (no pub/sub message reaches a controller)
    const k = roomKeys(rid).config;
    const cfg = { ...JSON.parse((await redis.get(k)) as string), outflowPerMin: 300 };
    await redis.set(k, JSON.stringify(cfg));
    const c2 = start("dyn-base-2", { healthTtlMs: 100 });
    await c2.start();
    await waitFor(() => c2.roomsLed().includes(rid), 10_000);
    await waitFor(async () => (await dyn(rid)) === 300, 8000);
    expect((await state(rid)).dynOutflowBase).toBe("300");
  }, 60_000);

  it("a room without dynamicOutflow never writes dynOutflow and reports the configured rate", async () => {
    const { rid } = await seed({ outflowPerMin: 123, tickMs: 250, startInMs: 100 });
    const c = start("dyn-off");
    await c.start();
    await waitFor(async () => (await state(rid)).updatedAt);
    expect((await state(rid)).dynOutflow).toBeUndefined();
    expect(c.metrics.render()).not.toContain(`flowgate_dynamic_outflow_per_min{rid="${rid}"}`);
  });
});

// ---------------------------------------------------------------------------------------------
describe("domain events: room.phase_changed", () => {
  it("one row per transition, with tazkartiEventId, and none duplicated by a leader change", async () => {
    const { rid } = await seed({
      tickMs: 250,
      startInMs: 600,
      outflowPerMin: 600,
      tazkartiEventId: "ev-77",
    });
    const c1 = start("ph-1");
    await c1.start();
    await waitFor(async () => (await phaseOf(rid)) === "queue");
    await command(rid, "pause");
    await waitFor(async () => (await phaseOf(rid)) === "paused");
    await command(rid, "resume");
    await waitFor(async () => (await phaseOf(rid)) === "queue");
    await sleep(400);
    const seq = async () =>
      (await outbox(rid, "flowgate.room.phase_changed")).map(
        (r) => `${r.payload.data.from}>${r.payload.data.to}`,
      );
    const before = await seq();
    expect(before[0]).toMatch(/^null>(idle|pre)$/); // idle→pre can happen inside the first tick
    expect(before.slice(-3)).toEqual(["pre>queue", "queue>paused", "paused>queue"]);
    expect(new Set(before.map((x, i) => `${x}#${i}`)).size).toBe(before.length);
    const rows = await outbox(rid, "flowgate.room.phase_changed");
    expect(rows.every((r) => r.payload.data.tazkartiEventId === "ev-77")).toBe(true);
    expect(
      rows.every((r) => r.id === r.payload.id && r.payload.type === "flowgate.room.phase_changed"),
    ).toBe(true);

    // takeover by another replica: nothing is announced again for the phase it finds
    await c1.stop();
    const c2 = start("ph-2");
    await c2.start();
    await waitFor(() => c2.roomsLed().includes(rid), 10_000);
    await sleep(800);
    expect(await seq()).toEqual(before);
    // and its own transitions are announced once
    await command(rid, "post");
    await waitFor(async () => (await seq()).length === before.length + 1);
    expect((await seq()).at(-1)).toBe("queue>post");
  }, 40_000);
});

// ---------------------------------------------------------------------------------------------
describe("visitor notifications", () => {
  async function optedInRoom(leadSec: number, outflowPerMin: number, n: number) {
    const { rid } = await seed({
      tickMs: 250,
      startInMs: 1500,
      outflowPerMin,
      tazkartiEventId: "ev-n",
      notify: { enabled: true, leadSec },
    });
    const c = start(`nt-${leadSec}`, { queuePageUrl: "https://q.example" });
    await c.start();
    await waitFor(async () => ["pre", "queue"].includes(await phaseOf(rid)));
    const ks: Record<string, number> = {};
    for (let i = 0; i < n; i++) {
      const qid = `q${i}`;
      ks[qid] = await enq(rid, qid, (i + 1) * 1_000_000);
      await redis.hset(itemKey(rid, qid), "uid", `user-${i}`);
      await redis.zadd(roomKeys(rid).notify, ks[qid], qid);
    }
    // one more visitor without an opt-in is never notified
    await enq(rid, "silent", 5_000_000_000);
    return { rid, ks };
  }

  it("leadSec 0: notified exactly once, when eligible (etaSec 0)", async () => {
    const { rid } = await optedInRoom(0, 300, 6); // 5/s
    const rows = await waitFor(async () => {
      const r = await outbox(rid, "flowgate.visitor.notify");
      return r.length === 6 ? r : null;
    }, 15_000);
    await sleep(1500);
    expect((await outbox(rid, "flowgate.visitor.notify")).length).toBe(6);
    for (const r of rows) {
      expect(r.payload.type).toBe("flowgate.visitor.notify");
      expect(r.payload.data).toMatchObject({
        roomId: rid,
        tazkartiEventId: "ev-n",
        kind: "eligible",
        etaSec: 0,
        resumeUrl: `https://q.example/r/${rid}`,
      });
    }
    expect(new Set(rows.map((r) => r.payload.data.userId)).size).toBe(6);
    expect(await redis.zcard(roomKeys(rid).notify)).toBe(0);
  }, 40_000);

  it("leadSec > 0: turn_near with an ETA before θ reaches the visitor", async () => {
    const { rid } = await optedInRoom(2, 60, 5); // 1/s, 2 s lead → 2 positions ahead
    const rows = await waitFor(async () => {
      const r = await outbox(rid, "flowgate.visitor.notify");
      return r.length === 5 ? r : null;
    }, 25_000);
    const byUser = new Map(rows.map((r) => [r.payload.data.userId, r.payload.data]));
    const first = byUser.get("user-0") as OutboxPayload["data"];
    expect(first.kind).toBe("turn_near");
    expect(first.etaSec).toBeGreaterThan(0);
    expect(first.etaSec).toBeLessThanOrEqual(3);
    // the last visitor is notified while still ≥ 1 position away from eligibility
    const kinds = rows.map((r) => r.payload.data.kind);
    expect(kinds.filter((k) => k === "turn_near").length).toBeGreaterThanOrEqual(3);
  }, 40_000);
});

// ---------------------------------------------------------------------------------------------
describe("per-minute stats (F17)", () => {
  it("closeMinute: counts from outcomes, UPSERT is idempotent, enqueued continues from earlier rows", async () => {
    const { rid } = await seed({});
    await redis.hset(roomKeys(rid).state, "phase", "queue");
    const M = Date.UTC(2031, 0, 1, 10, 0, 0);
    const at = (min: number, sec: number) => new Date(M + min * 60_000 + sec * 1000).toISOString();
    const items = ["a", "b", "c"];
    for (const [i, q] of items.entries()) {
      await redis.hset(
        itemKey(rid, q),
        "k",
        String(FIFO_BASE + i + 1),
        "enqAt",
        String(M - (i + 1) * 10_000),
      );
    }
    const out = (qid: string, status: string, ts: string) =>
      pool.query(
        "INSERT INTO queue_item_outcome (room_id, qid, status, redirects, at) VALUES ($1,$2,$3,1,$4)",
        [rid, qid, status, ts],
      );
    await out("a", "redeemed", at(0, 5)); // wait 10 + 5 = 15 s
    await out("b", "redeemed", at(0, 30)); // wait 20 + 30 = 50 s
    await out("c", "cancelled", at(0, 40));
    await out("x", "completed", at(1, 1)); // next minute
    const base = {
      pool,
      redis,
      rid,
      gauges: {
        queueSize: 42,
        theta: 777,
        outflowTargetPerMin: 300,
        outflowEffectivePerMin: 281.5,
      },
    };
    const e0 = await closeMinute({ ...base, minuteMs: M, totalEnqueued: 130 });
    expect(e0?.envelope.data).toMatchObject({
      roomId: rid,
      enqueued: 130, // first row: the room's whole history
      redeemed: 2,
      cancelled: 1,
      completed: 0,
      queueSize: 42,
      theta: 777,
      waitP50Sec: 15,
      waitP95Sec: 50,
    });
    const e1 = await closeMinute({ ...base, minuteMs: M + 60_000, totalEnqueued: 175 });
    expect(e1?.envelope.data).toMatchObject({
      enqueued: 45,
      redeemed: 0,
      completed: 1,
      waitP50Sec: null,
      waitP95Sec: null,
    });
    // a new leader re-closing minute 0 (or 1) rewrites the same rows with the same numbers
    await closeMinute({ ...base, minuteMs: M, totalEnqueued: 130 });
    await closeMinute({ ...base, minuteMs: M + 60_000, totalEnqueued: 175 });
    const rows = await pool.query(
      "SELECT minute, enqueued, redeemed, cancelled, completed, queue_size, theta, outflow_target, outflow_eff, wait_p50_s, wait_p95_s FROM room_stats_minute WHERE room_id=$1 ORDER BY minute",
      [rid],
    );
    expect(rows.rowCount).toBe(2);
    expect(rows.rows[0]).toMatchObject({
      enqueued: 130,
      redeemed: 2,
      cancelled: 1,
      queue_size: 42,
      outflow_target: 300,
      outflow_eff: 281.5,
      wait_p50_s: 15,
      wait_p95_s: 50,
    });
    expect(String(rows.rows[0].theta)).toBe("777");
    expect(rows.rows[1]).toMatchObject({ enqueued: 45, completed: 1, wait_p50_s: null });
    expect(e0?.envelope.id).toBe(
      (await closeMinute({ ...base, minuteMs: M, totalEnqueued: 130 }))?.envelope.id,
    );
    // idle minutes write nothing
    expect(
      await closeMinute({
        ...base,
        gauges: { ...base.gauges, queueSize: 0 },
        minuteMs: M + 3_600_000,
        totalEnqueued: 175,
      }),
    ).toBeNull();
  });

  it("the leader writes rows and outbox events as minutes close, and a takeover does not double count", async () => {
    const { rid } = await seed({ tickMs: 250, startInMs: 300, outflowPerMin: 60 });
    const c1 = start("st-1", { statsMinuteMs: 1000 });
    await c1.start();
    await waitFor(async () => ["pre", "queue"].includes(await phaseOf(rid)));
    for (let i = 0; i < 4; i++) await enq(rid, `s${i}`, (i + 1) * 1000);
    await waitFor(async () => {
      const r = await pool.query(
        "SELECT sum(enqueued)::int AS n FROM room_stats_minute WHERE room_id=$1",
        [rid],
      );
      return r.rows[0].n === 4;
    }, 15_000);
    await c1.stop();
    const c2 = start("st-2", { statsMinuteMs: 1000 });
    await c2.start();
    await waitFor(() => c2.roomsLed().includes(rid), 10_000);
    await enq(rid, "s4", 9999);
    await waitFor(async () => {
      const r = await pool.query(
        "SELECT sum(enqueued)::int AS n FROM room_stats_minute WHERE room_id=$1",
        [rid],
      );
      return r.rows[0].n === 5;
    }, 15_000);
    await sleep(2500);
    const r = await pool.query(
      "SELECT sum(enqueued)::int AS n FROM room_stats_minute WHERE room_id=$1",
      [rid],
    );
    expect(r.rows[0].n).toBe(5);
    const ev = await outbox(rid, "flowgate.room.stats.minute");
    expect(ev.length).toBeGreaterThan(0);
    expect(ev.reduce((a, e) => a + (e.payload.data.enqueued ?? 0), 0)).toBeLessThanOrEqual(5);
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------
describe("archive on end", () => {
  it("archives the items of a room after its grace period in post, once", async () => {
    const { rid } = await seed({ tickMs: 250, startInMs: 300, outflowPerMin: 600 });
    const c = start("ar-1", { archiveAfterMs: 1200 });
    await c.start();
    await waitFor(async () => ["pre", "queue"].includes(await phaseOf(rid)));
    const n = 7;
    for (let i = 0; i < n; i++) {
      await enq(rid, `a${i}`, (i + 1) * 1000);
      if (i === 0) await redis.hset(itemKey(rid, "a0"), "idh", "idhash", "iph", "iphash");
    }
    await pool.query(
      "INSERT INTO queue_item_outcome (room_id, qid, status, redirects, at) VALUES ($1,'a0','redeemed',1,now())",
      [rid],
    );
    await sleep(300);
    expect(
      (await pool.query("SELECT 1 FROM queue_item_archive WHERE room_id=$1", [rid])).rowCount,
    ).toBe(0);
    await command(rid, "post");
    await waitFor(async () => (await phaseOf(rid)) === "post");
    await waitFor(async () => (await state(rid)).archivedAt, 15_000);
    const rows = await pool.query(
      "SELECT qid, k::text AS k, status, redirects, idh, iph, redeemed_at, enq_at FROM queue_item_archive WHERE room_id=$1 ORDER BY qid",
      [rid],
    );
    expect(rows.rowCount).toBe(n);
    expect(rows.rows[0]).toMatchObject({
      qid: "a0",
      k: "1000",
      status: "waiting",
      idh: "idhash",
      iph: "iphash",
    });
    expect(rows.rows[0].redeemed_at).not.toBeNull();
    expect(rows.rows[1].redeemed_at).toBeNull();
    expect(rows.rows[1].idh).toBeNull();
    // idempotent: a second pass (e.g. after a leader change) inserts nothing new
    expect(await archiveRoomItems(pool, redis, rid)).toBe(n);
    expect(
      (await pool.query("SELECT 1 FROM queue_item_archive WHERE room_id=$1", [rid])).rowCount,
    ).toBe(n);
  }, 40_000);
});
