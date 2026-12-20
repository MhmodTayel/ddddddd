import { FIFO_BASE } from "@flowgate/protocol";
import type { Redis } from "ioredis";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { deleteRoom, itemKey, rank, ticketStatus } from "../src/index.ts";
import { connect, doTick, enq, newQid, setupRoom, sleep } from "./helpers.ts";

let redis: Redis;
const rooms: string[] = [];
const room = async (phase: Parameters<typeof setupRoom>[1] = "pre") => {
  const c = await setupRoom(redis, phase);
  rooms.push(c.rid);
  return c;
};

beforeAll(() => {
  redis = connect();
});
afterEach(async () => {
  for (const r of rooms.splice(0)) await deleteRoom(redis, r);
});
afterAll(async () => {
  redis.disconnect();
});

const status = (rid: string, qid: string, validityMs = 60_000) =>
  ticketStatus(redis, { rid, qid, validityMs });

describe("ticket-status", () => {
  it("unknown qid is INVALID_TICKET", async () => {
    const c = await room();
    const r = await status(c.rid, newQid());
    expect(r).toMatchObject({ ok: false, code: "INVALID_TICKET" });
  });

  it("cohort ticket before T0: ahead is null, not eligible", async () => {
    const c = await room("pre");
    const { qid } = await enq(c);
    const r = await status(c.rid, qid);
    expect(r).toMatchObject({
      ok: true,
      status: "waiting",
      ahead: null,
      eligible: false,
      eligibleUntil: null,
    });
  });

  it("cohort ticket after T0: exact ahead matches rank.lua", async () => {
    const c = await room("pre");
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) ids.push((await enq(c)).qid);
    await doTick(c, { cmd: "queue" });
    await doTick(c, { advanceN: 2 });
    for (const qid of ids) {
      const s = await status(c.rid, qid);
      const k = await rank(redis, { rid: c.rid, qid });
      expect(s.ok && k.ok && s.ahead).toBe(k.ok ? k.ahead : -1);
    }
  });

  it("FIFO ticket: ahead counts cohort remainder plus earlier FIFO items", async () => {
    const c = await room("pre");
    for (let i = 0; i < 3; i++) await enq(c);
    await doTick(c, { cmd: "queue" });
    const a = await enq(c);
    const b = await enq(c);
    const sa = await status(c.rid, a.qid);
    const sb = await status(c.rid, b.qid);
    expect(sa.ok && sa.ahead).toBe(3);
    expect(sb.ok && sb.k).toBeGreaterThan(FIFO_BASE);
    expect(sb.ok && sb.ahead).toBe(4);
  });

  it("eligible ticket reports eligibleUntil = tEligible + validity", async () => {
    const c = await room("pre");
    const { qid } = await enq(c);
    await doTick(c, { cmd: "queue" });
    const before = await status(c.rid, qid);
    expect(before.ok && before.eligible).toBe(false);
    await doTick(c, { advanceN: 1 });
    const s = await status(c.rid, qid, 90_000);
    expect(s.ok).toBe(true);
    if (!s.ok) return;
    expect(s.eligible).toBe(true);
    expect(s.eligibleUntil).not.toBeNull();
    expect((s.eligibleUntil as number) - 90_000).toBeLessThanOrEqual(s.now);
    expect((s.eligibleUntil as number) - 90_000).toBeGreaterThan(s.now - 5000);
  });

  it("paused: eligible but the clock is stopped; resume restarts it", async () => {
    const c = await room("pre");
    const { qid } = await enq(c);
    await doTick(c, { cmd: "queue" });
    await doTick(c, { advanceN: 1 });
    await doTick(c, { cmd: "pause" });
    const p = await status(c.rid, qid);
    expect(p).toMatchObject({ ok: true, eligible: true, eligibleUntil: null });
    await sleep(20);
    await doTick(c, { cmd: "resume" });
    const r = await status(c.rid, qid, 60_000);
    expect(r.ok && r.eligibleUntil).not.toBeNull();
    if (r.ok) expect((r.eligibleUntil as number) - 60_000).toBeGreaterThan(r.now - 5000);
  });

  it("reports cancelled status", async () => {
    const c = await room("pre");
    const { qid } = await enq(c);
    await redis.hset(itemKey(c.rid, qid), "status", "cancelled");
    const s = await status(c.rid, qid);
    expect(s).toMatchObject({ ok: true, status: "cancelled" });
  });

  it("cohort item missing from the cohort set is INVALID_TICKET", async () => {
    const c = await room("pre");
    const { qid } = await enq(c);
    await redis.zrem(`flowgate:{${c.rid}}:cohort`, qid);
    expect(await status(c.rid, qid)).toMatchObject({ ok: false, code: "INVALID_TICKET" });
  });
});
