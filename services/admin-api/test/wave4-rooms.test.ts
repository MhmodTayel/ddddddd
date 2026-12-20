import { makePool } from "@flowgate/db";
import { createRoom, deleteRoom, registerScripts, roomKeys } from "@flowgate/redis-scripts";
import { Redis } from "ioredis";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Api, makeApi, roomBody, uid } from "./helpers.ts";

let api: Api;
let redisDefault: Redis;
let redisAlt: Redis;
let pool: Pool;

beforeAll(async () => {
  api = await makeApi();
  const url = api.cfg.redisUrl;
  redisDefault = new Redis(url);
  redisAlt = new Redis(`${url}/1`);
  registerScripts(redisDefault);
  registerScripts(redisAlt);
  pool = makePool(api.cfg.databaseUrl, 3);
});
afterAll(async () => {
  await api.app.close();
  redisDefault.disconnect();
  redisAlt.disconnect();
  await pool.end();
});

const mkRoom = async (over: Record<string, unknown> = {}) => {
  const id = uid("w4");
  const r = await api.call("POST", "/rooms", "roomEditor", roomBody(id, over));
  expect(r.status).toBe(201);
  return id;
};
const ifm = (rev: number) => ({ "if-match": `"${rev}"` });

describe("If-Match on PATCH /rooms/:id", () => {
  it("missing → 428 PRECONDITION_REQUIRED, stale → 409, fresh → 200", async () => {
    const id = await mkRoom();
    const none = await api.call("PATCH", `/rooms/${id}`, "roomEditor", { tickMs: 500 });
    expect(none.status).toBe(428);
    expect(none.body.code).toBe("PRECONDITION_REQUIRED");
    expect(
      (await api.call("PATCH", `/rooms/${id}`, "roomEditor", { tickMs: 500 }, ifm(7))).status,
    ).toBe(409);
    const ok = await api.call("PATCH", `/rooms/${id}`, "roomEditor", { tickMs: 500 }, ifm(0));
    expect(ok.status).toBe(200);
    expect(ok.body.revision).toBe(1);
  });
});

describe("bucket capacity rule", () => {
  it("POST and PATCH reject bucketBurstSec × outflowPerMin < 60 with issue bucket.capacity", async () => {
    const post = await api.call(
      "POST",
      "/rooms",
      "roomEditor",
      roomBody(uid("w4"), { outflowPerMin: 5, bucketBurstSec: 10 }),
    );
    expect(post.status).toBe(422);
    expect(post.body.issues.map((i: { code: string }) => i.code)).toContain("bucket.capacity");
    const ok = await api.call(
      "POST",
      "/rooms",
      "roomEditor",
      roomBody(uid("w4"), { outflowPerMin: 6, bucketBurstSec: 10 }),
    );
    expect(ok.status).toBe(201); // exactly 60
    const id = await mkRoom();
    const patch = await api.call(
      "PATCH",
      `/rooms/${id}`,
      "roomEditor",
      { bucketBurstSec: 1, outflowPerMin: 59 },
      ifm(0),
    );
    expect(patch.status).toBe(422);
    expect(patch.body.issues[0].code).toBe("bucket.capacity");
  });
  it("PUT /outflow enforces it against the room's burst (published or not)", async () => {
    const id = await mkRoom({ bucketBurstSec: 2, outflowPerMin: 600 });
    const bad = await api.call("PUT", `/rooms/${id}/outflow`, "operator", { perMin: 29 });
    expect(bad.status).toBe(422);
    expect(bad.body.issues[0].code).toBe("bucket.capacity");
    expect((await api.call("GET", `/rooms/${id}`, "viewer")).body.draft.outflowPerMin).toBe(600);
    await api.call("POST", `/rooms/${id}/publish`, "roomEditor");
    expect((await api.call("PUT", `/rooms/${id}/outflow`, "operator", { perMin: 30 })).status).toBe(
      200,
    );
  });
});

describe("publishedDraft and dirty", () => {
  it("is null before publishing, stored at publish time, and dirty compares against it", async () => {
    const id = await mkRoom();
    let d = (await api.call("GET", `/rooms/${id}`, "viewer")).body;
    expect(d.publishedDraft).toBeNull();
    expect(d.dirty).toBe(true);
    await api.call("POST", `/rooms/${id}/publish`, "roomEditor");
    d = (await api.call("GET", `/rooms/${id}`, "viewer")).body;
    expect(d.publishedDraft).toEqual(d.draft);
    expect(d.dirty).toBe(false);
    // a field that is not part of the room snapshot still makes the draft dirty
    await api.call("PATCH", `/rooms/${id}`, "roomEditor", { expectedPeak: 5000 }, ifm(0));
    d = (await api.call("GET", `/rooms/${id}`, "viewer")).body;
    expect(d.dirty).toBe(true);
    expect(d.publishedDraft.expectedPeak).toBeNull();
    expect(d.draft.expectedPeak).toBe(5000);
  });
  it("outflow / broadcast publishes keep publishedDraft in step; old versions (no draft) fall back", async () => {
    const id = await mkRoom();
    await api.call("POST", `/rooms/${id}/publish`, "roomEditor");
    await api.call("PUT", `/rooms/${id}/outflow`, "operator", { perMin: 900 });
    await api.call("PUT", `/rooms/${id}/broadcast`, "operator", {
      message: { en: "Hi", ar: "مرحبا" },
    });
    let d = (await api.call("GET", `/rooms/${id}`, "viewer")).body;
    expect(d.publishedVersion).toBe(3);
    expect(d.publishedDraft).toMatchObject({
      outflowPerMin: 900,
      message: { en: "Hi", ar: "مرحبا" },
    });
    expect(d.dirty).toBe(false);
    await pool.query("UPDATE room_config_version SET draft = NULL WHERE room_id = $1", [id]);
    d = (await api.call("GET", `/rooms/${id}`, "viewer")).body;
    expect(d.publishedDraft).toBeNull();
    expect(d.dirty).toBe(false); // snapshot comparison
  });
});

describe("redisInstance pinning", () => {
  it("defaults to 'default', rejects unknown instances (422)", async () => {
    const id = await mkRoom();
    expect((await api.call("GET", `/rooms/${id}`, "viewer")).body.draft.redisInstance).toBe(
      "default",
    );
    const bad = await api.call(
      "POST",
      "/rooms",
      "roomEditor",
      roomBody(uid("w4"), { redisInstance: "nope" }),
    );
    expect(bad.status).toBe(422);
    expect(bad.body.issues[0]).toMatchObject({ path: "redisInstance", code: "unknown_instance" });
    const patch = await api.call(
      "PATCH",
      `/rooms/${id}`,
      "roomEditor",
      { redisInstance: "nope" },
      ifm(0),
    );
    expect(patch.status).toBe(422);
  });
  it("uses the room's instance for publish, live, commands", async () => {
    const id = await mkRoom({ redisInstance: "alt" });
    const pub = await api.call("POST", `/rooms/${id}/publish`, "roomEditor");
    expect(pub.body.redisPushed).toBe(true);
    expect(await redisAlt.get(roomKeys(id).config)).toContain(`"rid":"${id}"`);
    expect(await redisDefault.get(roomKeys(id).config)).toBeNull();

    await createRoom(redisAlt, id, { phase: "queue" });
    await redisAlt.set(roomKeys(id).stateJws, "a.b.c");
    const live = await api.call("GET", `/rooms/${id}/live`, "viewer");
    expect(live.body).toMatchObject({ redisInstance: "alt", statePublished: true, phase: "queue" });

    const cmd = await api.call("POST", `/rooms/${id}/commands`, "operator", { cmd: "pause" });
    expect(cmd.status).toBe(202);
    expect(await redisAlt.llen(roomKeys(id).cmds)).toBe(1);
    expect(await redisDefault.llen(roomKeys(id).cmds)).toBe(0);

    const list = await api.call("GET", `/rooms?q=${id}`, "viewer");
    expect(list.body.items[0]).toMatchObject({ id, phase: "queue" });
    await deleteRoom(redisAlt, id);
  });
  it("cannot move a published room whose phase is live (409); can when idle/post/unpublished", async () => {
    const id = await mkRoom();
    // unpublished: free to move
    let r = await api.call("PATCH", `/rooms/${id}`, "roomEditor", { redisInstance: "alt" }, ifm(0));
    expect(r.status).toBe(200);
    await api.call("POST", `/rooms/${id}/publish`, "roomEditor");
    await createRoom(redisAlt, id, { phase: "queue" });
    r = await api.call("PATCH", `/rooms/${id}`, "roomEditor", { redisInstance: "default" }, ifm(1));
    expect(r.status).toBe(409);
    expect((await api.call("GET", `/rooms/${id}`, "viewer")).body.draft.redisInstance).toBe("alt");
    // other edits are still fine while live
    expect(
      (await api.call("PATCH", `/rooms/${id}`, "roomEditor", { tickMs: 500 }, ifm(1))).status,
    ).toBe(200);
    await redisAlt.hset(roomKeys(id).state, "phase", "post");
    r = await api.call("PATCH", `/rooms/${id}`, "roomEditor", { redisInstance: "default" }, ifm(2));
    expect(r.status).toBe(200);
    expect(r.body.draft.redisInstance).toBe("default");
    await deleteRoom(redisAlt, id);
  });
});

describe("GET /redis-instances", () => {
  it("lists instances with kind, roomCount and pingMs; needs rooms.read", async () => {
    const count = async (name: string) =>
      (await api.call("GET", "/redis-instances", "viewer")).body.find(
        (i: { name: string }) => i.name === name,
      ).roomCount as number;
    const [alt0, def0] = [await count("alt"), await count("default")];
    await mkRoom({ redisInstance: "alt" });
    await mkRoom({ redisInstance: "alt" });
    await mkRoom();
    const r = await api.call("GET", "/redis-instances", "viewer");
    expect(r.status).toBe(200);
    const alt = r.body.find((i: { name: string }) => i.name === "alt");
    expect(alt.kind).toBe("url");
    expect(alt.roomCount).toBe(alt0 + 2);
    expect(await count("default")).toBe(def0 + 1);
    expect(typeof alt.pingMs).toBe("number");
    expect((await api.call("GET", "/redis-instances", null)).status).toBe(401);
  });
  it("pingMs is null for an unreachable instance", async () => {
    const other = await makeApi({
      FLOWGATE_REDIS_INSTANCES: JSON.stringify({
        default: { url: "redis://localhost:6379" },
        dead: { url: "redis://127.0.0.1:1" },
      }),
    });
    const r = await other.call("GET", "/redis-instances", "viewer");
    expect(r.body.find((i: { name: string }) => i.name === "dead").pingMs).toBeNull();
    await other.app.close();
  });
});

describe("audit context (#52)", () => {
  it("rows carry tenant_id and the request IP (X-Forwarded-For behind the trusted proxy)", async () => {
    const id = uid("w4");
    await api.call("POST", "/rooms", "roomEditor", roomBody(id), {
      "x-forwarded-for": "203.0.113.9",
    });
    await api.call("POST", `/rooms/${id}/publish`, "roomEditor", undefined, {
      "x-forwarded-for": "203.0.113.10",
    });
    const { rows } = await pool.query(
      "SELECT action, host(ip) AS ip, tenant_id FROM audit_log WHERE entity_id = $1 ORDER BY id",
      [id],
    );
    expect(rows).toEqual([
      { action: "room.create", ip: "203.0.113.9", tenant_id: api.cfg.tenantId },
      { action: "room.publish", ip: "203.0.113.10", tenant_id: api.cfg.tenantId },
    ]);
  });
  it("ignores X-Forwarded-For when ADMIN_TRUST_PROXY=false", async () => {
    const strict = await makeApi({ ADMIN_TRUST_PROXY: "false" });
    const id = uid("w4");
    await strict.call("POST", "/rooms", "roomEditor", roomBody(id), {
      "x-forwarded-for": "203.0.113.9",
    });
    const { rows } = await pool.query("SELECT host(ip) AS ip FROM audit_log WHERE entity_id = $1", [
      id,
    ]);
    expect(rows[0].ip).toBe("127.0.0.1");
    await strict.app.close();
  });
  it("GET /audit only returns this tenant's rows", async () => {
    const id = await mkRoom();
    await pool.query(
      `INSERT INTO audit_log (actor, action, entity, entity_id, tenant_id)
       VALUES ('x', 'room.update', 'room', $1, 'other-tenant'), ('x', 'room.update', 'room', $1, NULL)`,
      [id],
    );
    const a = await api.call("GET", `/audit?entity=room&entityId=${id}`, "admin");
    expect(a.body.items.map((e: { action: string }) => e.action)).toEqual(["room.create"]);
  });
});
