import { afterAll, describe, expect, it } from "vitest";
import { FIFO_BASE, inflowFlush, roomKeys, safetyNetTick, tryPass } from "../src/index.ts";
import { connect, deleteRoom, doTick, enq, setupRoom, sleep } from "./helpers.ts";

const redis = connect();
const rids: string[] = [];

afterAll(async () => {
  for (const rid of rids) await deleteRoom(redis, rid);
  redis.disconnect();
});

async function room(phase: "dormant" | "queue" | "paused" | "idle" | "post" = "dormant") {
  const c = await setupRoom(redis, phase);
  rids.push(c.rid);
  return c;
}

const sn = (
  c: Awaited<ReturnType<typeof room>>,
  o: { act?: number; deact?: number; after?: number } = {},
) =>
  safetyNetTick(redis, {
    rid: c.rid,
    controllerId: c.cid,
    epoch: c.epoch,
    activatePerMin: o.act ?? 100,
    deactivatePerMin: o.deact ?? 20,
    deactivateAfterMin: o.after ?? 2,
  });

describe("try-pass.lua", () => {
  it("dormant passes and writes nothing", async () => {
    const c = await room("dormant");
    const keysBefore = (await redis.keys(`flowgate:{${c.rid}}:*`)).sort();
    const r = await tryPass(redis, { rid: c.rid });
    expect(r).toEqual({ ok: true, decision: "pass", phase: "dormant" });
    expect(await redis.exists(roomKeys(c.rid).inflow)).toBe(0);
    expect((await redis.keys(`flowgate:{${c.rid}}:*`)).sort()).toEqual(keysBefore);
  });

  it("queue and paused queue; idle/post pass", async () => {
    for (const [phase, want] of [
      ["queue", "queue"],
      ["paused", "queue"],
      ["idle", "pass"],
      ["post", "pass"],
    ] as const) {
      const c = await room(phase);
      const r = await tryPass(redis, { rid: c.rid });
      expect(r.ok && r.decision).toBe(want);
    }
  });

  it("unknown room", async () => {
    const r = await tryPass(redis, { rid: "t-nope-nope" });
    expect(!r.ok && r.code).toBe("ROOM_NOT_FOUND");
  });
});

describe("inflow-flush.lua", () => {
  it("accumulates per pod per second and sets a backstop TTL", async () => {
    const c = await room();
    await inflowFlush(redis, { rid: c.rid, podId: "pod-a", count: 3 });
    await inflowFlush(redis, { rid: c.rid, podId: "pod-a", count: 4 });
    await inflowFlush(redis, { rid: c.rid, podId: "pod-b", count: 5 });
    const h = await redis.hgetall(roomKeys(c.rid).inflow);
    const total = Object.values(h).reduce((a, b) => a + Number(b), 0);
    expect(total).toBe(12);
    expect(Object.keys(h).every((f) => /^pod-[ab]:\d+$/.test(f))).toBe(true);
    expect(await redis.ttl(roomKeys(c.rid).inflow)).toBeGreaterThan(0);
  });
});

describe("safetynet.lua", () => {
  it("below the threshold stays dormant, reports inflow", async () => {
    const c = await room();
    await inflowFlush(redis, { rid: c.rid, podId: "p", count: 99 });
    const r = await sn(c);
    expect(r).toMatchObject({ ok: true, transition: "", inflow: 99, phase: "dormant" });
  });

  it("activates at the threshold (sums pods) and FIFO keys start immediately", async () => {
    const c = await room();
    await inflowFlush(redis, { rid: c.rid, podId: "p1", count: 60 });
    await inflowFlush(redis, { rid: c.rid, podId: "p2", count: 40 });
    const r = await sn(c);
    expect(r).toMatchObject({ ok: true, transition: "activated", inflow: 100, phase: "queue" });
    const e = await enq(c);
    expect(e.r.ok).toBe(true);
    if (e.r.ok) expect(e.r.k).toBe(FIFO_BASE + 1);
  });

  it("ignores fields outside the window and removes stale ones", async () => {
    const c = await room();
    const nowSec = Number((await redis.time())[0]);
    const k = roomKeys(c.rid).inflow;
    await redis.hset(
      k,
      `old:${nowSec - 61}`,
      "500",
      `ancient:${nowSec - 500}`,
      "500",
      `new:${nowSec}`,
      "7",
    );
    const r = await sn(c);
    expect(r).toMatchObject({ ok: true, inflow: 7, transition: "" });
    const left = await redis.hkeys(k);
    expect(left.sort()).toEqual([`new:${nowSec}`, `old:${nowSec - 61}`].sort());
  });

  it("deactivates only after an empty queue stays quiet for deactivateAfterMin (hysteresis persisted)", async () => {
    const c = await room("queue");
    const key = roomKeys(c.rid).state;
    // empty queue + quiet: starts the streak
    const a = await sn(c);
    expect(a).toMatchObject({ ok: true, transition: "", phase: "queue" });
    if (!a.ok) throw new Error();
    expect(a.lowSince).toBeGreaterThan(0);
    expect(Number(await redis.hget(key, "snLowSince"))).toBe(a.lowSince);
    // 1 minute later: still not enough
    await redis.hset(key, "snLowSince", String(a.lowSince - 60_000));
    expect(await sn(c)).toMatchObject({ transition: "", phase: "queue" });
    // 2 minutes: dormant
    await redis.hset(key, "snLowSince", String(a.lowSince - 120_000));
    expect(await sn(c)).toMatchObject({ transition: "deactivated", phase: "dormant" });
    expect(await redis.hget(key, "phase")).toBe("dormant");
    expect(await redis.hget(key, "snLowSince")).toBe("0");
  });

  it("a traffic blip or a waiting visitor resets the streak", async () => {
    const c = await room("queue");
    const key = roomKeys(c.rid).state;
    const a = await sn(c);
    if (!a.ok) throw new Error();
    await redis.hset(key, "snLowSince", String(a.lowSince - 600_000));
    await inflowFlush(redis, { rid: c.rid, podId: "p", count: 50 }); // >= deactivatePerMin(20)
    expect(await sn(c)).toMatchObject({ transition: "", phase: "queue", lowSince: 0 });
    await redis.del(roomKeys(c.rid).inflow);
    // queue not empty: waiting visitor
    await enq(c);
    expect(await sn(c)).toMatchObject({ transition: "", phase: "queue", lowSince: 0 });
    // drain it, then the streak restarts from zero (not from the old value)
    await doTick(c, { advanceN: 5 });
    const b = await sn(c);
    expect(b).toMatchObject({ transition: "", phase: "queue" });
    expect(b.ok && b.lowSince).toBeGreaterThan(0);
  });

  it("paused/idle/post are left alone", async () => {
    for (const p of ["paused", "idle", "post"] as const) {
      const c = await room(p);
      await inflowFlush(redis, { rid: c.rid, podId: "p", count: 1000 });
      expect(await sn(c)).toMatchObject({ transition: "", phase: p });
    }
  });

  it("is fenced", async () => {
    const c = await room();
    const r = await safetyNetTick(redis, {
      rid: c.rid,
      controllerId: "someone-else",
      epoch: 9,
      activatePerMin: 1,
      deactivatePerMin: 0,
      deactivateAfterMin: 1,
    });
    expect(!r.ok && r.code).toBe("FENCED");
  });

  it("room missing", async () => {
    const c = await room();
    await redis.del(roomKeys(c.rid).state);
    const r = await sn(c);
    expect(!r.ok && r.code).toBe("ROOM_NOT_FOUND");
    await sleep(1);
  });
});
