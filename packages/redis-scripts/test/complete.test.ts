import type { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { complete, deleteRoom, itemKey, roomKeys } from "../src/index.ts";
import { connect, enq, setupRoom } from "./helpers.ts";

let redis: Redis;
const rooms: string[] = [];
beforeAll(() => {
  redis = connect();
});
afterAll(async () => {
  for (const rid of rooms) await deleteRoom(redis, rid);
  await redis.quit();
});

const room = async (phase: "pre" | "queue" = "pre") => {
  const c = await setupRoom(redis, phase);
  rooms.push(c.rid);
  return c;
};

describe("complete.lua (order.completed)", () => {
  it("marks a redeemed item completed and frees its active slot and notify opt-in", async () => {
    const c = await room();
    const k = roomKeys(c.rid);
    const { qid } = await enq(c);
    await redis.hset(itemKey(c.rid, qid), "status", "redeemed");
    await redis.zadd(k.active, Date.now(), qid);
    await redis.zadd(k.notify, 5, qid);
    expect(await complete(redis, { rid: c.rid, qid })).toEqual({ ok: true, was: "redeemed" });
    expect(await redis.hget(itemKey(c.rid, qid), "status")).toBe("completed");
    expect(await redis.zscore(k.active, qid)).toBeNull();
    expect(await redis.zscore(k.notify, qid)).toBeNull();
  });

  it("cancels a waiting item and removes it from the cohort", async () => {
    const c = await room();
    const { qid } = await enq(c);
    const k = roomKeys(c.rid);
    expect(await redis.zscore(k.cohort, qid)).not.toBeNull();
    expect(await complete(redis, { rid: c.rid, qid })).toEqual({ ok: true, was: "waiting" });
    expect(await redis.hget(itemKey(c.rid, qid), "status")).toBe("cancelled");
    expect(await redis.zscore(k.cohort, qid)).toBeNull();
  });

  it("is idempotent and reports a missing item", async () => {
    const c = await room();
    const { qid } = await enq(c);
    await redis.hset(itemKey(c.rid, qid), "status", "redeemed");
    await complete(redis, { rid: c.rid, qid });
    expect(await complete(redis, { rid: c.rid, qid })).toEqual({ ok: true, was: "completed" });
    expect(await redis.hget(itemKey(c.rid, qid), "status")).toBe("completed");
    expect(await complete(redis, { rid: c.rid, qid: "ghost" })).toEqual({
      ok: true,
      was: "missing",
    });
  });
});
