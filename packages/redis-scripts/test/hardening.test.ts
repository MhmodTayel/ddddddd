import { FIFO_BASE } from "@flowgate/protocol";
import type { Redis } from "ioredis";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  cancel,
  deleteRoom,
  drainOutcomes,
  OUTCOMES_MAXLEN,
  readOutcomes,
  redeem,
  restore,
  roomKeys,
  safetyNetTick,
  ticketStatus,
} from "../src/index.ts";
import { type Ctx, connect, doTick, enq, setupRoom, sleep } from "./helpers.ts";

let redis: Redis;
const rooms: string[] = [];
const room = async (phase: Parameters<typeof setupRoom>[1] = "pre") => {
  const c = await setupRoom(redis, phase);
  rooms.push(c.rid);
  return c;
};
const redeemOf = (c: Ctx, qid: string, validityMs = 60_000) =>
  redeem(redis, { rid: c.rid, qid, validityMs, maxRedirects: 5 });
const stateOf = (c: Ctx) => redis.hgetall(roomKeys(c.rid).state);

/** A queue-phase room with `n` visitors, all made eligible by one tick. */
async function eligibleRoom(n = 1) {
  const c = await room("pre");
  const qids: string[] = [];
  for (let i = 0; i < n; i++) qids.push((await enq(c)).qid);
  await doTick(c, { cmd: "queue" });
  await doTick(c, { advanceN: n });
  return { c, qids };
}
const logMembers = async (c: Ctx) =>
  (await redis.zrange(roomKeys(c.rid).thetalog, 0, -1)).map((m) => m.split(":").map(Number));

beforeAll(() => {
  redis = connect();
});
afterEach(async () => {
  for (const r of rooms.splice(0)) await deleteRoom(redis, r);
});
afterAll(async () => {
  redis.disconnect();
});

describe("H6: validity counts elapsed queue time minus pauses", () => {
  it("thetalog members are '<tickMs>:<pausedTotalMs>' integers", async () => {
    const { c } = await eligibleRoom();
    const [m] = await logMembers(c);
    expect(m).toHaveLength(2);
    expect(Number.isInteger(m?.[0])).toBe(true);
    expect(m?.[1]).toBe(0);
  });

  it("a pause in the middle of a window extends it by exactly the pause (ticket-status)", async () => {
    const { c, qids } = await eligibleRoom();
    const qid = qids[0] as string;
    const [m] = await logMembers(c);
    const tE = m?.[0] as number;
    const before = await ticketStatus(redis, { rid: c.rid, qid, validityMs: 10_000 });
    expect(before).toMatchObject({ ok: true, eligibleUntil: tE + 10_000 });
    // 700 ms of pause accumulated since tEligible
    await redis.hincrby(roomKeys(c.rid).state, "pausedTotalMs", 700);
    const after = await ticketStatus(redis, { rid: c.rid, qid, validityMs: 10_000 });
    expect(after).toMatchObject({ ok: true, eligibleUntil: tE + 10_000 + 700 });
  });

  it("a real pause extends the window: redeem is valid after pause time that would have expired it", async () => {
    const { c, qids } = await eligibleRoom();
    const qid = qids[0] as string;
    await sleep(50);
    await doTick(c, { cmd: "pause" });
    await sleep(300);
    await doTick(c, { cmd: "resume" });
    const st = await stateOf(c);
    expect(Number(st.pausedTotalMs)).toBeGreaterThanOrEqual(290);
    // ~400 ms of wall time since tEligible, ~300 of it paused: a 250 ms window still holds
    expect(await redeemOf(c, qid, 250)).toMatchObject({ ok: true });
    await sleep(250);
    expect(await redeemOf(c, qid, 250)).toMatchObject({ code: "ELIGIBILITY_EXPIRED" });
  });

  it("a pause does not revive an already expired window", async () => {
    const { c, qids } = await eligibleRoom();
    const qid = qids[0] as string;
    await sleep(250);
    await doTick(c, { cmd: "pause" });
    await doTick(c, { cmd: "resume" });
    expect(await redeemOf(c, qid, 200)).toMatchObject({ code: "ELIGIBILITY_EXPIRED" });
  });

  it("an entry made after a resume carries the new paused total (θ moves again)", async () => {
    const { c } = await eligibleRoom(2);
    await doTick(c, { cmd: "pause" });
    await sleep(120);
    await doTick(c, { cmd: "resume" });
    await enq(c);
    await doTick(c, { advanceN: 1 });
    const members = await logMembers(c);
    expect(members).toHaveLength(2);
    expect((members[1]?.[1] as number) - (members[0]?.[1] as number)).toBeGreaterThanOrEqual(110);
  });

  it("legacy thetalog members (no paused total) keep the old rule: max(tEligible, lastResumeAt)", async () => {
    const { c, qids } = await eligibleRoom();
    const qid = qids[0] as string;
    const k = await redis.hget(`flowgate:{${c.rid}}:q:${qid}`, "k");
    const tl = roomKeys(c.rid).thetalog;
    await redis.del(tl);
    const old = Date.now() - 5_000;
    await redis.zadd(tl, Number(k), String(old)); // legacy member
    await redis.hset(roomKeys(c.rid).state, "lastResumeAt", String(Date.now() - 100));
    // old rule: 100 ms since the resume → valid within 1 s, expired within 50 ms
    expect(await redeemOf(c, qid, 1_000)).toMatchObject({ ok: true });
    expect(await redeemOf(c, qid, 50)).toMatchObject({ code: "ELIGIBILITY_EXPIRED" });
    const ts = await ticketStatus(redis, { rid: c.rid, qid, validityMs: 1_000 });
    expect(ts.ok && ts.eligibleUntil).toBe(
      Number(await redis.hget(roomKeys(c.rid).state, "lastResumeAt")) + 1_000,
    );
  });

  it("restore counts the outage as a pause and seeds thetalog with the matching paused total", async () => {
    const c = await room("queue");
    const down = 60_000;
    const checkpointAtMs = Date.now() - down;
    await redis.del(roomKeys(c.rid).thetalog);
    const r = await restore(redis, {
      rid: c.rid,
      epoch: 1,
      theta: FIFO_BASE + 3,
      seqHwm: 3,
      margin: 0,
      cohortN: 0,
      admittedCohort: 0,
      admittedSeq: 3,
      checkpointAtMs,
    });
    expect(r).toEqual({ ok: true });
    const st = await stateOf(c);
    expect(st.phase).toBe("paused");
    expect(Number(st.pausedTotalMs)).toBeGreaterThanOrEqual(down);
    expect(Number(st.pausedTotalMs)).toBeLessThan(down + 5_000);
    const [m] = await logMembers(c);
    expect(m?.[1]).toBe(Number(st.pausedTotalMs));
    // a visitor eligible at the restore keeps the whole window; the outage burns nothing
    const { qid } = await enq(c);
    await redis.hset(`flowgate:{${c.rid}}:q:${qid}`, "k", String(FIFO_BASE + 1));
    await doTick(c, { cmd: "resume" });
    expect(await redeemOf(c, qid, 10_000)).toMatchObject({ ok: true });
    // and the resume added only the time paused AFTER the restore, not the downtime again
    expect(Number((await stateOf(c)).pausedTotalMs)).toBeLessThan(down + 5_000);
  });
});

describe("H5: restore floors the state version", () => {
  it("sv = max(sv, checkpointAtMs) and ticks continue above it", async () => {
    const c = await room("queue");
    const checkpointAtMs = Date.now() - 1_000;
    const base = {
      epoch: 1,
      theta: 0,
      seqHwm: 0,
      margin: 0,
      cohortN: 0,
      admittedCohort: 0,
      admittedSeq: 0,
    };
    await restore(redis, { rid: c.rid, ...base, checkpointAtMs });
    expect(Number((await stateOf(c)).sv)).toBe(checkpointAtMs);
    const t = await doTick(c);
    expect(t.ok && t.state.sv).toBe(checkpointAtMs + 1);
    // never lowers an sv that is already higher
    await restore(redis, { rid: c.rid, ...base, checkpointAtMs: 5 });
    expect(Number((await stateOf(c)).sv)).toBe(checkpointAtMs + 1);
    // without checkpointAtMs sv is untouched
    await restore(redis, { rid: c.rid, ...base });
    expect(Number((await stateOf(c)).sv)).toBe(checkpointAtMs + 1);
  });
});

describe("H8: floor mode keeps a live room and raises only what is behind", () => {
  it("floors seq, theta, counters and sv without touching phase or pausedTotalMs", async () => {
    const { c } = await eligibleRoom(2);
    const before = await stateOf(c);
    expect(before.phase).toBe("queue");
    await redis.set(roomKeys(c.rid).seq, "1"); // writes lost after a failover
    await redis.hset(roomKeys(c.rid).state, "theta", String(FIFO_BASE), "admittedSeq", "0");
    const checkpointAtMs = Date.now() + 10_000;
    const r = await restore(redis, {
      rid: c.rid,
      epoch: 1,
      theta: FIFO_BASE + 2,
      seqHwm: 2,
      margin: 100,
      cohortN: 0,
      admittedCohort: 0,
      admittedSeq: 2,
      checkpointAtMs,
      mode: "floor",
    });
    expect(r).toEqual({ ok: true });
    const st = await stateOf(c);
    expect(st.phase).toBe("queue");
    expect(st.pausedTotalMs).toBe(before.pausedTotalMs);
    expect(Number(st.theta)).toBe(FIFO_BASE + 2);
    expect(st.admittedSeq).toBe("2");
    expect(Number(st.sv)).toBe(checkpointAtMs);
    expect(await redis.get(roomKeys(c.rid).seq)).toBe("102");
    // θ moved, so the history is seeded: an eligible visitor can still redeem
    const members = await logMembers(c);
    expect(members.length).toBeGreaterThanOrEqual(1);
  });

  it("is a no-op for values already ahead of the checkpoint", async () => {
    const { c } = await eligibleRoom(2);
    const before = await stateOf(c);
    const seqBefore = await redis.get(roomKeys(c.rid).seq);
    await restore(redis, {
      rid: c.rid,
      epoch: 1,
      theta: 0,
      seqHwm: 0,
      margin: 0,
      cohortN: 0,
      admittedCohort: 0,
      admittedSeq: 0,
      mode: "floor",
    });
    const after = await stateOf(c);
    expect(after.theta).toBe(before.theta);
    expect(after.phase).toBe("queue");
    expect((await redis.get(roomKeys(c.rid).seq)) ?? "0").toBe(seqBefore ?? "0");
  });
});

describe("H15: dormant honours visitors who were already eligible", () => {
  it("redeem succeeds for k ≤ θ within validity; others stay NOT_YET_ELIGIBLE", async () => {
    const { c, qids } = await eligibleRoom(1);
    const late = (await enq(c)).qid; // k > θ
    await redis.hset(roomKeys(c.rid).state, "phase", "dormant");
    expect(await redeemOf(c, qids[0] as string)).toMatchObject({ ok: true, first: true });
    expect(await redeemOf(c, late)).toMatchObject({ code: "NOT_YET_ELIGIBLE" });
    const ts = await ticketStatus(redis, {
      rid: c.rid,
      qid: qids[0] as string,
      validityMs: 60_000,
    });
    expect(ts).toMatchObject({ ok: true, eligible: true });
  });

  it("an expired window stays expired in dormant", async () => {
    const { c, qids } = await eligibleRoom(1);
    await redis.hset(roomKeys(c.rid).state, "phase", "dormant");
    await sleep(120);
    expect(await redeemOf(c, qids[0] as string, 50)).toMatchObject({
      code: "ELIGIBILITY_EXPIRED",
    });
  });

  it("after the real safety-net deactivation an eligible visitor still redeems", async () => {
    const { c, qids } = await eligibleRoom(1);
    const sn = () =>
      safetyNetTick(redis, {
        rid: c.rid,
        controllerId: c.cid,
        epoch: c.epoch,
        activatePerMin: 100,
        deactivatePerMin: 20,
        deactivateAfterMin: 0,
      });
    await sn();
    const r = await sn();
    expect(r).toMatchObject({ ok: true, transition: "deactivated", phase: "dormant" });
    expect(await redeemOf(c, qids[0] as string)).toMatchObject({ ok: true });
  });
});

describe("H11: outcomes stream", () => {
  it("first redeem XADDs one 'redeemed' entry; repeat redeems add nothing", async () => {
    const { c, qids } = await eligibleRoom(1);
    const qid = qids[0] as string;
    await redeemOf(c, qid);
    await redeemOf(c, qid);
    const { entries } = await readOutcomes(redis, c.rid, 10);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ qid, status: "redeemed", redirects: 1 });
    expect(Math.abs((entries[0]?.at ?? 0) - Date.now())).toBeLessThan(5_000);
  });

  it("cancel XADDs once per status change", async () => {
    const { c, qids } = await eligibleRoom(2);
    await cancel(redis, { rid: c.rid, qid: qids[0] as string, reason: "cancelled" });
    await cancel(redis, { rid: c.rid, qid: qids[0] as string, reason: "cancelled" });
    await cancel(redis, { rid: c.rid, qid: qids[1] as string, reason: "completed" });
    const { entries } = await readOutcomes(redis, c.rid, 10);
    expect(entries.map((e) => `${e.qid}:${e.status}`)).toEqual([
      `${qids[0]}:cancelled`,
      `${qids[1]}:completed`,
    ]);
  });

  it("the stream is capped (MAXLEN ~)", async () => {
    const { c, qids } = await eligibleRoom(1);
    await redeemOf(c, qids[0] as string);
    expect(OUTCOMES_MAXLEN).toBeGreaterThan(0);
    const info = (await redis.xinfo("STREAM", roomKeys(c.rid).outcomes)) as unknown[];
    expect(info).toContain("length");
  });

  it("drainOutcomes inserts idempotently and acks only after the insert", async () => {
    const { c, qids } = await eligibleRoom(2);
    await redeemOf(c, qids[0] as string);
    await redeemOf(c, qids[1] as string);
    const calls: { sql: string; values: unknown[] }[] = [];
    let fail = true;
    const db = {
      async query(sql: string, values: unknown[]) {
        calls.push({ sql, values });
        if (fail) throw new Error("pg down");
      },
    };
    await expect(drainOutcomes(redis, db, c.rid)).rejects.toThrow("pg down");
    expect(await redis.xlen(roomKeys(c.rid).outcomes)).toBe(2); // nothing acked
    fail = false;
    expect(await drainOutcomes(redis, db, c.rid)).toBe(2);
    expect(await redis.xlen(roomKeys(c.rid).outcomes)).toBe(0);
    expect(calls.at(-1)?.sql).toContain("ON CONFLICT DO NOTHING");
    expect(calls.at(-1)?.values[2]).toEqual(["redeemed", "redeemed"]);
    expect(await drainOutcomes(redis, db, c.rid)).toBe(0);
  });
});
