import { makePool } from "@flowgate/db";
import type { DynamicOutflowConfig, RoomConfigSnapshot } from "@flowgate/protocol";
import { roomKeys } from "@flowgate/redis-scripts";
import { Redis } from "ioredis";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Api, makeApi, roomBody, uid } from "./helpers.ts";

let api: Api;
let redis: Redis;
let pool: Pool;
beforeAll(async () => {
  api = await makeApi();
  redis = new Redis(api.cfg.redisUrl);
  pool = makePool(api.cfg.databaseUrl, 3);
});
afterAll(async () => {
  await api.app.close();
  redis.disconnect();
  await pool.end();
});

const dyn: DynamicOutflowConfig = {
  backend: "checkout-a",
  minPerMin: 120,
  maxPerMin: 1200,
  increasePct: 10,
  decreaseFactor: 0.7,
  stepSec: 30,
  sloP95Ms: 800,
  sloErrorRate: 0.02,
  staleAfterSec: 60,
};
const create = (over: Record<string, unknown>) =>
  api.call("POST", "/rooms", "roomEditor", roomBody(uid("w6"), over));
const codes = (r: { body: { issues?: { path: string; code: string }[] } }) =>
  (r.body.issues ?? []).map((i) => `${i.path}:${i.code}`);

describe("wave 6 room fields", () => {
  it("default to public / no dynamic outflow / no cap / notify off", async () => {
    const r = await create({});
    expect(r.status).toBe(201);
    expect(r.body.draft).toMatchObject({
      access: "public",
      dynamicOutflow: null,
      concurrencyCap: null,
      notify: { enabled: false, leadSec: 0 },
      tazkartiEventId: null,
    });
  });

  it("round-trips every field through create, get and patch", async () => {
    const r = await create({
      access: "invite",
      dynamicOutflow: dyn,
      concurrencyCap: 500,
      identityPolicy: "optional",
      notify: { enabled: true, leadSec: 120 },
      tazkartiEventId: "evt-42",
    });
    expect(r.status).toBe(201);
    const id = r.body.draft.id;
    const got = await api.call("GET", `/rooms/${id}`, "viewer");
    expect(got.body.draft).toMatchObject({
      access: "invite",
      dynamicOutflow: dyn,
      concurrencyCap: 500,
      notify: { enabled: true, leadSec: 120 },
      tazkartiEventId: "evt-42",
    });
    const patched = await api.call(
      "PATCH",
      `/rooms/${id}`,
      "roomEditor",
      { dynamicOutflow: { ...dyn, maxPerMin: 900 }, concurrencyCap: null, tazkartiEventId: null },
      { "if-match": '"0"' },
    );
    expect(patched.status).toBe(200);
    expect(patched.body.draft.dynamicOutflow.maxPerMin).toBe(900);
    expect(patched.body.draft.concurrencyCap).toBeNull();
    expect(patched.body.draft.tazkartiEventId).toBeNull();
  });

  it("validates dynamicOutflow ranges and relations", async () => {
    const shapeBad = [
      { increasePct: 0 },
      { increasePct: 51 },
      { decreaseFactor: 0.29 },
      { decreaseFactor: 0.96 },
      { stepSec: 9 },
      { stepSec: 301 },
      { staleAfterSec: 29 },
      { staleAfterSec: 601 },
      { sloErrorRate: 1.5 },
      { sloP95Ms: 0 },
      { backend: "" },
      { minPerMin: 0 },
      { extra: 1 },
    ];
    for (const over of shapeBad) {
      const r = await create({ dynamicOutflow: { ...dyn, ...over } });
      expect(r.status, JSON.stringify(over)).toBe(422);
      expect(codes(r)).toContain("dynamicOutflow:invalid");
    }
    expect(codes(await create({ dynamicOutflow: { ...dyn, minPerMin: 2000 } }))).toContain(
      "dynamicOutflow.maxPerMin:range",
    );
    // outflowPerMin (600) outside [min, max]
    expect(codes(await create({ dynamicOutflow: { ...dyn, maxPerMin: 500 } }))).toContain(
      "outflowPerMin:range",
    );
    // bucket rule at the minimum: 10 s × 5/min < 60
    const bucket = await create({
      outflowPerMin: 600,
      dynamicOutflow: { ...dyn, minPerMin: 5, maxPerMin: 1200 },
    });
    expect(bucket.status).toBe(422);
    expect(codes(bucket)).toContain("dynamicOutflow.minPerMin:bucket.capacity");
    // exactly 60 passes
    expect(
      (await create({ dynamicOutflow: { ...dyn, minPerMin: 6, maxPerMin: 1200 } })).status,
    ).toBe(201);
  });

  it("concurrencyCap must be > 0 and needs a fixed session", async () => {
    expect((await create({ concurrencyCap: 0 })).status).toBe(422);
    expect((await create({ concurrencyCap: 1.5 })).status).toBe(422);
    const sliding = await create({
      concurrencyCap: 100,
      session: { validityMin: 20, mode: "s" },
    });
    expect(sliding.status).toBe(422);
    expect(codes(sliding)).toContain("concurrencyCap:concurrencyCap.sliding");
    expect(
      (await create({ concurrencyCap: 100, session: { validityMin: 20, mode: "f" } })).status,
    ).toBe(201);
  });

  it("notify needs a login: identityPolicy other than none", async () => {
    const bad = await create({ notify: { enabled: true, leadSec: 60 } });
    expect(bad.status).toBe(422);
    expect(codes(bad)).toContain("notify.enabled:notify.identity");
    for (const notify of [
      { enabled: true, leadSec: 3601 },
      { enabled: true, leadSec: -1 },
      { enabled: "yes", leadSec: 0 },
      { enabled: false },
    ])
      expect((await create({ identityPolicy: "required", notify })).status).toBe(422);
    expect(
      (await create({ identityPolicy: "required", notify: { enabled: true, leadSec: 3600 } }))
        .status,
    ).toBe(201);
  });

  it("tazkartiEventId is at most 64 chars", async () => {
    expect((await create({ tazkartiEventId: "e".repeat(65) })).status).toBe(422);
    expect((await create({ tazkartiEventId: "e".repeat(64) })).status).toBe(201);
    expect((await create({ access: "private" })).status).toBe(422);
  });

  it("published snapshots carry the wave 6 fields (DB and Redis)", async () => {
    const r = await create({
      dynamicOutflow: dyn,
      concurrencyCap: 250,
      identityPolicy: "required",
      notify: { enabled: true, leadSec: 90 },
      tazkartiEventId: "evt-7",
    });
    const id = r.body.draft.id;
    expect((await api.call("POST", `/rooms/${id}/publish`, "roomEditor")).status).toBe(200);
    const snap = JSON.parse((await redis.get(roomKeys(id).config)) as string) as RoomConfigSnapshot;
    expect(snap).toMatchObject({
      access: "public",
      dynamicOutflow: dyn,
      concurrencyCap: 250,
      notify: { enabled: true, leadSec: 90 },
    });
    const { rows } = await pool.query(
      "SELECT snapshot FROM room_config_version WHERE room_id = $1",
      [id],
    );
    expect(rows[0].snapshot.dynamicOutflow).toEqual(dyn);
    const detail = await api.call("GET", `/rooms/${id}`, "viewer");
    expect(detail.body.dirty).toBe(false);
  });

  it("publishing an invite room needs an invite list (access.noLists)", async () => {
    const r = await create({ access: "invite" });
    const id = r.body.draft.id;
    const pub = await api.call("POST", `/rooms/${id}/publish`, "roomEditor");
    expect(pub.status).toBe(422);
    expect(pub.body.issues.map((i: { code: string }) => i.code)).toContain("access.noLists");
    const list = await api.call("POST", `/rooms/${id}/invite-lists`, "roomEditor", {
      type: "code",
      name: "presale",
    });
    expect(list.status).toBe(201);
    const ok = await api.call("POST", `/rooms/${id}/publish`, "roomEditor");
    expect(ok.status).toBe(200);
    const snap = JSON.parse((await redis.get(roomKeys(id).config)) as string);
    expect(snap.access).toBe("invite");
    // a deleted list does not count
    await api.call("DELETE", `/invite-lists/${list.body.id}`, "roomEditor");
    expect((await api.call("POST", `/rooms/${id}/publish`, "roomEditor")).status).toBe(422);
  });

  it("the stats endpoint reads rows written with the wave 6 columns", async () => {
    const r = await create({});
    const id = r.body.draft.id;
    const minute = new Date(Math.floor(Date.now() / 60_000) * 60_000 - 60_000);
    await pool.query(
      `INSERT INTO room_stats_minute (room_id, minute, enqueued, redeemed, completed, wait_p50_s,
         wait_p95_s, queue_size, outflow_target, outflow_eff)
       VALUES ($1,$2,10,8,3,20,90,5,600,432.5)`,
      [id, minute],
    );
    const s = await api.call("GET", `/rooms/${id}/stats?from=${minute.toISOString()}`, "viewer");
    expect(s.body).toHaveLength(1);
    expect(s.body[0]).toMatchObject({ enqueued: 10, redeemed: 8, outflowEff: 432.5 });
  });
});
