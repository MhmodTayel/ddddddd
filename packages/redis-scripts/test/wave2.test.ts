import { afterAll, describe, expect, it } from "vitest";
import { acquireLease, publishState, roomKeys, tick } from "../src/index.ts";
import { connect, deleteRoom, doTick, enq, setupRoom, sleep } from "./helpers.ts";

const redis = connect();
const rids: string[] = [];

afterAll(async () => {
  for (const rid of rids) await deleteRoom(redis, rid);
  redis.disconnect();
});

async function nowMs(): Promise<number> {
  const [s, us] = await redis.time();
  return Number(s) * 1000 + Math.floor(Number(us) / 1000);
}

async function autoTick(
  c: Awaited<ReturnType<typeof setupRoom>>,
  auto: { pre?: number | null; t0?: number | null; end?: number | null },
  advanceN = 0,
) {
  return tick(redis, {
    rid: c.rid,
    controllerId: c.cid,
    epoch: c.epoch,
    advanceN,
    refillTokens: 0,
    bucketCap: 100,
    ratePerMs: 0.01,
    maxLogEntries: 100,
    autoPreAtMs: auto.pre,
    autoT0AtMs: auto.t0,
    autoEndAtMs: auto.end,
  });
}

async function room(phase: "idle" | "pre" | "queue") {
  const c = await setupRoom(redis, phase);
  rids.push(c.rid);
  return c;
}

describe("tick wave 2: automatic schedule", () => {
  it("does nothing before the scheduled times and increments sv each tick", async () => {
    const c = await room("idle");
    const t = await nowMs();
    const a = await autoTick(c, { pre: t + 60_000, t0: t + 120_000, end: t + 180_000 });
    const b = await autoTick(c, { pre: t + 60_000, t0: t + 120_000, end: t + 180_000 });
    if (!a.ok || !b.ok) throw new Error("tick failed");
    expect(a.state.phase).toBe("idle");
    expect(b.state.sv).toBe(a.state.sv + 1);
  });

  it("idle -> pre when the pre time is due", async () => {
    const c = await room("idle");
    const t = await nowMs();
    const r = await autoTick(c, { pre: t - 1, t0: t + 60_000 });
    expect(r.ok && r.state.phase).toBe("pre");
  });

  it("T0 happens automatically at the scheduled time, freezing cohortN", async () => {
    const c = await room("pre");
    await enq(c);
    await enq(c);
    const t = await nowMs();
    const before = await autoTick(c, { t0: t + 400 });
    expect(before.ok && before.state.phase).toBe("pre");
    await sleep(500);
    const r = await autoTick(c, { t0: t + 400 });
    if (!r.ok) throw new Error("tick failed");
    expect(r.state.phase).toBe("queue");
    expect(r.state.cohortN).toBe(2);
    expect(r.state.t0At).toBeGreaterThanOrEqual(t + 400);
  });

  it("idle -> queue in one tick when pre and T0 are both due", async () => {
    const c = await room("idle");
    const t = await nowMs();
    const r = await autoTick(c, { pre: t - 2000, t0: t - 1000 });
    expect(r.ok && r.state.phase).toBe("queue");
  });

  it("automatic end moves any non-post phase to post", async () => {
    const c = await room("queue");
    const t = await nowMs();
    const r = await autoTick(c, { end: t - 1 });
    expect(r.ok && r.state.phase).toBe("post");
    const again = await autoTick(c, { end: t - 1 });
    expect(again.ok && again.state.phase).toBe("post");
  });

  it("an operator command suppresses the automatic transition for that tick", async () => {
    const c = await room("pre");
    const t = await nowMs();
    const r = await tick(redis, {
      rid: c.rid,
      controllerId: c.cid,
      epoch: c.epoch,
      advanceN: 0,
      refillTokens: 0,
      bucketCap: 10,
      ratePerMs: 0.01,
      maxLogEntries: 10,
      phaseCmd: "post",
      autoT0AtMs: t - 1,
    });
    expect(r.ok && r.state.phase).toBe("post");
  });

  it("legacy callers (no auto fields) are unaffected", async () => {
    const c = await room("pre");
    const r = await doTick(c);
    expect(r.ok && r.state.phase).toBe("pre");
  });
});

describe("publish-state", () => {
  it("writes the JWS with a TTL for the lease holder", async () => {
    const c = await room("pre");
    const r = await publishState(redis, {
      rid: c.rid,
      controllerId: c.cid,
      epoch: c.epoch,
      jws: "a.b.c",
      ttlMs: 5000,
    });
    expect(r.ok).toBe(true);
    const k = roomKeys(c.rid).stateJws;
    expect(await redis.get(k)).toBe("a.b.c");
    expect(await redis.pttl(k)).toBeGreaterThan(0);
  });

  it("rejects a fenced publisher (wrong holder or old epoch) and leaves the key untouched", async () => {
    const c = await room("pre");
    const k = roomKeys(c.rid).stateJws;
    const wrongHolder = await publishState(redis, {
      rid: c.rid,
      controllerId: "intruder",
      epoch: c.epoch,
      jws: "x",
      ttlMs: 5000,
    });
    expect(wrongHolder).toEqual({ ok: false, code: "FENCED" });
    const oldEpoch = await publishState(redis, {
      rid: c.rid,
      controllerId: c.cid,
      epoch: c.epoch + 1,
      jws: "x",
      ttlMs: 5000,
    });
    expect(oldEpoch.ok).toBe(false);
    expect(await redis.get(k)).toBeNull();
    // A new holder with a higher epoch takes over after the old lease is gone.
    await redis.del(roomKeys(c.rid).lease);
    const l = await acquireLease(redis, { rid: c.rid, controllerId: "n", epoch: 2, ttlMs: 5000 });
    expect(l.ok).toBe(true);
    const old = await publishState(redis, {
      rid: c.rid,
      controllerId: c.cid,
      epoch: c.epoch,
      jws: "stale",
      ttlMs: 5000,
    });
    expect(old.ok).toBe(false);
  });
});
