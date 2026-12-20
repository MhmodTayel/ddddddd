import { DirectoryUnavailableError } from "@flowgate/redis-pool";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { InstanceDirectory } from "../src/redisRouter.ts";
import {
  cleanupRoom,
  ctlTick,
  doEnqueue,
  type Env,
  publishState,
  seedRoom,
  setupEnv,
} from "./helpers.ts";

/** Pins rooms to named instances; unknown rooms resolve to null; `down` simulates PG being down. */
class MapDirectory implements InstanceDirectory {
  readonly map = new Map<string, string | null>();
  down = false;
  async instanceFor(rid: string): Promise<string | null> {
    if (this.down) throw new DirectoryUnavailableError();
    return this.map.get(rid) ?? null;
  }
}

const dir = new MapDirectory();
let env: Env;
const seeded: { rid: string; on: "redis" | "redis2" }[] = [];

beforeAll(async () => {
  env = await setupEnv({
    directory: dir,
    extraInstances: new Map([["dead", { name: "dead", endpoint: { url: "redis://127.0.0.1:1" } }]]),
  });
});
afterAll(async () => {
  for (const s of seeded) await cleanupRoom(env, s.rid, env[s.on]);
  await env.close();
});

const counter = (name: string, labels: Record<string, string>) => {
  const want = Object.entries(labels).map(([k, v]) => `${k}="${v}"`);
  const line = env.app.metrics
    .render()
    .split("\n")
    .find((l) => l.startsWith(`${name}{`) && want.every((w) => l.includes(w)));
  return line ? Number(line.split(" ").pop()) : 0;
};

describe("per-room instance routing", () => {
  it("serves a room pinned to 'second' from that instance only, one command per request", async () => {
    const s = await seedRoom(env, {}, "pre", env.redis2);
    seeded.push({ rid: s.rid, on: "redis2" });
    dir.map.set(s.rid, "second");
    await env.app.inject({ url: `/v1/rooms/${s.rid}/info` }); // warm the config cache

    const second: string[] = [];
    const first: string[] = [];
    const hook = (redis: Env["redis"], into: string[]) => {
      const raw = redis as unknown as {
        sendCommand: (c: { name: string }, ...r: unknown[]) => unknown;
      };
      const orig = raw.sendCommand.bind(redis);
      raw.sendCommand = (c, ...rest) => {
        into.push(c.name);
        return orig(c, ...rest);
      };
    };
    hook(env.redis2, second);
    hook(env.redis, first);

    const e = await doEnqueue(env, s.rid);
    expect(e.res.statusCode).toBe(201);
    expect(second).toEqual(["evalsha"]);
    expect(first).toEqual([]);
    first.length = 0;
    expect(await env.redis2.zcard(`flowgate:{${s.rid}}:cohort`)).toBe(1);
    first.length = 0;
    expect(await env.redis.exists(`flowgate:{${s.rid}}:cohort`)).toBe(0);
    first.length = 0;

    await ctlTick(env, s, { cmd: "queue" }, env.redis2);
    await publishState(env, s, { phase: "queue" }, env.redis2);
    second.length = 0;
    const st = await env.app.inject({ url: `/v1/rooms/${s.rid}/state` });
    expect(st.statusCode).toBe(200);
    expect(second).toEqual(["get"]);
    expect(first).toEqual([]);
  });

  it("an unknown room is ROOM_NOT_FOUND everywhere", async () => {
    for (const url of ["info", "state"]) {
      const r = await env.app.inject({ url: `/v1/rooms/nope-room-xyz/${url}` });
      expect(r.statusCode).toBe(404);
      expect(r.json().code).toBe("ROOM_NOT_FOUND");
      expect(r.headers["cache-control"]).toBe("public, max-age=30"); // negative caching (H16)
    }
  });

  it("fails closed with 503 when the directory is down (and counts it)", async () => {
    const before = counter("flowgate_fail_closed_total", {
      rid: "_unknown",
      reason: "directory_unavailable",
    });
    dir.down = true;
    try {
      const r = await env.app.inject({ url: "/v1/rooms/some-room-1/state" });
      expect(r.statusCode).toBe(503);
      expect(r.json().code).toBe("UNAVAILABLE");
      const c = await env.app.inject({
        method: "POST",
        url: "/v1/rooms/some-room-1/challenge",
      });
      expect(c.statusCode).toBe(503);
    } finally {
      dir.down = false;
    }
    expect(
      counter("flowgate_fail_closed_total", { rid: "_unknown", reason: "directory_unavailable" }),
    ).toBe(before + 2);
  });

  it("fails closed with 503 when the room's instance is unreachable", async () => {
    env.redisPool.get("dead").on("error", () => {}); // expected ECONNREFUSED noise
    dir.map.set("dead-room-1", "dead");
    const r = await env.app.inject({ url: "/v1/rooms/dead-room-1/state" });
    expect(r.statusCode).toBe(503);
    expect(r.json().code).toBe("UNAVAILABLE");
    expect(counter("flowgate_redis_errors_total", { instance: "dead", script: "state" })).toBe(1);
    // Review #82: one dead instance must not pull the pod out of service for every other room.
    expect((await env.app.inject({ url: "/readyz" })).statusCode).toBe(200);
  }, 20_000);
});
