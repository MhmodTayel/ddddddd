import { makePool } from "@flowgate/db";
import type { AccessRuleInput, RepublishResult } from "@flowgate/protocol";
import type { Redis } from "ioredis";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RedisRouter } from "../src/redis/redis-router.ts";
import { RoomPublisher } from "../src/rooms/publisher.ts";
import { RulesService } from "../src/rules/rules.service.ts";
import { type Api, makeApi, roomBody, uid } from "./helpers.ts";

let api: Api;
let pool: Pool;
beforeAll(async () => {
  api = await makeApi();
  pool = makePool(api.cfg.databaseUrl, 3);
});
afterAll(async () => {
  await api.app.close();
  await pool.end();
});

const rule = (over: Partial<AccessRuleInput> = {}): AccessRuleInput => ({
  roomId: null,
  priority: 10,
  action: "block",
  conditions: { cidrs: ["203.0.113.0/24"] },
  expiresAt: null,
  note: null,
  ...over,
});
const log = { info: () => undefined, warn: () => undefined, error: () => undefined } as never;

async function publishedRoom(): Promise<string> {
  const id = uid("rp");
  await api.call("POST", "/rooms", "roomEditor", roomBody(id));
  expect((await api.call("POST", `/rooms/${id}/publish`, "roomEditor")).status).toBe(200);
  return id;
}
const header = (h: Record<string, unknown>): RepublishResult =>
  JSON.parse(h["x-flowgate-republish"] as string);

describe("x-flowgate-republish header (review #86)", () => {
  it("lists the republished rooms on create, update and delete; bodies are unchanged", async () => {
    const a = await publishedRoom();
    const b = await publishedRoom();
    const created = await api.call("POST", "/access-rules", "operator", rule());
    expect(created.status).toBe(201);
    expect(created.body.id).toBeTruthy(); // still the AccessRuleRecord
    expect(header(created.headers)).toEqual({
      republishedRoomIds: [a, b].sort(),
      failedRoomIds: [],
    });
    const scoped = await api.call(
      "PUT",
      `/access-rules/${created.body.id}`,
      "operator",
      rule({ roomId: a }),
      { "if-match": '"1"' },
    );
    expect(scoped.status).toBe(200);
    // moved from tenant-wide to one room: both scopes republished (all rooms, then room a)
    expect(header(scoped.headers).republishedRoomIds.sort()).toEqual([a, b].sort());
    const del = await api.call(
      "DELETE",
      `/access-rules/${created.body.id}`,
      "operator",
      undefined,
      {
        "if-match": '"2"',
      },
    );
    expect(del.status).toBe(204);
    expect(header(del.headers)).toEqual({ republishedRoomIds: [a], failedRoomIds: [] });
  });

  it("a rule for an unpublished room republishes nothing", async () => {
    const id = uid("rp");
    await api.call("POST", "/rooms", "roomEditor", roomBody(id));
    const r = await api.call("POST", "/access-rules", "operator", rule({ roomId: id }));
    expect(header(r.headers)).toEqual({ republishedRoomIds: [], failedRoomIds: [] });
  });
});

describe("failures are reported and retried in the background", () => {
  function service(redisFails: () => boolean, onSet: () => void) {
    // The config push is the `config-push` script (review H14), registered through defineCommand.
    const flaky = {
      defineCommand(name: string) {
        (this as Record<string, unknown>)[name] = async () => {
          if (name !== "fg_config_push") return ["OK"];
          onSet();
          if (redisFails()) throw new Error("redis down");
          return ["OK", "1"];
        };
      },
      publish: async () => 1,
    } as unknown as Redis;
    const router = { forRoom: async () => flaky } as unknown as RedisRouter;
    const publisher = new RoomPublisher(pool, router, api.cfg, log);
    return { publisher, rules: new RulesService(pool, api.cfg, publisher, log) };
  }

  it("a room saved but not pushed to Redis is in failedRoomIds and pushed on retry", async () => {
    const id = await publishedRoom();
    let failing = true;
    let sets = 0;
    const { publisher, rules } = service(
      () => failing,
      () => sets++,
    );
    const r = await rules.create(rule({ roomId: id }), "omar");
    expect(r.republish).toEqual({ republishedRoomIds: [], failedRoomIds: [id] });
    failing = false;
    await expect.poll(() => sets, { timeout: 3000 }).toBeGreaterThan(1);
    publisher.onModuleDestroy();
  });

  it("a room whose publish itself failed is reported and republished later", async () => {
    const id = await publishedRoom();
    const ok = await publishedRoom();
    const { publisher, rules } = service(
      () => false,
      () => undefined,
    );
    const real = publisher.publishPatched.bind(publisher);
    let calls = 0;
    publisher.publishPatched = (async (rid: string, ...rest: unknown[]) => {
      if (rid === id && calls++ === 0) throw new Error("postgres hiccup");
      return (real as (...a: unknown[]) => unknown)(rid, ...rest);
    }) as typeof publisher.publishPatched;
    const r = await rules.create(rule({ roomId: null }), "omar");
    expect(r.republish.failedRoomIds).toEqual([id]);
    expect(r.republish.republishedRoomIds).toContain(ok);
    await expect.poll(() => calls, { timeout: 3000 }).toBeGreaterThan(1);
    // the retry published the rule into the room's snapshot
    await expect
      .poll(
        async () =>
          (
            await pool.query(
              "SELECT snapshot->'accessRules' AS r FROM room_config_version WHERE room_id = $1 ORDER BY version DESC LIMIT 1",
              [id],
            )
          ).rows[0].r.length,
        { timeout: 3000 },
      )
      .toBe(1);
    publisher.onModuleDestroy();
  });
});
