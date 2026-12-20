import { FIFO_BASE } from "@flowgate/protocol";
import { afterAll, describe, expect, it } from "vitest";
import { configPush, itemKey, notifyPop, roomKeys, tick } from "../src/index.ts";
import { connect, deleteRoom, doTick, enq, setupRoom } from "./helpers.ts";

const redis = connect();
const rids: string[] = [];
afterAll(async () => {
  for (const rid of rids) await deleteRoom(redis, rid);
  redis.disconnect();
});

describe("notify-pop.lua", () => {
  it("pops opt-ins up to the horizon in k order, with their uid, and removes only those", async () => {
    const c = await setupRoom(redis, "queue");
    rids.push(c.rid);
    const k = roomKeys(c.rid);
    const mk = async (qid: string, score: number, uid: string | null) => {
      await redis.hset(
        itemKey(c.rid, qid),
        uid === null ? { k: String(score) } : { k: String(score), uid },
      );
      await redis.zadd(k.notify, score, qid);
    };
    await mk("a", 100, "user-a");
    await mk("b", 200, "user-b");
    await mk("gone", 150, null); // item hash without uid (expired / lost): popped with uid ""
    await mk("fifo", FIFO_BASE + 5, "user-f"); // exact above 2^52
    await mk("far", FIFO_BASE + 500, "user-far");

    let got = await notifyPop(redis, { rid: c.rid, horizon: 200, max: 10 });
    expect(got).toEqual([
      { qid: "a", uid: "user-a", k: 100 },
      { qid: "gone", uid: "", k: 150 },
      { qid: "b", uid: "user-b", k: 200 },
    ]);
    got = await notifyPop(redis, { rid: c.rid, horizon: FIFO_BASE + 5, max: 10 });
    expect(got).toEqual([{ qid: "fifo", uid: "user-f", k: FIFO_BASE + 5 }]);
    expect(await notifyPop(redis, { rid: c.rid, horizon: FIFO_BASE + 5, max: 10 })).toEqual([]);
    // max is honoured (and capped at 500); the rest stays for the next sweep
    got = await notifyPop(redis, { rid: c.rid, horizon: FIFO_BASE + 1000, max: 0 });
    expect(got).toEqual([]);
    expect(await redis.zcard(k.notify)).toBe(1);
    got = await notifyPop(redis, { rid: c.rid, horizon: FIFO_BASE + 1000, max: 1000 });
    expect(got.map((g) => g.qid)).toEqual(["far"]);
  });
});

describe("tick ARGV 12 dynOutflow", () => {
  it("persists the effective outflow in the state hash; empty leaves it unchanged", async () => {
    const c = await setupRoom(redis, "queue");
    rids.push(c.rid);
    await enq(c);
    const base = {
      rid: c.rid,
      controllerId: c.cid,
      epoch: c.epoch,
      advanceN: 0,
      refillTokens: 0,
      bucketCap: 100,
      ratePerMs: 0.01,
      maxLogEntries: 100,
    };
    const a = await tick(redis, { ...base, dynOutflowPerMin: 337.5 });
    if (!a.ok) throw new Error("tick failed");
    expect(a.state.raw.dynOutflow).toBe("337.5");
    const b = await doTick(c); // no dynOutflowPerMin → unchanged
    if (!b.ok) throw new Error("tick failed");
    expect(b.state.raw.dynOutflow).toBe("337.5");
    const d = await tick(redis, { ...base, dynOutflowPerMin: 90 });
    if (!d.ok) throw new Error("tick failed");
    expect(await redis.hget(roomKeys(c.rid).state, "dynOutflow")).toBe("90");
    // wave 7 (#126): ARGV 13 persists the published base; omitted = unchanged
    expect(await redis.hget(roomKeys(c.rid).state, "dynOutflowBase")).toBeNull();
    await tick(redis, { ...base, dynOutflowPerMin: 90, dynOutflowBase: 120 });
    expect(await redis.hget(roomKeys(c.rid).state, "dynOutflowBase")).toBe("120");
    await tick(redis, { ...base, dynOutflowPerMin: 91 });
    expect(await redis.hget(roomKeys(c.rid).state, "dynOutflowBase")).toBe("120");
  });
});

describe("config-push.lua (review H14)", () => {
  const rid = `cfgpush-${Math.random().toString(36).slice(2, 10)}`;
  afterAll(async () => {
    await redis.del(roomKeys(rid).config);
  });
  const json = (version: number, tag = "x") => JSON.stringify({ rid, version, tag });

  it("writes when missing or newer; older and equal pushes are no-ops", async () => {
    expect(await configPush(redis, { rid, version: 3, json: json(3, "a") })).toBe(true);
    expect(await configPush(redis, { rid, version: 2, json: json(2, "old") })).toBe(false);
    expect(await configPush(redis, { rid, version: 3, json: json(3, "equal") })).toBe(false);
    expect(JSON.parse((await redis.get(roomKeys(rid).config)) as string).tag).toBe("a");
    expect(await configPush(redis, { rid, version: 4, json: json(4, "new") })).toBe(true);
    expect(JSON.parse((await redis.get(roomKeys(rid).config)) as string).tag).toBe("new");
  });

  it("overwrites an unreadable stored value", async () => {
    await redis.set(roomKeys(rid).config, "garbage");
    expect(await configPush(redis, { rid, version: 1, json: json(1, "fix") })).toBe(true);
  });
});
