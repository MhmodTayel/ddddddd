import { FIFO_BASE } from "@flowgate/protocol";
import {
  createRoom,
  deleteRoom,
  enqueue,
  itemKey,
  registerScripts,
  roomKeys,
} from "@flowgate/redis-scripts";
import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Api, makeApi, roomBody, uid } from "./helpers.ts";

let api: Api;
let redis: Redis;
const rooms: string[] = [];

beforeAll(async () => {
  api = await makeApi();
  redis = new Redis(api.cfg.redisUrl);
  registerScripts(redis);
});
afterAll(async () => {
  for (const r of rooms) await deleteRoom(redis, r);
  await api.app.close();
  redis.disconnect();
});

async function mkRoom(phase: "pre" | "queue") {
  const id = uid("vis");
  rooms.push(id);
  expect((await api.call("POST", "/rooms", "roomEditor", roomBody(id))).status).toBe(201);
  await createRoom(redis, id, { phase });
  return id;
}
const join = async (rid: string, over: { idh?: string; kRand?: number } = {}) => {
  const qid = uid("q");
  const r = await enqueue(redis, {
    rid,
    qid,
    kRand: over.kRand ?? 1000 + Math.floor(Math.random() * 1e9),
    tgt: "https://example.com/book/",
    ...(over.idh ? { idh: over.idh } : {}),
    itemTtlMs: 60_000,
  });
  expect(r.ok).toBe(true);
  return qid;
};
const get = (rid: string, qid: string, who: "operator" | "viewer" | "admin" = "operator") =>
  api.call("GET", `/rooms/${rid}/visitors/${qid}`, who);

describe("GET /rooms/:id/visitors/:qid", () => {
  it("FIFO lane: waiting with usersAhead from rank, never exposes identity hashes", async () => {
    const rid = await mkRoom("queue");
    const a = await join(rid);
    const b = await join(rid, { idh: "SECRET-HASH" });
    const c = await join(rid);
    const r = await get(rid, c);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      rid,
      qid: c,
      status: "waiting",
      lane: "fifo",
      usersAhead: 2,
      identityBound: false,
      eligibleUntil: null,
    });
    expect(new Date(r.body.joinedAt).getTime()).toBeGreaterThan(Date.now() - 60_000);
    const bound = await get(rid, b);
    expect(bound.body.identityBound).toBe(true);
    expect(JSON.stringify(bound.body)).not.toContain("SECRET-HASH");
    expect(Object.keys(bound.body).sort()).toEqual(
      [
        "eligibleUntil",
        "identityBound",
        "joinedAt",
        "lane",
        "qid",
        "rid",
        "status",
        "usersAhead",
      ].sort(),
    );
    expect((await get(rid, a)).body.usersAhead).toBe(0);
  });

  it("cohort lane (before T0)", async () => {
    const rid = await mkRoom("pre");
    const a = await join(rid, { kRand: 100 });
    const b = await join(rid, { kRand: 200 });
    const r = await get(rid, b);
    // H10: the pre-T0 cohort rank is hidden (it is the random-draw order).
    expect(r.body).toMatchObject({ status: "waiting", lane: "cohort", usersAhead: null });
    expect((await get(rid, a)).body.usersAhead).toBeNull();
  });

  it("cohort rank is shown again once the room is in the queue phase", async () => {
    const rid = await mkRoom("pre");
    await join(rid, { kRand: 100 });
    const b = await join(rid, { kRand: 200 });
    await redis.hset(roomKeys(rid).state, "phase", "queue");
    expect((await get(rid, b)).body).toMatchObject({ lane: "cohort", usersAhead: 1 });
  });

  it("audits every lookup (GET included)", async () => {
    const rid = await mkRoom("queue");
    const qid = await join(rid);
    await get(rid, qid);
    const items = (await api.call("GET", `/audit?entity=room&entityId=${rid}`, "admin")).body.items;
    expect(items.filter((i: { action: string }) => i.action === "visitor.lookup")).toHaveLength(1);
    expect(items.find((i: { action: string }) => i.action === "visitor.lookup")).toMatchObject({
      actor: "omar",
      after: { qid, status: "waiting", lane: "fifo" },
    });
  });

  it("eligible → expired → redeemed; unknown qid and unknown room", async () => {
    const rid = await mkRoom("queue");
    const qid = await join(rid);
    const k = FIFO_BASE + 1;
    await redis.hset(roomKeys(rid).state, "theta", String(k));
    await redis.zadd(roomKeys(rid).thetalog, String(k), String(Date.now()));
    const el = await get(rid, qid);
    expect(el.body.status).toBe("eligible");
    expect(new Date(el.body.eligibleUntil).getTime()).toBeGreaterThan(Date.now());
    await redis.del(roomKeys(rid).thetalog);
    await redis.zadd(roomKeys(rid).thetalog, String(k), String(Date.now() - 3_600_000));
    expect((await get(rid, qid)).body.status).toBe("expired");
    await redis.hset(itemKey(rid, qid), "status", "redeemed");
    expect((await get(rid, qid)).body).toMatchObject({ status: "redeemed", usersAhead: null });

    const unknown = await get(rid, "does-not-exist");
    expect(unknown.status).toBe(200);
    expect(unknown.body).toMatchObject({
      status: "unknown",
      lane: null,
      usersAhead: null,
      identityBound: false,
    });
    expect((await get("nope-room", qid)).status).toBe(404);
    expect((await get(rid, "bad qid!")).status).toBe(422);
  });

  it("room without state still answers for an existing item", async () => {
    const rid = await mkRoom("queue");
    const qid = await join(rid);
    await redis.del(roomKeys(rid).state);
    const r = await get(rid, qid);
    expect(r.body).toMatchObject({ status: "waiting", lane: "fifo", usersAhead: null });
  });

  it("permissions: viewer 403, anonymous 401, operator and admin allowed", async () => {
    const rid = await mkRoom("queue");
    const qid = await join(rid);
    expect((await get(rid, qid, "viewer")).status).toBe(403);
    expect((await api.call("GET", `/rooms/${rid}/visitors/${qid}`, null)).status).toBe(401);
    expect((await get(rid, qid, "admin")).status).toBe(200);
  });
});

describe("POST /rooms/:id/visitors/:qid/cancel", () => {
  it("cancels the item, bumps the counter, audits with reason and tenant, returns the lookup", async () => {
    const rid = await mkRoom("queue");
    const qid = await join(rid);
    const r = await api.call("POST", `/rooms/${rid}/visitors/${qid}/cancel`, "operator", {
      reason: "  duplicate purchase, customer called  ",
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: "cancelled", qid, usersAhead: null });
    expect(await redis.hget(itemKey(rid, qid), "status")).toBe("cancelled");
    expect(await redis.hget(roomKeys(rid).state, "cancelled")).toBe("1");
    const audit = (await api.call("GET", `/audit?entity=room&entityId=${rid}`, "admin")).body
      .items[0];
    expect(audit).toMatchObject({
      actor: "omar",
      action: "visitor.cancel",
      after: { qid, reason: "duplicate purchase, customer called", previous: "waiting" },
    });
    // idempotent: a second cancel is fine and does not double count
    expect(
      (await api.call("POST", `/rooms/${rid}/visitors/${qid}/cancel`, "operator", { reason: "x" }))
        .status,
    ).toBe(200);
    expect(await redis.hget(roomKeys(rid).state, "cancelled")).toBe("1");
  });

  it("requires a reason (422), an existing item (404) and visitors.cancel (403)", async () => {
    const rid = await mkRoom("queue");
    const qid = await join(rid);
    const url = `/rooms/${rid}/visitors/${qid}/cancel`;
    expect((await api.call("POST", url, "operator", {})).status).toBe(422);
    expect((await api.call("POST", url, "operator", { reason: "  " })).status).toBe(422);
    expect((await api.call("POST", url, "operator", { reason: "x".repeat(501) })).status).toBe(422);
    expect((await api.call("POST", url, "operator")).status).toBe(422);
    expect(await redis.hget(itemKey(rid, qid), "status")).toBe("waiting");
    expect(
      (await api.call("POST", `/rooms/${rid}/visitors/ghost/cancel`, "operator", { reason: "x" }))
        .status,
    ).toBe(404);
    expect((await api.call("POST", url, "roomEditor", { reason: "x" })).status).toBe(403);
  });
});
