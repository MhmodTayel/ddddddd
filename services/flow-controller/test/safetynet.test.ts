import type { SafetyNetConfig } from "@flowgate/protocol";
import type { RedisPool } from "@flowgate/redis-pool";
import { enqueue, FIFO_BASE, inflowFlush, roomKeys } from "@flowgate/redis-scripts";
import type { Redis } from "ioredis";
import type pg from "pg";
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

/** A safety-net "minute" of 2 s: the inflow window and the unit of deactivateAfterMin. */
const MINUTE_MS = 2000;
const NET: SafetyNetConfig = {
  activatePerMin: 50,
  deactivatePerMin: 10,
  deactivateAfterMin: 1,
  timeoutPolicy: "open",
  timeoutSessionMin: 3,
  tryPassTimeoutMs: 500,
};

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

async function seed(net: SafetyNetConfig = NET) {
  const s = await seedRoom(redis, pool, { safetyNet: net, outflowPerMin: 6000 });
  rooms.push(s.rid);
  return s;
}
const start = (id: string, minuteMs = MINUTE_MS) => {
  const c = makeController(redisPool, pool, id, { safetyNetMinuteMs: minuteMs });
  controllers.push(c);
  return c;
};
const phase = (rid: string) => redis.hget(roomKeys(rid).state, "phase");
const inflow = (rid: string, n: number) => inflowFlush(redis, { rid, podId: "pod-t", count: n });

describe("safety-net rooms in the controller", () => {
  it("starts dormant, stays dormant below the threshold, activates at the threshold with FIFO keys", async () => {
    const { rid } = await seed();
    const c = start("ctl-sn-1");
    await c.start();
    await waitFor(async () => (await phase(rid)) === "dormant");
    await inflow(rid, 49);
    await sleep(900);
    expect(await phase(rid)).toBe("dormant");
    await inflow(rid, 1); // 50 in the window
    await waitFor(async () => (await phase(rid)) === "queue", 3000);
    const e = await enqueue(redis, {
      rid,
      qid: "q-first-0123456789ab",
      kRand: 1,
      tgt: "https://tazkarti.example/book",
      itemTtlMs: 60_000,
    });
    expect(e.ok && e.k).toBe(FIFO_BASE + 1);
    const m = c.metrics.render();
    expect(m).toContain(`flowgate_safetynet_active{rid="${rid}"} 1`);
    expect(m).toContain(`flowgate_safetynet_transitions_total{rid="${rid}",to="active"} 1`);
    expect(m).toMatch(new RegExp(`flowgate_safetynet_inflow\\{rid="${rid}"\\} \\d+`));
  });

  it("returns to dormant when the queue is empty and inflow stayed low for deactivateAfterMin", async () => {
    const { rid } = await seed();
    const c = start("ctl-sn-2");
    await c.start();
    await waitFor(async () => (await phase(rid)) === "dormant");
    await inflow(rid, 80);
    await waitFor(async () => (await phase(rid)) === "queue", 3000);
    // The 80 calls leave the 2 s window; then the streak (2 s) must elapse before dormant.
    const activatedAt = Date.now();
    await waitFor(async () => (await phase(rid)) === "dormant", 10_000);
    expect(Date.now() - activatedAt).toBeGreaterThanOrEqual(MINUTE_MS); // never instantly
    const m = c.metrics.render();
    expect(m).toContain(`flowgate_safetynet_active{rid="${rid}"} 0`);
    expect(m).toContain(`flowgate_safetynet_transitions_total{rid="${rid}",to="dormant"} 1`);
  });

  it("hysteresis: a waiting visitor or a traffic blip keeps the room active", async () => {
    const { rid } = await seed();
    const c = start("ctl-sn-3");
    await c.start();
    await inflow(rid, 80);
    await waitFor(async () => (await phase(rid)) === "queue", 3000);
    await enqueue(redis, {
      rid,
      qid: "q-wait-0123456789ab",
      kRand: 1,
      tgt: "https://tazkarti.example/book",
      itemTtlMs: 60_000,
    });
    // Waiting item: at 6000/min the controller drains it quickly; keep the blip going instead.
    for (let i = 0; i < 6; i++) {
      await inflow(rid, 20); // >= deactivatePerMin in every window
      await sleep(500);
      expect(await phase(rid)).toBe("queue");
    }
  });

  it("the low-inflow streak is persisted: a failover keeps counting instead of restarting", async () => {
    const minute = 6000;
    const { rid } = await seed({ ...NET, deactivateAfterMin: 1 });
    const a = start("ctl-sn-4a", minute);
    await a.start();
    await inflow(rid, 80);
    await waitFor(async () => (await phase(rid)) === "queue", 3000);
    const since = await waitFor(async () => {
      const v = Number((await redis.hget(roomKeys(rid).state, "snLowSince")) ?? 0);
      return v > 0 ? v : null;
    }, 12_000);
    await a.stop();
    await redis.del(roomKeys(rid).lease); // controller A died; B takes over immediately
    const b = start("ctl-sn-4b", minute);
    await b.start();
    await waitFor(() => b.roomsLed().includes(rid), 5000);
    expect(Number(await redis.hget(roomKeys(rid).state, "snLowSince"))).toBe(since);
    await waitFor(async () => (await phase(rid)) === "dormant", 12_000);
    const doneAt = Date.now();
    expect(doneAt - since).toBeGreaterThanOrEqual(minute);
    expect(doneAt - since).toBeLessThan(minute + 4000); // the streak was kept, not restarted
  });

  it("scheduled rooms are untouched: still created idle, no safety-net metrics", async () => {
    const s = await seedRoom(redis, pool, { startInMs: 60_000 });
    rooms.push(s.rid);
    const c = start("ctl-sn-5");
    await c.start();
    await waitFor(async () => (await redis.exists(roomKeys(s.rid).state)) === 1);
    expect(["idle", "pre"]).toContain(await phase(s.rid));
    expect(c.metrics.render()).not.toContain(`flowgate_safetynet_active{rid="${s.rid}"}`);
  });
});
