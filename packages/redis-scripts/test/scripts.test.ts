import { FIFO_BASE } from "@flowgate/protocol";
import type { Redis } from "ioredis";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  acquireLease,
  cancel,
  consume,
  deleteRoom,
  enqueue,
  itemKey,
  powKey,
  rank,
  redeem,
  restore,
  roomKeys,
  tick,
} from "../src/index.ts";
import {
  type Ctx,
  connect,
  doTick,
  enq,
  kRand,
  newQid,
  newRid,
  setupRoom,
  sleep,
} from "./helpers.ts";

let redis: Redis;
const rooms: string[] = [];
const room = async (...a: Parameters<typeof setupRoom> extends [Redis, ...infer R] ? R : never) => {
  const c = await setupRoom(redis, ...a);
  rooms.push(c.rid);
  return c;
};
const redeemOf = (
  c: Ctx,
  qid: string,
  o: { validityMs?: number; maxRedirects?: number; ticketK?: number } = {},
) =>
  redeem(redis, {
    rid: c.rid,
    qid,
    ticketK: o.ticketK,
    validityMs: o.validityMs ?? 60_000,
    maxRedirects: o.maxRedirects ?? 5,
  });

beforeAll(() => {
  redis = connect();
});
afterEach(async () => {
  for (const r of rooms.splice(0)) await deleteRoom(redis, r);
});
afterAll(async () => {
  redis.disconnect();
});

describe("enqueue", () => {
  it("pre phase uses a random cohort key and records it in the cohort set", async () => {
    const c = await room("pre");
    const { qid, r } = await enq(c);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.ph).toBe("pre");
    expect(r.k).toBeLessThan(FIFO_BASE);
    expect(Number(await redis.zscore(roomKeys(c.rid).cohort, qid))).toBe(r.k);
    expect(await redis.hget(itemKey(c.rid, qid), "status")).toBe("waiting");
    expect(await redis.pttl(itemKey(c.rid, qid))).toBeGreaterThan(0);
  });

  it("queue phase is dense FIFO: k = 2^52 + seq", async () => {
    const c = await room("pre");
    await doTick(c, { cmd: "queue" });
    for (let i = 1; i <= 5; i++) {
      const { qid, r } = await enq(c);
      expect(r.ok && r.ph).toBe("q");
      if (!r.ok) throw new Error("fail");
      expect(r.k - FIFO_BASE).toBe(i);
      expect(await redis.zscore(roomKeys(c.rid).cohort, qid)).toBeNull();
      const stored = Number(await redis.hget(itemKey(c.rid, qid), "k"));
      expect(stored - 2 ** 52).toBe(i);
    }
  });

  it("dedupes with ALREADY_IN_QUEUE and the same k", async () => {
    const c = await room("pre");
    const first = await enq(c);
    const again = await enq(c, first.qid);
    expect(again.r.ok).toBe(false);
    if (again.r.ok || !first.r.ok) throw new Error("unexpected");
    expect(again.r.code).toBe("ALREADY_IN_QUEUE");
    if (again.r.code !== "ALREADY_IN_QUEUE") return;
    expect(again.r.k).toBe(first.r.k);
    expect(again.r.ph).toBe("pre");
    expect(again.r.enqAt).toBe(first.r.enqAt);
    expect(await redis.zcard(roomKeys(c.rid).cohort)).toBe(1);
  });

  it("rejects a replayed PoW challenge", async () => {
    const c = await room("pre");
    const p = { rid: c.rid, tgt: "x", itemTtlMs: 60_000, pow: { nonce: "n1", ttlMs: 30_000 } };
    const a = await enqueue(redis, { ...p, qid: newQid(), kRand: kRand() });
    const b = await enqueue(redis, { ...p, qid: newQid(), kRand: kRand() });
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(false);
    expect(!b.ok && b.code).toBe("CHALLENGE_FAILED");
    expect(await redis.pttl(powKey(c.rid, "n1"))).toBeGreaterThan(0);
  });

  it("wave 3 order: a retry of the same qid dedupes before the PoW check, a new qid fails it", async () => {
    const c = await room("pre");
    const qid = newQid();
    const p = { rid: c.rid, tgt: "x", itemTtlMs: 60_000, pow: { nonce: "n2", ttlMs: 30_000 } };
    const a = await enqueue(redis, { ...p, qid, kRand: kRand() });
    const again = await enqueue(redis, { ...p, qid, kRand: kRand() });
    expect(a.ok).toBe(true);
    expect(!again.ok && again.code).toBe("ALREADY_IN_QUEUE");
    expect(again).toMatchObject({ k: (a as { k: number }).k });
    const other = await enqueue(redis, { ...p, qid: newQid(), kRand: kRand() });
    expect(!other.ok && other.code).toBe("CHALLENGE_FAILED");
    // Phase errors win over PoW: nothing is consumed for a room that is not open.
    const idle = await room("idle");
    const pw = { nonce: "n3", ttlMs: 30_000 };
    await enqueue(redis, {
      rid: idle.rid,
      qid: newQid(),
      kRand: kRand(),
      tgt: "x",
      itemTtlMs: 1,
      pow: pw,
    });
    expect(await redis.exists(powKey(idle.rid, "n3"))).toBe(0);
  });

  it("idle -> ROOM_NOT_OPEN, post -> ROOM_ENDED, unknown -> ROOM_NOT_FOUND, paused accepts", async () => {
    const idle = await room("idle");
    expect((await enq(idle)).r).toMatchObject({ ok: false, code: "ROOM_NOT_OPEN" });
    const dormant = await room("dormant");
    expect((await enq(dormant)).r).toMatchObject({ ok: false, code: "ROOM_NOT_OPEN" });
    const post = await room("post");
    expect((await enq(post)).r).toMatchObject({ ok: false, code: "ROOM_ENDED" });
    const paused = await room("paused");
    const p = await enq(paused);
    expect(p.r).toMatchObject({ ok: true, ph: "q" });
    const missing = { redis, rid: newRid(), epoch: 1, cid: "x" };
    expect((await enq(missing)).r).toMatchObject({ ok: false, code: "ROOM_NOT_FOUND" });
  });

  it("T0 race: concurrent enqueues vs the pre->queue flip stay consistent", async () => {
    const c = await room("pre");
    const clients = [redis, connect(), connect(), connect()];
    try {
      const make = (i: number) =>
        enqueue(clients[i % clients.length] as Redis, {
          rid: c.rid,
          qid: newQid(),
          kRand: kRand(),
          tgt: "x",
          itemTtlMs: 60_000,
        });
      const ps: Promise<unknown>[] = [];
      for (let i = 0; i < 400; i++) ps.push(make(i));
      const flip = (async () => {
        await sleep(2);
        return tick(clients[1] as Redis, {
          rid: c.rid,
          controllerId: c.cid,
          epoch: c.epoch,
          advanceN: 0,
          refillTokens: 0,
          bucketCap: 1,
          ratePerMs: 0.01,
          phaseCmd: "queue",
          maxLogEntries: 10,
        });
      })();
      for (let i = 400; i < 800; i++) {
        ps.push(sleep(i % 5).then(() => make(i)));
      }
      const results = (await Promise.all(ps)) as Awaited<ReturnType<typeof make>>[];
      const flipRes = await flip;
      expect(flipRes.ok).toBe(true);
      const oks = results.filter((r) => r.ok);
      expect(oks.length).toBe(800);
      const pre = oks.filter((r) => r.ok && r.ph === "pre");
      const fifo = oks.filter((r) => r.ok && r.ph === "q");
      for (const r of pre) expect(r.ok && r.k < FIFO_BASE).toBe(true);
      for (const r of fifo) expect(r.ok && r.k > FIFO_BASE).toBe(true);
      const k = roomKeys(c.rid);
      const cohortN = Number(await redis.hget(k.state, "cohortN"));
      expect(cohortN).toBe(pre.length);
      expect(await redis.zcard(k.cohort)).toBe(cohortN);
      const scores = (await redis.zrange(k.cohort, 0, -1, "WITHSCORES")).filter((_, i) => i % 2);
      for (const s of scores) expect(Number(s)).toBeLessThan(FIFO_BASE);
      const seqs = fifo.map((r) => (r.ok ? r.k - FIFO_BASE : 0)).sort((a, b) => a - b);
      expect(seqs).toEqual(Array.from({ length: fifo.length }, (_, i) => i + 1));
    } finally {
      clients[1]?.disconnect();
      clients[2]?.disconnect();
      clients[3]?.disconnect();
    }
  });
});

describe("lease and tick", () => {
  it("lease: acquire, renew, other holder fenced, newer epoch fenced", async () => {
    const rid = newRid();
    rooms.push(rid);
    await redis.hset(roomKeys(rid).state, "phase", "idle", "epoch", "0");
    const a = await acquireLease(redis, { rid, controllerId: "a", epoch: 1, ttlMs: 5000 });
    expect(a).toEqual({ ok: true, acquired: true });
    expect(await acquireLease(redis, { rid, controllerId: "a", epoch: 1, ttlMs: 5000 })).toEqual({
      ok: true,
      acquired: false,
    });
    const b = await acquireLease(redis, { rid, controllerId: "b", epoch: 2, ttlMs: 5000 });
    expect(b).toMatchObject({ ok: false, code: "FENCED", holder: "a:1" });
    await redis.hset(roomKeys(rid).state, "epoch", "5");
    expect(
      await acquireLease(redis, { rid, controllerId: "a", epoch: 1, ttlMs: 5000 }),
    ).toMatchObject({
      ok: false,
      code: "FENCED",
    });
  });

  it("fences a wrong holder, wrong epoch and an older epoch after a newer one", async () => {
    const c = await room("pre");
    expect(await doTick(c)).toMatchObject({ ok: true });
    const wrongHolder = await tick(redis, {
      rid: c.rid,
      controllerId: "evil",
      epoch: 1,
      advanceN: 0,
      refillTokens: 0,
      bucketCap: 1,
      ratePerMs: 0.01,
      maxLogEntries: 10,
    });
    expect(wrongHolder).toMatchObject({ ok: false, code: "FENCED" });
    const wrongEpoch = await tick(redis, {
      rid: c.rid,
      controllerId: c.cid,
      epoch: 2,
      advanceN: 0,
      refillTokens: 0,
      bucketCap: 1,
      ratePerMs: 0.01,
      maxLogEntries: 10,
    });
    expect(wrongEpoch).toMatchObject({ ok: false, code: "FENCED" });
    // newer controller takes over at epoch 3
    await redis.del(roomKeys(c.rid).lease);
    expect(
      await acquireLease(redis, { rid: c.rid, controllerId: "ctl-3", epoch: 3, ttlMs: 5000 }),
    ).toMatchObject({ ok: true });
    const newer = await tick(redis, {
      rid: c.rid,
      controllerId: "ctl-3",
      epoch: 3,
      advanceN: 0,
      refillTokens: 0,
      bucketCap: 1,
      ratePerMs: 0.01,
      maxLogEntries: 10,
    });
    expect(newer).toMatchObject({ ok: true });
    // an old controller that still (somehow) holds a matching lease value is fenced by the epoch
    await redis.set(roomKeys(c.rid).lease, "ctl-1:1");
    expect(await doTick(c)).toMatchObject({ ok: false, code: "FENCED" });
  });

  it("advances through the cohort, then FIFO, with monotonic theta; thetalog written and trimmed", async () => {
    const c = await room("pre");
    for (let i = 0; i < 5; i++) await enq(c);
    await doTick(c, { cmd: "queue" });
    for (let i = 0; i < 4; i++) await enq(c); // FIFO seq 1..4
    const k = roomKeys(c.rid);
    const cohortScores = (await redis.zrange(k.cohort, 0, -1, "WITHSCORES"))
      .filter((_, i) => i % 2)
      .map(Number);

    let t = await doTick(c, { advanceN: 2, maxLog: 3 });
    expect(t.ok && t.state.theta).toBe(cohortScores[1]);
    expect(t.ok && t.state.admittedCohort).toBe(2);
    t = await doTick(c, { advanceN: 3, maxLog: 3 });
    expect(t.ok && t.state.theta).toBe(cohortScores[4]);
    // 1 more crosses into FIFO: n = 3 - 3 = ... advance 2: 0 cohort, 2 FIFO
    t = await doTick(c, { advanceN: 2, maxLog: 3 });
    expect(t.ok && t.state.theta).toBe(FIFO_BASE + 2);
    expect(t.ok && t.state.admittedSeq).toBe(2);
    t = await doTick(c, { advanceN: 100, maxLog: 3 });
    expect(t.ok && t.state.theta).toBe(FIFO_BASE + 4);
    // nothing left: theta stays
    t = await doTick(c, { advanceN: 10, maxLog: 3 });
    expect(t.ok && t.state.theta).toBe(FIFO_BASE + 4);
    expect(t.ok && t.state.admittedSeq).toBe(4);
    // mixed tick: cohort exhausted + FIFO in one step
    const c2 = await room("pre");
    for (let i = 0; i < 3; i++) await enq(c2);
    await doTick(c2, { cmd: "queue" });
    for (let i = 0; i < 3; i++) await enq(c2);
    const m = await doTick(c2, { advanceN: 5 });
    expect(m.ok && m.state.admittedCohort).toBe(3);
    expect(m.ok && m.state.theta).toBe(FIFO_BASE + 2);

    // thetalog: scores increase and size capped at 3
    const log = await redis.zrange(k.thetalog, 0, -1, "WITHSCORES");
    expect(log.length / 2).toBeLessThanOrEqual(3);
    const scores = log.filter((_, i) => i % 2).map(Number);
    expect(scores).toEqual([...scores].sort((a, b) => a - b));
    expect(scores.at(-1)).toBe(FIFO_BASE + 4);
  });

  it("theta never decreases across ticks", async () => {
    const c = await room("pre");
    for (let i = 0; i < 20; i++) await enq(c);
    await doTick(c, { cmd: "queue" });
    let last = 0;
    for (let i = 0; i < 12; i++) {
      const t = await doTick(c, { advanceN: i % 3 });
      expect(t.ok).toBe(true);
      if (t.ok) {
        expect(t.state.theta).toBeGreaterThanOrEqual(last);
        last = t.state.theta;
      }
    }
  });

  it("caps the bucket refill", async () => {
    const c = await room("pre", { tokens: 3, cap: 10, ratePerMs: 0 });
    let t = await doTick(c, { refill: 4, cap: 10 });
    expect(t.ok && t.tokens).toBe(7);
    t = await doTick(c, { refill: 50, cap: 10 });
    expect(t.ok && t.tokens).toBe(10);
    expect(await redis.hget(roomKeys(c.rid).bucket, "ratePerMs")).toBe("0.01");
  });

  it("pause/resume tracks lastResumeAt and pausedTotalMs; stops advancing while paused", async () => {
    const c = await room("pre");
    await doTick(c, { cmd: "queue" });
    const p = await doTick(c, { cmd: "pause" });
    expect(p.ok && p.state.phase).toBe("paused");
    await sleep(60);
    const r = await doTick(c, { cmd: "resume" });
    expect(r.ok && r.state.phase).toBe("queue");
    if (!r.ok) return;
    expect(r.state.lastResumeAt).toBeGreaterThan(0);
    expect(r.state.pausedTotalMs).toBeGreaterThanOrEqual(55);
    expect(r.state.lastResumeAt - r.state.pausedAt).toBeGreaterThanOrEqual(55);
    // advance is ignored outside queue
    await enq(c);
    await doTick(c, { cmd: "pause" });
    const t = await doTick(c, { advanceN: 5 });
    expect(t.ok && t.state.admittedSeq).toBe(0);
  });

  it("rejects invalid transitions and accepts valid ones", async () => {
    const c = await room("idle");
    expect(await doTick(c, { cmd: "pause" })).toMatchObject({
      ok: false,
      code: "BAD_REQUEST",
      fields: { reason: "transition" },
    });
    expect(await doTick(c, { cmd: "resume" })).toMatchObject({ ok: false, code: "BAD_REQUEST" });
    expect(await doTick(c, { cmd: "dormant" })).toMatchObject({ ok: true });
    expect(await doTick(c, { cmd: "queue" })).toMatchObject({ ok: true }); // dormant -> queue
    expect(await doTick(c, { cmd: "pre" })).toMatchObject({ ok: false, code: "BAD_REQUEST" });
    expect(await doTick(c, { cmd: "post" })).toMatchObject({ ok: true });
    expect(await doTick(c, { cmd: "queue" })).toMatchObject({ ok: false, code: "BAD_REQUEST" });
  });

  it("T0 sets t0At and cohortN atomically", async () => {
    const c = await room("pre");
    for (let i = 0; i < 7; i++) await enq(c);
    const t = await doTick(c, { cmd: "queue" });
    expect(t.ok && t.state.cohortN).toBe(7);
    expect(t.ok && t.state.t0At).toBeGreaterThan(0);
  });
});

describe("redeem", () => {
  const eligibleRoom = async (n = 3, bucket = { tokens: 100, cap: 100, ratePerMs: 0.01 }) => {
    const c = await room("pre", bucket);
    const qids: string[] = [];
    for (let i = 0; i < n; i++) qids.push((await enq(c)).qid);
    await doTick(c, { cmd: "queue" });
    return { c, qids };
  };

  it("not eligible returns theta; eligible redeems OK with first flag once", async () => {
    const { c, qids } = await eligibleRoom(3);
    const first = qids[0] as string;
    expect(await redeemOf(c, first)).toMatchObject({
      ok: false,
      code: "NOT_YET_ELIGIBLE",
      theta: 0,
    });
    await doTick(c, { advanceN: 3 });
    const k = Number(await redis.hget(itemKey(c.rid, first), "k"));
    const r1 = await redeemOf(c, first, { ticketK: k });
    expect(r1).toMatchObject({ ok: true, k, redirects: 1, first: true });
    const r2 = await redeemOf(c, first);
    expect(r2).toMatchObject({ ok: true, redirects: 2, first: false });
    expect(await redis.hget(roomKeys(c.rid).state, "redeemed")).toBe("1");
    expect(await redis.hget(itemKey(c.rid, first), "status")).toBe("redeemed");
  });

  it("rebuilds a lost item from the verified ticket only when asked (review #81)", async () => {
    const { c, qids } = await eligibleRoom(2);
    await doTick(c, { advanceN: 2 });
    const [cohortQid, other] = qids as [string, string];
    const k = Number(await redis.hget(itemKey(c.rid, cohortQid), "k"));
    // Simulate loss on failover: the item and its cohort entry are gone.
    await redis.del(itemKey(c.rid, cohortQid));
    await redis.zrem(roomKeys(c.rid).cohort, cohortQid);
    expect(await redeemOf(c, cohortQid, { ticketK: k })).toMatchObject({ code: "INVALID_TICKET" });
    const r = await redeem(redis, {
      rid: c.rid,
      qid: cohortQid,
      ticketK: k,
      validityMs: 60_000,
      maxRedirects: 5,
      rebuildTtlMs: 30_000,
      tgt: "https://t.example/book",
      enqAtMs: 1_700_000_123_000,
    });
    expect(r).toMatchObject({ ok: true, k, first: true });
    expect(await redis.hget(itemKey(c.rid, cohortQid), "enqAt")).toBe("1700000123000"); // #124
    const item = await redis.hgetall(itemKey(c.rid, cohortQid));
    expect(item).toMatchObject({ k: String(k), ph: "pre", status: "redeemed", rebuilt: "1" });
    expect(await redis.pttl(itemKey(c.rid, cohortQid))).toBeGreaterThan(0);
    expect(Number(await redis.zscore(roomKeys(c.rid).cohort, cohortQid))).toBe(k);
    expect(await redis.hget(roomKeys(c.rid).state, "rebuilt")).toBe("1");
    // A present item is never overwritten by the rebuild path.
    const ko = Number(await redis.hget(itemKey(c.rid, other), "k"));
    await redis.hset(itemKey(c.rid, other), "status", "cancelled");
    const rc = await redeem(redis, {
      rid: c.rid,
      qid: other,
      ticketK: ko,
      validityMs: 60_000,
      maxRedirects: 5,
      rebuildTtlMs: 30_000,
    });
    expect(rc).toMatchObject({ ok: false, code: "CANCELLED" });
  });

  it("pre-queue phases map to NOT_YET_ELIGIBLE, paused to ROOM_PAUSED, post to ROOM_ENDED", async () => {
    const pre = await room("pre");
    const { qid } = await enq(pre);
    expect(await redeemOf(pre, qid)).toMatchObject({ code: "NOT_YET_ELIGIBLE" });
    await doTick(pre, { cmd: "queue" });
    await doTick(pre, { cmd: "pause" });
    expect(await redeemOf(pre, qid)).toMatchObject({ code: "ROOM_PAUSED" });
    await doTick(pre, { cmd: "post" });
    expect(await redeemOf(pre, qid)).toMatchObject({ code: "ROOM_ENDED" });
    const none = { redis, rid: newRid(), epoch: 1, cid: "x" };
    expect(await redeemOf(none, "q")).toMatchObject({ code: "ROOM_NOT_FOUND" });
  });

  it("expires eligibility after validityMs", async () => {
    const { c, qids } = await eligibleRoom(1);
    await doTick(c, { advanceN: 1 });
    await sleep(150);
    expect(await redeemOf(c, qids[0] as string, { validityMs: 100 })).toMatchObject({
      ok: false,
      code: "ELIGIBILITY_EXPIRED",
    });
  });

  it("the validity clock restarts at lastResumeAt after a pause", async () => {
    const { c, qids } = await eligibleRoom(1);
    const qid = qids[0] as string;
    await doTick(c, { advanceN: 1 });
    await sleep(200);
    await doTick(c, { cmd: "pause" });
    await doTick(c, { cmd: "resume" });
    await sleep(100);
    // 300 ms since tEligible, 100 ms since resume: valid within 250 ms
    expect(await redeemOf(c, qid, { validityMs: 250 })).toMatchObject({ ok: true });
    await sleep(200);
    expect(await redeemOf(c, qid, { validityMs: 250 })).toMatchObject({
      code: "ELIGIBILITY_EXPIRED",
    });
  });

  it("returns ELIGIBILITY_EXPIRED when the thetalog entry was trimmed away", async () => {
    const { c, qids } = await eligibleRoom(1);
    await doTick(c, { advanceN: 1 });
    await redis.del(roomKeys(c.rid).thetalog);
    expect(await redeemOf(c, qids[0] as string)).toMatchObject({ code: "ELIGIBILITY_EXPIRED" });
  });

  it("rate limits with retryAfterMs when the bucket is empty", async () => {
    const { c, qids } = await eligibleRoom(2, { tokens: 1, cap: 10, ratePerMs: 0.002 });
    await doTick(c, { advanceN: 2 });
    expect(await redeemOf(c, qids[0] as string)).toMatchObject({ ok: true });
    const r = await redeemOf(c, qids[1] as string);
    expect(r).toMatchObject({ ok: false, code: "RATE_LIMITED", retryAfterMs: 100 }); // (1-0)/0.01
    // rate 0 -> 1000 ms default
    await redis.hset(roomKeys(c.rid).bucket, "ratePerMs", "0");
    expect(await redeemOf(c, qids[1] as string)).toMatchObject({ retryAfterMs: 1000 });
  });

  it("enforces maxRedirects", async () => {
    const { c, qids } = await eligibleRoom(1);
    await doTick(c, { advanceN: 1 });
    const q = qids[0] as string;
    expect(await redeemOf(c, q, { maxRedirects: 2 })).toMatchObject({ ok: true });
    expect(await redeemOf(c, q, { maxRedirects: 2 })).toMatchObject({ ok: true });
    expect(await redeemOf(c, q, { maxRedirects: 2 })).toMatchObject({ code: "MAX_REDIRECTS" });
  });

  it("maps cancelled / blocked / completed statuses", async () => {
    const { c, qids } = await eligibleRoom(3);
    await doTick(c, { advanceN: 3 });
    await cancel(redis, { rid: c.rid, qid: qids[0] as string, reason: "cancelled" });
    await cancel(redis, { rid: c.rid, qid: qids[1] as string, reason: "blocked" });
    await cancel(redis, { rid: c.rid, qid: qids[2] as string, reason: "completed" });
    expect(await redeemOf(c, qids[0] as string)).toMatchObject({ code: "CANCELLED" });
    expect(await redeemOf(c, qids[1] as string)).toMatchObject({ code: "BLOCKED_BY_RULE" });
    expect(await redeemOf(c, qids[2] as string)).toMatchObject({ code: "ALREADY_USED" });
  });

  it("rejects forged k, missing items and cohort keys not in the set", async () => {
    const { c, qids } = await eligibleRoom(2);
    await doTick(c, { advanceN: 2 });
    const q = qids[0] as string;
    const k = Number(await redis.hget(itemKey(c.rid, q), "k"));
    expect(await redeemOf(c, q, { ticketK: k + 1 })).toMatchObject({ code: "INVALID_TICKET" });
    expect(await redeemOf(c, "nope")).toMatchObject({ code: "INVALID_TICKET" });
    await redis.zrem(roomKeys(c.rid).cohort, q);
    expect(await redeemOf(c, q)).toMatchObject({ code: "INVALID_TICKET" });
    // different score in the set also invalid
    await redis.zadd(roomKeys(c.rid).cohort, k - 1, q);
    expect(await redeemOf(c, q)).toMatchObject({ code: "INVALID_TICKET" });
  });

  it("redeems FIFO-phase items (no cohort membership needed)", async () => {
    const c = await room("pre");
    await doTick(c, { cmd: "queue" });
    const { qid } = await enq(c);
    await doTick(c, { advanceN: 1 });
    expect(await redeemOf(c, qid, { ticketK: FIFO_BASE + 1 })).toMatchObject({
      ok: true,
      k: FIFO_BASE + 1,
    });
  });

  it("over-admission property: successful redeems never exceed initial + refilled tokens", async () => {
    const N = 1000;
    const c = await room("pre", { tokens: 5, cap: 50, ratePerMs: 0.01 });
    const qids: string[] = [];
    for (let i = 0; i < N; i += 100) {
      const batch = await Promise.all(Array.from({ length: 100 }, () => enq(c)));
      for (const b of batch) qids.push(b.qid);
    }
    await doTick(c, { cmd: "queue" });
    let refilled = 0;
    let successes = 0;
    for (let round = 0; round < 10; round++) {
      await doTick(c, { advanceN: 200, refill: 3, cap: 50 });
      refilled += 3;
      const rs = await Promise.all(qids.map((q) => redeemOf(c, q, { maxRedirects: 100 })));
      successes += rs.filter((r) => r.ok && r.first).length;
      const total = rs.filter((r) => r.ok).length;
      expect(total).toBeLessThanOrEqual(5 + refilled);
    }
    // every OK redeem consumed a token (first or not): count all
    const tokens = Number(await redis.hget(roomKeys(c.rid).bucket, "tokens"));
    expect(tokens).toBeGreaterThanOrEqual(0);
    expect(successes).toBeLessThanOrEqual(5 + refilled);
    expect(Number(await redis.hget(roomKeys(c.rid).state, "redeemed"))).toBe(successes);
  });
});

describe("consume / cancel / rank / restore", () => {
  it("consume is single-use", async () => {
    const c = await room("pre");
    const p = { rid: c.rid, jti: newQid(), ttlMs: 5000 };
    expect(await consume(redis, p)).toEqual({ ok: true });
    expect(await consume(redis, p)).toMatchObject({ ok: false, code: "ALREADY_USED" });
  });

  it("cancel reports previous status and counts cancellations once", async () => {
    const c = await room("pre");
    const { qid } = await enq(c);
    expect(await cancel(redis, { rid: c.rid, qid, reason: "cancelled" })).toEqual({
      ok: true,
      previous: "waiting",
    });
    expect(await cancel(redis, { rid: c.rid, qid, reason: "cancelled" })).toEqual({
      ok: true,
      previous: "cancelled",
    });
    expect(await redis.hget(roomKeys(c.rid).state, "cancelled")).toBe("1");
    expect(await cancel(redis, { rid: c.rid, qid: "ghost", reason: "cancelled" })).toMatchObject({
      ok: false,
      code: "INVALID_TICKET",
    });
  });

  it("rank matches a brute-force count (cohort and FIFO)", async () => {
    const c = await room("pre");
    const items: { qid: string; k: number }[] = [];
    for (let i = 0; i < 25; i++) {
      const e = await enq(c);
      if (e.r.ok) items.push({ qid: e.qid, k: e.r.k });
    }
    await doTick(c, { cmd: "queue" });
    for (let i = 0; i < 10; i++) {
      const e = await enq(c);
      if (e.r.ok) items.push({ qid: e.qid, k: e.r.k });
    }
    for (const adv of [0, 7, 20, 30]) {
      if (adv > 0) await doTick(c, { advanceN: adv === 7 ? 7 : adv === 20 ? 13 : 10 });
      const st = await doTick(c);
      if (!st.ok) throw new Error("tick failed");
      const admitted = st.state.admittedCohort + st.state.admittedSeq;
      const sorted = [...items].sort((a, b) => a.k - b.k);
      for (const [idx, it] of sorted.entries()) {
        const r = await rank(redis, { rid: c.rid, qid: it.qid });
        expect(r).toEqual({ ok: true, ahead: Math.max(0, idx - admitted) });
      }
    }
    expect(await rank(redis, { rid: c.rid, qid: "ghost" })).toMatchObject({
      code: "INVALID_TICKET",
    });
  });

  it("restore floors seq, theta and counters, and pauses the room", async () => {
    const c = await room("queue");
    await redis.set(roomKeys(c.rid).seq, "10");
    await redis.hset(
      roomKeys(c.rid).state,
      "theta",
      String(FIFO_BASE + 8),
      "admittedSeq",
      "8",
      "epoch",
      "4",
    );
    const r = await restore(redis, {
      rid: c.rid,
      epoch: 3,
      theta: FIFO_BASE + 5,
      seqHwm: 100,
      margin: 50,
      cohortN: 0,
      admittedCohort: 0,
      admittedSeq: 9,
    });
    expect(r).toEqual({ ok: true });
    const st = await redis.hgetall(roomKeys(c.rid).state);
    expect(st.phase).toBe("paused");
    expect(Number(st.theta)).toBe(FIFO_BASE + 8); // never decreases
    expect(st.admittedSeq).toBe("9");
    expect(st.epoch).toBe("4");
    expect(await redis.get(roomKeys(c.rid).seq)).toBe("150");
    // current seq already above hwm + margin is kept
    await redis.set(roomKeys(c.rid).seq, "999");
    await restore(redis, {
      rid: c.rid,
      epoch: 5,
      theta: FIFO_BASE + 20,
      seqHwm: 100,
      margin: 50,
      cohortN: 0,
      admittedCohort: 0,
      admittedSeq: 0,
    });
    expect(await redis.get(roomKeys(c.rid).seq)).toBe("999");
    expect(Number(await redis.hget(roomKeys(c.rid).state, "theta"))).toBe(FIFO_BASE + 20);
    // enqueue after restore continues above the floor
    const after = await enq(c);
    expect(after.r.ok && after.r.k).toBe(FIFO_BASE + 1000);
  });

  it("restore keeps a pre-T0 phase and pauses anything else (#94)", async () => {
    const base = {
      epoch: 1,
      theta: 0,
      seqHwm: 0,
      margin: 0,
      cohortN: 7,
      admittedCohort: 0,
      admittedSeq: 0,
    };
    const c = await room("idle");
    await restore(redis, { rid: c.rid, ...base, phase: "pre" });
    const st = await redis.hgetall(roomKeys(c.rid).state);
    expect(st.phase).toBe("pre");
    expect(st.cohortN).toBe("7");
    await restore(redis, { rid: c.rid, ...base, phase: "queue" as "pre" });
    expect(await redis.hget(roomKeys(c.rid).state, "phase")).toBe("paused");
  });
});

describe("restore after data loss (#104, #105)", () => {
  const base = { epoch: 1, margin: 0, admittedCohort: 0 };

  it("seeds the theta history so already-eligible visitors can still redeem", async () => {
    const c = await room("pre");
    await doTick(c, { cmd: "queue" });
    const items = [await enq(c), await enq(c), await enq(c)];
    await doTick(c, { advanceN: 3 });
    const theta = FIFO_BASE + 3;
    await redis.del(roomKeys(c.rid).thetalog); // lost with the instance
    await restore(redis, { rid: c.rid, ...base, theta, seqHwm: 3, cohortN: 0, admittedSeq: 3 });
    expect(await redis.zrangebyscore(roomKeys(c.rid).thetalog, theta, theta)).toHaveLength(1);
    await doTick(c, { cmd: "resume" });
    const first = items[0];
    if (!first?.r.ok) throw new Error("enqueue failed");
    const r = await redeemOf(c, first.qid, { ticketK: first.r.k });
    expect(r.ok).toBe(true);
  });

  it("freezes lost pre-T0 cohort members into cohortN and advances theta by quantile", async () => {
    const c = await room("pre");
    for (let i = 0; i < 10; i++) await enq(c);
    await redis.del(roomKeys(c.rid).cohort); // lost with the instance
    await restore(redis, {
      rid: c.rid,
      ...base,
      theta: 0,
      seqHwm: 0,
      cohortN: 10,
      admittedSeq: 0,
      phase: "pre",
    });
    for (let i = 0; i < 5; i++) await enq(c);
    await doTick(c, { cmd: "queue" });
    expect(await redis.hget(roomKeys(c.rid).state, "cohortN")).toBe("15");
    await doTick(c, { advanceN: 3 });
    const theta = Number(await redis.hget(roomKeys(c.rid).state, "theta"));
    expect(theta).toBe(Math.floor((3 / 15) * FIFO_BASE));
    await doTick(c, { advanceN: 12 });
    expect(Number(await redis.hget(roomKeys(c.rid).state, "theta"))).toBe(FIFO_BASE - 1);
  });
});

describe("exactness", () => {
  it("FIFO keys around seq 1..5 are exact in JS", async () => {
    const c = await room("queue");
    for (let seq = 1; seq <= 5; seq++) {
      const { qid } = await enq(c);
      const raw = await redis.hget(itemKey(c.rid, qid), "k");
      expect(raw).toBe(String(FIFO_BASE + seq));
      expect(Number(raw) - FIFO_BASE).toBe(seq);
    }
  });

  it("large seq values stay exact and theta round-trips as integer strings", async () => {
    const c = await room("queue");
    await redis.set(roomKeys(c.rid).seq, "123456789012");
    const { qid, r } = await enq(c);
    expect(r.ok && r.k).toBe(FIFO_BASE + 123456789013);
    expect(await redis.hget(itemKey(c.rid, qid), "k")).toBe(String(FIFO_BASE + 123456789013));
    const t = await doTick(c, { advanceN: 1 });
    expect(t.ok && t.state.raw.theta).toBe(String(FIFO_BASE + 1));
  });
});

describe("wave 6: invite-only enqueue and notify opt-in", () => {
  const inviteEnq = (
    c: Ctx,
    invite: { mode: "set" | "user"; hash?: string },
    o: { qid?: string; pow?: { nonce: string; ttlMs: number }; notifyUid?: string } = {},
  ) =>
    enqueue(redis, {
      rid: c.rid,
      qid: o.qid ?? newQid(),
      kRand: kRand(),
      tgt: "x",
      itemTtlMs: 60_000,
      invite,
      pow: o.pow,
      notifyUid: o.notifyUid,
    });

  it("no invite hash -> INVITE_REQUIRED; unknown hash -> INVITE_INVALID; nothing is enqueued", async () => {
    const c = await room("pre");
    expect(await inviteEnq(c, { mode: "set" })).toMatchObject({
      ok: false,
      code: "INVITE_REQUIRED",
    });
    expect(await inviteEnq(c, { mode: "set", hash: "nope" })).toMatchObject({
      ok: false,
      code: "INVITE_INVALID",
    });
    expect(await redis.zcard(roomKeys(c.rid).cohort)).toBe(0);
  });

  it("a valid hash is single use, in both set and user mode", async () => {
    const c = await room("pre");
    await redis.sadd(roomKeys(c.rid).invites, "h1", "h2", "keep");
    expect(await inviteEnq(c, { mode: "set", hash: "h1" })).toMatchObject({ ok: true });
    expect(await inviteEnq(c, { mode: "set", hash: "h1" })).toMatchObject({
      ok: false,
      code: "INVITE_INVALID",
    });
    expect(await inviteEnq(c, { mode: "user", hash: "h2" })).toMatchObject({ ok: true });
    expect(await redis.smembers(roomKeys(c.rid).invites)).toEqual(["keep"]);
  });

  it("an idempotent retry of the same qid needs no invite and consumes none", async () => {
    const c = await room("pre");
    await redis.sadd(roomKeys(c.rid).invites, "h1", "h2");
    const qid = newQid();
    expect(await inviteEnq(c, { mode: "set", hash: "h1" }, { qid })).toMatchObject({ ok: true });
    expect(await inviteEnq(c, { mode: "set" }, { qid })).toMatchObject({
      ok: false,
      code: "ALREADY_IN_QUEUE",
    });
    expect(await inviteEnq(c, { mode: "set", hash: "h2" }, { qid })).toMatchObject({
      code: "ALREADY_IN_QUEUE",
    });
    expect(await redis.smembers(roomKeys(c.rid).invites)).toEqual(["h2"]);
  });

  it("a PoW failure puts the invite back", async () => {
    const c = await room("pre");
    await redis.sadd(roomKeys(c.rid).invites, "h1");
    const pow = { nonce: "inv-n1", ttlMs: 30_000 };
    await redis.set(powKey(c.rid, "inv-n1"), "1");
    expect(await inviteEnq(c, { mode: "set", hash: "h1" }, { pow })).toMatchObject({
      ok: false,
      code: "CHALLENGE_FAILED",
    });
    expect(await redis.sismember(roomKeys(c.rid).invites, "h1")).toBe(1);
    await redis.del(powKey(c.rid, "inv-n1"));
    expect(await inviteEnq(c, { mode: "set", hash: "h1" }, { pow })).toMatchObject({ ok: true });
    expect(await redis.sismember(roomKeys(c.rid).invites, "h1")).toBe(0);
  });

  it("room phase errors win over invite checks and consume nothing", async () => {
    const idle = await room("idle");
    await redis.sadd(roomKeys(idle.rid).invites, "h1");
    expect(await inviteEnq(idle, { mode: "set", hash: "h1" })).toMatchObject({
      code: "ROOM_NOT_OPEN",
    });
    expect(await redis.sismember(roomKeys(idle.rid).invites, "h1")).toBe(1);
  });

  it("public rooms ignore an invite hash and never touch the set", async () => {
    const c = await room("pre");
    await redis.sadd(roomKeys(c.rid).invites, "h1");
    const r = await enqueue(redis, {
      rid: c.rid,
      qid: newQid(),
      kRand: kRand(),
      tgt: "x",
      itemTtlMs: 60_000,
      invite: undefined,
    });
    expect(r.ok).toBe(true);
    expect(await redis.sismember(roomKeys(c.rid).invites, "h1")).toBe(1);
  });

  it("concurrent enqueues with one invite: exactly one wins", async () => {
    const c = await room("pre");
    await redis.sadd(roomKeys(c.rid).invites, "only");
    const rs = await Promise.all(
      Array.from({ length: 20 }, () => inviteEnq(c, { mode: "set", hash: "only" })),
    );
    expect(rs.filter((r) => r.ok)).toHaveLength(1);
    expect(rs.filter((r) => !r.ok && r.code === "INVITE_INVALID")).toHaveLength(19);
  });

  it("notifyUid stores uid on the item and indexes the qid by k (cohort and FIFO)", async () => {
    const c = await room("pre");
    const pub = async (uid?: string) => {
      const q = newQid();
      const res = await enqueue(redis, {
        rid: c.rid,
        qid: q,
        kRand: kRand(),
        tgt: "x",
        itemTtlMs: 60_000,
        notifyUid: uid,
      });
      return { q, res };
    };
    const a = await pub("u-1");
    if (!a.res.ok) throw new Error("fail");
    expect(await redis.hget(itemKey(c.rid, a.q), "uid")).toBe("u-1");
    expect(Number(await redis.zscore(roomKeys(c.rid).notify, a.q))).toBe(a.res.k);
    const b = await pub();
    expect(await redis.hget(itemKey(c.rid, b.q), "uid")).toBeNull();
    expect(await redis.zscore(roomKeys(c.rid).notify, b.q)).toBeNull();
    await doTick(c, { cmd: "queue" });
    const f = await pub("u-2");
    if (!f.res.ok) throw new Error("fail");
    expect(f.res.k).toBeGreaterThan(FIFO_BASE);
    expect(Number(await redis.zscore(roomKeys(c.rid).notify, f.q))).toBe(f.res.k);
  });
});

describe("wave 6: concurrency cap on redeem", () => {
  const capRoom = async (n: number, bucket = { tokens: 100, cap: 100, ratePerMs: 0.01 }) => {
    const c = await room("pre", bucket);
    const qids: string[] = [];
    for (let i = 0; i < n; i++) qids.push((await enq(c)).qid);
    await doTick(c, { cmd: "queue" });
    await doTick(c, { advanceN: n });
    return { c, qids };
  };
  const capRedeem = (c: Ctx, qid: string, max: number, sessionMs: number) =>
    redeem(redis, {
      rid: c.rid,
      qid,
      validityMs: 60_000,
      maxRedirects: 5,
      cap: { max, sessionMs },
    });

  it("refuses with RATE_LIMITED + retryAfterMs when full, leaving the bucket untouched", async () => {
    const { c, qids } = await capRoom(3);
    const [a, b, d] = qids as [string, string, string];
    expect(await capRedeem(c, a, 2, 60_000)).toMatchObject({ ok: true });
    expect(await capRedeem(c, b, 2, 60_000)).toMatchObject({ ok: true });
    const tokens = await redis.hget(roomKeys(c.rid).bucket, "tokens");
    const r = await capRedeem(c, d, 2, 60_000);
    expect(r).toMatchObject({ ok: false, code: "RATE_LIMITED" });
    if (r.ok || r.code !== "RATE_LIMITED") throw new Error("unexpected");
    expect(r.retryAfterMs).toBeGreaterThan(55_000);
    expect(r.retryAfterMs).toBeLessThanOrEqual(60_000);
    expect(await redis.hget(roomKeys(c.rid).bucket, "tokens")).toBe(tokens);
    expect(await redis.hget(itemKey(c.rid, d), "status")).toBe("waiting");
    expect(await redis.zcard(roomKeys(c.rid).active)).toBe(2);
  });

  it("a repeat redeem of a live session does not count against itself", async () => {
    const { c, qids } = await capRoom(2);
    const [a, b] = qids as [string, string];
    expect(await capRedeem(c, a, 1, 60_000)).toMatchObject({ ok: true, first: true });
    expect(await capRedeem(c, a, 1, 60_000)).toMatchObject({ ok: true, first: false });
    expect(await capRedeem(c, b, 1, 60_000)).toMatchObject({ code: "RATE_LIMITED" });
  });

  it("expired sessions free a slot; entries older than sessionMs are swept", async () => {
    const { c, qids } = await capRoom(3);
    const [a, b, d] = qids as [string, string, string];
    await capRedeem(c, a, 2, 60_000);
    await capRedeem(c, b, 2, 60_000);
    expect(await capRedeem(c, d, 2, 60_000)).toMatchObject({ code: "RATE_LIMITED" });
    // Age session `a` past its length.
    await redis.zadd(roomKeys(c.rid).active, Date.now() - 120_000, a);
    expect(await capRedeem(c, d, 2, 60_000)).toMatchObject({ ok: true });
    expect(await redis.zscore(roomKeys(c.rid).active, a)).toBeNull();
  });

  it("no cap means no active tracking", async () => {
    const { c, qids } = await capRoom(1);
    expect(await redeemOf(c, qids[0] as string)).toMatchObject({ ok: true });
    expect(await redis.zcard(roomKeys(c.rid).active)).toBe(0);
  });

  it("rebuilt items (#81) count toward the cap", async () => {
    const { c, qids } = await capRoom(2);
    const [a, b] = qids as [string, string];
    const k = Number(await redis.hget(itemKey(c.rid, a), "k"));
    await redis.del(itemKey(c.rid, a));
    await redis.zrem(roomKeys(c.rid).cohort, a);
    const r = await redeem(redis, {
      rid: c.rid,
      qid: a,
      ticketK: k,
      validityMs: 60_000,
      maxRedirects: 5,
      rebuildTtlMs: 30_000,
      tgt: "https://t.example/book",
      cap: { max: 1, sessionMs: 60_000 },
    });
    expect(r).toMatchObject({ ok: true, first: true });
    expect(await redis.zscore(roomKeys(c.rid).active, a)).not.toBeNull();
    expect(await capRedeem(c, b, 1, 60_000)).toMatchObject({ code: "RATE_LIMITED" });
  });

  it("a full cap does not hide other refusals' precedence (not eligible stays not eligible)", async () => {
    const { c, qids } = await capRoom(1);
    await capRedeem(c, qids[0] as string, 1, 60_000);
    const late = (await enq(c)).qid;
    expect(await capRedeem(c, late, 1, 60_000)).toMatchObject({ code: "NOT_YET_ELIGIBLE" });
  });
});
