import { getRoom, makePool } from "@flowgate/db";
import { acquireLease, createRoom, registerScripts, roomKeys, tick } from "@flowgate/redis-scripts";
import { Redis } from "ioredis";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RedisRouter } from "../src/redis/redis-router.ts";
import { RoomPublisher } from "../src/rooms/publisher.ts";
import { type Api, makeApi, roomBody, uid } from "./helpers.ts";

let api: Api;
let redis: Redis;
let pool: Pool;

beforeAll(async () => {
  api = await makeApi();
  redis = new Redis(api.cfg.redisUrl);
  registerScripts(redis);
  pool = makePool(api.cfg.databaseUrl, 3);
});
afterAll(async () => {
  await api.app.close();
  redis.disconnect();
  await pool.end();
});

const IF0 = { "if-match": '"0"' };
const IF1 = { "if-match": '"1"' };

const mkRoom = async (over: Record<string, unknown> = {}) => {
  const id = uid("room");
  const r = await api.call("POST", "/rooms", "roomEditor", roomBody(id, over));
  expect(r.status).toBe(201);
  return id;
};

const auditActions = async (rid: string) =>
  (await api.call("GET", `/audit?entity=room&entityId=${rid}`, "admin")).body.items.map(
    (e: { action: string }) => e.action,
  );

describe("auth", () => {
  it("401 without token, problem+json body", async () => {
    const r = await api.call("GET", "/rooms", null);
    expect(r.status).toBe(401);
    expect(r.headers["content-type"]).toContain("application/problem+json");
    expect(r.body).toMatchObject({ status: 401, code: "UNAUTHENTICATED" });
  });
  it("401 for an unknown token", async () => {
    const res = await api.app.inject({
      url: "/admin/v1/rooms",
      headers: { authorization: "Bearer nope" },
    });
    expect(res.statusCode).toBe(401);
  });
  it("403 for a role without the permission", async () => {
    const r = await api.call("POST", "/rooms", "viewer", roomBody(uid("room")));
    expect(r.status).toBe(403);
    expect(r.body.code).toBe("FORBIDDEN");
    expect((await api.call("GET", "/rooms", "viewer")).status).toBe(200);
    expect((await api.call("GET", "/audit", "viewer")).status).toBe(403);
  });
  it("/me and /healthz", async () => {
    const me = await api.call("GET", "/me", "operator");
    expect(me.body).toMatchObject({ id: "omar", roles: ["operator"] });
    const h = await api.app.inject({ url: "/healthz" });
    expect(h.statusCode).toBe(200);
  });
  it("CORS: allows configured origins only", async () => {
    const ok = await api.app.inject({
      method: "OPTIONS",
      url: "/admin/v1/rooms",
      headers: {
        origin: "http://localhost:5174",
        "access-control-request-method": "PATCH",
        "access-control-request-headers": "authorization,if-match",
      },
    });
    expect(ok.headers["access-control-allow-origin"]).toBe("http://localhost:5174");
    const bad = await api.app.inject({
      method: "OPTIONS",
      url: "/admin/v1/rooms",
      headers: { origin: "http://evil.example", "access-control-request-method": "GET" },
    });
    expect(bad.headers["access-control-allow-origin"]).toBeUndefined();
  });
  it("unknown route is a problem+json 404", async () => {
    const r = await api.call("GET", "/nope", "admin");
    expect(r.status).toBe(404);
    expect(r.body.code).toBe("NOT_FOUND");
  });
});

describe("room create / read", () => {
  it("creates with defaults, revision 0, draft, dirty", async () => {
    const id = uid("room");
    const r = await api.call("POST", "/rooms", "roomEditor", roomBody(id));
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({
      status: "draft",
      revision: 0,
      publishedVersion: null,
      dirty: true,
      updatedBy: "rana",
    });
    expect(r.body.draft).toMatchObject({
      id,
      mode: "scheduled",
      tickMs: 1000,
      defaultLocale: "ar",
      session: { validityMin: 20, mode: "f" },
    });
    expect((await api.call("GET", `/rooms/${id}`, "viewer")).body.draft.id).toBe(id);
  });
  it("409 on duplicate id", async () => {
    const id = await mkRoom();
    const r = await api.call("POST", "/rooms", "roomEditor", roomBody(id));
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("CONFLICT");
  });
  it("404 for an unknown room", async () => {
    expect((await api.call("GET", "/rooms/missing-room", "viewer")).status).toBe(404);
  });
  it("422 with issues for invalid input", async () => {
    const bad = await api.call(
      "POST",
      "/rooms",
      "roomEditor",
      roomBody("Bad_ID", {
        outflowPerMin: 0,
        tickMs: 10,
        powDiffX: 1,
        targetAllowlist: ["http://evil.example.com/"],
        schedule: {
          prequeueStartAt: null,
          startAt: "2030-01-02T00:00:00Z",
          endAt: "2030-01-01T00:00:00Z",
          timezone: "Africa/Cairo",
        },
      }),
    );
    expect(bad.status).toBe(422);
    const paths = bad.body.issues.map((i: { path: string }) => i.path);
    expect(paths).toEqual(
      expect.arrayContaining(["id", "outflowPerMin", "tickMs", "powDiffX", "targetAllowlist"]),
    );
    const order = await api.call(
      "POST",
      "/rooms",
      "roomEditor",
      roomBody(uid("room"), {
        schedule: {
          prequeueStartAt: null,
          startAt: "2030-01-02T00:00:00Z",
          endAt: "2030-01-01T00:00:00Z",
          timezone: "Africa/Cairo",
        },
      }),
    );
    expect(order.body.issues[0]).toMatchObject({ path: "schedule.startAt", code: "order" });
  });
  it("422 when required fields are missing, queueNumberValidity < 3 x poll, unknown layout", async () => {
    const r = await api.call("POST", "/rooms", "roomEditor", { id: uid("room") });
    expect(r.body.issues.map((i: { path: string }) => i.path)).toEqual(
      expect.arrayContaining(["displayName", "outflowPerMin"]),
    );
    const v = await api.call(
      "POST",
      "/rooms",
      "roomEditor",
      roomBody(uid("room"), { pollAfterSec: 30, queueNumberValiditySec: 60 }),
    );
    expect(v.status).toBe(422);
    const l = await api.call(
      "POST",
      "/rooms",
      "roomEditor",
      roomBody(uid("room"), { layoutId: "lay-missing" }),
    );
    expect(l.body.issues[0].code).toBe("unknown_layout");
  });
  it("lists with q and status filters, phase from Redis", async () => {
    const id = await mkRoom();
    await createRoom(redis, id, { phase: "queue" });
    const r = await api.call("GET", `/rooms?q=${id}&status=draft`, "viewer");
    expect(r.body.items).toHaveLength(1);
    expect(r.body.items[0]).toMatchObject({ id, status: "draft", phase: "queue" });
    const none = await api.call("GET", `/rooms?q=${id}&status=published`, "viewer");
    expect(none.body.items).toHaveLength(0);
    expect((await api.call("GET", "/rooms?status=bogus", "viewer")).status).toBe(422);
  });
});

describe("room PATCH / If-Match / publish / dirty", () => {
  it("increments revision and sets updatedBy; stale If-Match → 409", async () => {
    const id = await mkRoom();
    const ok = await api.call(
      "PATCH",
      `/rooms/${id}`,
      "admin",
      { outflowPerMin: 900, displayName: { en: "X", ar: "س" } },
      { "if-match": '"0"' },
    );
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ revision: 1, updatedBy: "adam" });
    expect(ok.body.draft.outflowPerMin).toBe(900);
    const stale = await api.call(
      "PATCH",
      `/rooms/${id}`,
      "admin",
      { outflowPerMin: 100 },
      {
        "if-match": '"0"',
      },
    );
    expect(stale.status).toBe(409);
    expect((await api.call("GET", `/rooms/${id}`, "admin")).body.draft.outflowPerMin).toBe(900);
    const again = await api.call(
      "PATCH",
      `/rooms/${id}`,
      "admin",
      { outflowPerMin: 100 },
      {
        "if-match": '"1"',
      },
    );
    expect(again.body.revision).toBe(2);
  });
  it("rejects id change, bad If-Match and invalid values", async () => {
    const id = await mkRoom();
    expect(
      (await api.call("PATCH", `/rooms/${id}`, "admin", { id: "other-room" }, IF0)).status,
    ).toBe(422);
    expect(
      (await api.call("PATCH", `/rooms/${id}`, "admin", { tickMs: 1 }, { "if-match": "abc" }))
        .status,
    ).toBe(422);
    expect((await api.call("PATCH", `/rooms/${id}`, "admin", { tickMs: 1 }, IF0)).status).toBe(422);
    expect((await api.call("PATCH", `/rooms/${id}`, "operator", { tickMs: 500 }, IF0)).status).toBe(
      403,
    );
  });
  it("publish pushes to Redis; dirty tracks draft vs snapshot", async () => {
    const id = await mkRoom();
    const pub = await api.call("POST", `/rooms/${id}/publish`, "roomEditor");
    expect(pub.status).toBe(200);
    expect(pub.body).toMatchObject({ version: 1, redisPushed: true });
    expect(pub.body.hash).toMatch(/^[0-9a-f]{64}$/);
    const cfg = JSON.parse((await redis.get(roomKeys(id).config)) as string);
    expect(cfg).toMatchObject({ rid: id, version: 1, outflowPerMin: 600 });
    let d = (await api.call("GET", `/rooms/${id}`, "viewer")).body;
    expect(d).toMatchObject({ status: "published", publishedVersion: 1, dirty: false });
    expect(d.publishedAt).toBeTruthy();
    await api.call("PATCH", `/rooms/${id}`, "roomEditor", { outflowPerMin: 700 }, IF0);
    d = (await api.call("GET", `/rooms/${id}`, "viewer")).body;
    expect(d.dirty).toBe(true);
    const pub2 = await api.call("POST", `/rooms/${id}/publish`, "roomEditor");
    expect(pub2.body.version).toBe(2);
    expect((await api.call("GET", `/rooms/${id}`, "viewer")).body.dirty).toBe(false);
    const versions = await api.call("GET", `/rooms/${id}/versions`, "viewer");
    expect(versions.body.map((v: { version: number }) => v.version)).toEqual([2, 1]);
    expect(versions.body[0].publishedBy).toBe("rana");
  });
  it("publish needs rooms.publish; unknown room → 404", async () => {
    const id = await mkRoom();
    expect((await api.call("POST", `/rooms/${id}/publish`, "operator")).status).toBe(403);
    expect((await api.call("POST", "/rooms/nope-room/publish", "admin")).status).toBe(404);
  });
  it("retries the Redis push in the background when it failed", async () => {
    const id = await mkRoom();
    let failing = true;
    let sets = 0;
    // The config push is the `config-push` script (review H14), registered through defineCommand.
    const flaky = {
      defineCommand(name: string) {
        (this as Record<string, unknown>)[name] = async () => {
          if (name !== "fg_config_push") return ["OK"];
          sets++;
          if (failing) throw new Error("redis down");
          return ["OK", "1"];
        };
      },
      publish: async () => 1,
    } as unknown as Redis;
    const log = { info: () => undefined, warn: () => undefined, error: () => undefined };
    const router = { forRoom: async () => flaky } as unknown as RedisRouter;
    const pub = new RoomPublisher(pool, router, api.cfg, log as never);
    const r = await pub.publishDraft(id, "rana");
    expect(r).toMatchObject({ version: 1, redisPushed: false });
    failing = false;
    await expect.poll(() => sets, { timeout: 3000 }).toBeGreaterThan(1);
    pub.onModuleDestroy();
  });
});

describe("live view", () => {
  it("reads state, bucket, lease and seq after createRoom + a tick", async () => {
    const id = await mkRoom();
    await createRoom(redis, id, {
      phase: "queue",
      bucket: { tokens: 5, cap: 50, ratePerMs: 0.01 },
    });
    await redis.set(roomKeys(id).seq, "7");
    const lease = await acquireLease(redis, {
      rid: id,
      controllerId: "ctl-1",
      epoch: 3,
      ttlMs: 10_000,
    });
    expect(lease.ok).toBe(true);
    const t = await tick(redis, {
      rid: id,
      controllerId: "ctl-1",
      epoch: 3,
      advanceN: 0,
      refillTokens: 0,
      bucketCap: 50,
      ratePerMs: 0.01,
      maxLogEntries: 10,
    });
    expect(t.ok).toBe(true);
    const r = await api.call("GET", `/rooms/${id}/live`, "viewer");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      rid: id,
      phase: "queue",
      seq: 7,
      waiting: 7,
      bucketCap: 50,
      rateTargetPerMin: 600,
      controller: { holder: "ctl-1", epoch: 3 },
    });
    expect(r.body.lastTickAt).toBeGreaterThan(0);
    expect(r.body.tickAgeMs).toBeLessThan(10_000);
  });
  it("room without state hash → zeros, statePublished=false; unknown room → 404", async () => {
    const id = await mkRoom();
    const r = await api.call("GET", `/rooms/${id}/live`, "viewer");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      rid: id,
      redisInstance: "default",
      statePublished: false,
      phase: "idle",
      theta: 0,
      waiting: 0,
      controller: null,
      lastTickAt: null,
      tickAgeMs: null,
      t0At: null,
    });
    expect((await api.call("GET", "/rooms/nope-room/live", "viewer")).status).toBe(404);
  });
});

describe("commands, outflow, broadcast", () => {
  it("pushes commands onto the room's cmds list; post needs rooms.end", async () => {
    const id = await mkRoom();
    const ok = await api.call("POST", `/rooms/${id}/commands`, "operator", {
      cmd: "pause",
      reason: "incident",
    });
    expect(ok.status).toBe(202);
    const raw = await redis.lrange(roomKeys(id).cmds, 0, -1);
    expect(raw).toHaveLength(1);
    expect(JSON.parse(raw[0] as string)).toMatchObject({
      cmd: "pause",
      by: "omar",
      reason: "incident",
    });
    expect(typeof JSON.parse(raw[0] as string).at).toBe("number");
    const denied = await api.call("POST", `/rooms/${id}/commands`, "operator", { cmd: "post" });
    expect(denied.status).toBe(403);
    expect(await redis.llen(roomKeys(id).cmds)).toBe(1);
    expect((await api.call("POST", `/rooms/${id}/commands`, "admin", { cmd: "post" })).status).toBe(
      202,
    );
    expect(
      (await api.call("POST", `/rooms/${id}/commands`, "operator", { cmd: "explode" })).status,
    ).toBe(422);
    expect((await auditActions(id)).filter((a: string) => a === "room.command")).toHaveLength(2);
  });
  it("outflow updates the row and republishes without leaking unpublished edits", async () => {
    const id = await mkRoom();
    await api.call("POST", `/rooms/${id}/publish`, "roomEditor");
    // an unpublished draft edit by an editor
    await api.call(
      "PATCH",
      `/rooms/${id}`,
      "roomEditor",
      { displayName: { en: "Draft only", ar: "مسودة" } },
      IF0,
    );
    const r = await api.call("PUT", `/rooms/${id}/outflow`, "operator", { perMin: 1500 });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ version: 2, redisPushed: true });
    const cfg = JSON.parse((await redis.get(roomKeys(id).config)) as string);
    expect(cfg).toMatchObject({ version: 2, outflowPerMin: 1500 });
    expect(cfg.title.en).toBe("Cup final");
    const row = await getRoom(pool, id);
    expect(row?.outflowPerMin).toBe(1500);
    expect(row?.version).toBe(2);
    const d = (await api.call("GET", `/rooms/${id}`, "viewer")).body;
    expect(d.draft.outflowPerMin).toBe(1500);
    expect(d.dirty).toBe(true); // the unpublished name edit is still pending
    expect((await auditActions(id)).slice(0, 2)).toEqual(
      expect.arrayContaining(["room.outflow", "room.outflow.set"]),
    );
    expect((await api.call("PUT", `/rooms/${id}/outflow`, "operator", { perMin: 0 })).status).toBe(
      422,
    );
    expect((await api.call("PUT", `/rooms/${id}/outflow`, "viewer", { perMin: 5 })).status).toBe(
      403,
    );
  });
  it("outflow on a never-published room publishes the draft", async () => {
    const id = await mkRoom();
    const r = await api.call("PUT", `/rooms/${id}/outflow`, "admin", { perMin: 800 });
    expect(r.body.version).toBe(1);
    expect(JSON.parse((await redis.get(roomKeys(id).config)) as string).outflowPerMin).toBe(800);
  });
  it("broadcast sets and clears the message and publishes a new version", async () => {
    const id = await mkRoom();
    await api.call("POST", `/rooms/${id}/publish`, "roomEditor");
    const set = await api.call("PUT", `/rooms/${id}/broadcast`, "operator", {
      message: { en: "Gates delayed", ar: "تأخير الدخول" },
    });
    expect(set.body.version).toBe(2);
    expect(JSON.parse((await redis.get(roomKeys(id).config)) as string).message).toEqual({
      en: "Gates delayed",
      ar: "تأخير الدخول",
    });
    const clear = await api.call("PUT", `/rooms/${id}/broadcast`, "operator", { message: null });
    expect(clear.body.version).toBe(3);
    expect(JSON.parse((await redis.get(roomKeys(id).config)) as string).message).toBeNull();
    expect(
      (await api.call("PUT", `/rooms/${id}/broadcast`, "operator", { message: { en: "x" } }))
        .status,
    ).toBe(422);
  });
});

describe("stats and audit", () => {
  it("returns room_stats_minute points in range", async () => {
    const id = await mkRoom();
    const m0 = new Date(Math.floor(Date.now() / 60_000) * 60_000);
    for (let i = 0; i < 3; i++)
      await pool.query(
        `INSERT INTO room_stats_minute (room_id, minute, enqueued, redeemed, queue_size, outflow_target)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [id, new Date(m0.getTime() - i * 60_000), 10 + i, i, 100 - i, 600],
      );
    const from = new Date(m0.getTime() - 90_000).toISOString();
    const r = await api.call("GET", `/rooms/${id}/stats?from=${from}`, "viewer");
    expect(r.body).toHaveLength(2);
    expect(r.body[1]).toMatchObject({ enqueued: 10, queueSize: 100, outflowTarget: 600 });
    expect((await api.call("GET", `/rooms/${id}/stats?from=zzz`, "viewer")).status).toBe(422);
  });
  it("writes audit rows (actor, before/after) in the same transaction as each change", async () => {
    const id = await mkRoom();
    await api.call("PATCH", `/rooms/${id}`, "admin", { outflowPerMin: 321 }, IF0);
    await api.call("PATCH", `/rooms/${id}`, "admin", { tickMs: 1 }, IF1); // rejected: no audit row
    await api.call("POST", `/rooms/${id}/publish`, "roomEditor");
    const a = (await api.call("GET", `/audit?entity=room&entityId=${id}`, "admin")).body;
    expect(a.items.map((e: { action: string }) => e.action)).toEqual([
      "room.publish",
      "room.update",
      "room.create",
    ]);
    const upd = a.items[1];
    expect(upd).toMatchObject({ actor: "adam", entity: "room", entityId: id });
    expect(upd.before.outflowPerMin).toBe(600);
    expect(upd.after.outflowPerMin).toBe(321);
    expect(a.items[2].after.id).toBe(id);
  });
});
