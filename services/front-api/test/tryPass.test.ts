import { randomBytes } from "node:crypto";
import { type AdmissionClaims, b64uEncode, type SafetyNetConfig } from "@flowgate/protocol";
import { signConnectorRequest, verifyAdmission } from "@flowgate/protocol/node";
import { roomKeys } from "@flowgate/redis-scripts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { InflowCounter } from "../src/tryPass.ts";
import { cleanupRoom, type Env, IID, IK_SECRET, seedRoom, setupEnv } from "./helpers.ts";

const QUEUE_BASE = "https://queue.example";
const URL_OK = "https://tazkarti.example/book/event-1?x=1";
const SAFETY: SafetyNetConfig = {
  activatePerMin: 100,
  deactivatePerMin: 20,
  deactivateAfterMin: 5,
  timeoutPolicy: "open",
  timeoutSessionMin: 3,
  tryPassTimeoutMs: 500,
};

let env: Env;
const rooms: string[] = [];
const nowSec = () => Math.floor(env.clock.now / 1000);

async function netRoom(
  phase: "dormant" | "queue" = "dormant",
  over: Parameters<typeof seedRoom>[1] = {},
) {
  const s = await seedRoom(
    env,
    {
      mode: "safety_net",
      safetyNet: SAFETY,
      targetAllowlist: ["https://tazkarti.example/"],
      ...over,
    },
    phase,
  );
  rooms.push(s.rid);
  await grant(s.rid);
  return s;
}

async function grant(rid: string): Promise<void> {
  await env.pool.query(
    `UPDATE integration_config_version
        SET snapshot = jsonb_set(snapshot, ARRAY['rooms', $2::text], '{}'::jsonb)
      WHERE integration_id = $1 AND version = 1`,
    [IID, rid],
  );
  env.clock.now += 6000; // let the 5 s integration snapshot cache expire
}

function call(rid: string, body: object, secret = IK_SECRET) {
  const url = `/v1/rooms/${rid}/try-pass`;
  const payload = JSON.stringify(body);
  return env.app.inject({
    method: "POST",
    url,
    headers: {
      ...signConnectorRequest(
        { method: "POST", pathWithQuery: url, body: payload },
        { iid: IID, kid: "ik1", secret },
        nowSec(),
      ),
      "content-type": "application/json",
    },
    payload,
  });
}
const req = (over: object = {}) => ({ clientIpHash: "iph-1", ua: "vitest", url: URL_OK, ...over });

beforeAll(async () => {
  env = await setupEnv();
  await env.pool.query(
    "INSERT INTO tenant (id, name) VALUES ('front-test','front-test') ON CONFLICT DO NOTHING",
  );
  await env.pool.query(
    "INSERT INTO integration (id, tenant_id, name, hmac_kid, read_key_hash) VALUES ($1,'front-test','t','ik1','x')",
    [IID],
  );
  await env.pool.query(
    `INSERT INTO integration_config_version (integration_id, version, snapshot, jws, hash, published_by)
     VALUES ($1,1,$2::jsonb,'jws','h','test')`,
    [IID, JSON.stringify({ rooms: {}, queueBaseUrl: QUEUE_BASE })],
  );
});
afterAll(async () => {
  for (const rid of rooms) await cleanupRoom(env, rid);
  await env.pool.query("DELETE FROM integration_config_version WHERE integration_id=$1", [IID]);
  await env.pool.query("DELETE FROM integration WHERE id=$1", [IID]);
  await env.close();
});

describe("POST /v1/rooms/{rid}/try-pass", () => {
  it("dormant: PASS with an rt=safetynet admission token, one Redis command, nothing counted in Redis", async () => {
    const s = await netRoom("dormant");
    await call(s.rid, req()); // warm the room config cache
    env.commands.length = 0;
    const res = await call(s.rid, req({ idh: "idh-1" }));
    expect(res.statusCode).toBe(200);
    expect(env.commands).toEqual(["evalsha"]);
    const body = res.json<{ decision: string; admissionToken: string; expiresIn: number }>();
    expect(body.decision).toBe("pass");
    expect(body.expiresIn).toBe(s.cfg.admissionTtlSec);
    const claims: AdmissionClaims = verifyAdmission(body.admissionToken, {
      keys: env.config.keyrings.admission.verify,
      nowSec: nowSec(),
    });
    expect(claims).toMatchObject({
      rid: s.rid,
      rt: "safetynet",
      tgt: URL_OK,
      idh: "idh-1",
      iph: "iph-1",
      sv: s.cfg.sessionValidityMin,
    });
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(await env.redis.exists(roomKeys(s.rid).inflow)).toBe(0); // counted in pod memory only
    // every pass has a fresh jti/qid (no replayable identity)
    const again = verifyAdmission((await call(s.rid, req())).json().admissionToken, {
      keys: env.config.keyrings.admission.verify,
      nowSec: nowSec(),
    });
    expect(again.jti).not.toBe(claims.jti);
    expect(again.qid).not.toBe(claims.qid);
  });

  it("active (queue): QUEUE with the integration's queue URL", async () => {
    const s = await netRoom("queue");
    const res = await call(s.rid, req());
    expect(res.statusCode).toBe(200);
    const body = res.json<{ decision: string; queueUrl: string }>();
    expect(body.decision).toBe("queue");
    const u = new URL(body.queueUrl);
    expect(u.origin).toBe(QUEUE_BASE);
    expect(u.pathname).toBe(`/r/${s.rid}`);
    expect(u.searchParams.get("target")).toBe(URL_OK);
  });

  it("Review H1: never sheds (no 429); an overloaded pod answers queue for an active room without Redis", async () => {
    const active = await netRoom("queue");
    const dormant = await netRoom("dormant");
    const unseen = await netRoom("queue");
    expect((await call(active.rid, req())).json().decision).toBe("queue"); // pod learns the phase
    expect((await call(dormant.rid, req())).json().decision).toBe("pass");
    const saved = env.config.redisMaxInflight;
    env.config.redisMaxInflight = 0; // every script call would be shed
    try {
      env.commands.length = 0;
      const a = await call(active.rid, req());
      expect(a.statusCode).toBe(200);
      expect(a.json().decision).toBe("queue");
      expect(env.commands).toEqual([]); // answered from pod memory
      // dormant (or never seen): the normal path, still no 429
      const d = await call(dormant.rid, req());
      expect(d.statusCode).toBe(200);
      expect(d.json().decision).toBe("pass");
      const u = await call(unseen.rid, req());
      expect(u.statusCode).toBe(200);
      expect(u.json().decision).toBe("queue");
    } finally {
      env.config.redisMaxInflight = saved;
    }
  });

  it("rejects a bad signature (401) and an integration that is not allowed for the room (403)", async () => {
    const s = await netRoom("dormant");
    expect((await call(s.rid, req(), b64uEncode(randomBytes(32)))).statusCode).toBe(401);
    const other = await seedRoom(
      env,
      { mode: "safety_net", safetyNet: SAFETY, targetAllowlist: ["https://tazkarti.example/"] },
      "dormant",
    );
    rooms.push(other.rid); // never granted to the integration
    const res = await call(other.rid, req());
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe("FORBIDDEN");
  });

  it("rejects unsigned requests, non-safety-net rooms and targets outside the allowlist", async () => {
    const s = await netRoom("dormant");
    const unsigned = await env.app.inject({
      method: "POST",
      url: `/v1/rooms/${s.rid}/try-pass`,
      payload: req(),
    });
    expect(unsigned.statusCode).toBe(401);
    const sched = await netRoom("dormant", { mode: "scheduled", safetyNet: null });
    expect((await call(sched.rid, req())).statusCode).toBe(400);
    expect((await call(s.rid, req({ url: "https://evil.example/x" }))).statusCode).toBe(400);
    expect((await call(s.rid, { clientIpHash: "x" })).statusCode).toBe(400);
    expect((await call("t-does-not-exist-1", req())).statusCode).toBe(403);
  });

  it("503 when the room's Redis instance is down (the connector decides fail-open)", async () => {
    const s = await netRoom("dormant");
    await call(s.rid, req()); // warm the room config cache (the config is memory-only afterwards)
    const orig = env.router.forRoom.bind(env.router);
    env.router.forRoom = (async () => {
      throw new Error("ECONNREFUSED");
    }) as never;
    try {
      const res = await call(s.rid, req());
      expect(res.statusCode).toBe(503);
      expect(res.json().code).toBe("UNAVAILABLE");
    } finally {
      env.router.forRoom = orig;
    }
  });
});

describe("InflowCounter", () => {
  it("flushes one HINCRBY per room per second, field {podId}:{sec}", async () => {
    const s = await netRoom("dormant");
    const c = new InflowCounter(env.router, { warn: () => {} }, "pod-x", 50);
    for (let i = 0; i < 7; i++) c.hit(s.rid);
    env.commands.length = 0;
    await c.flush();
    expect(env.commands).toEqual(["evalsha"]);
    const h = await env.redis.hgetall(roomKeys(s.rid).inflow);
    expect(Object.keys(h)).toHaveLength(1);
    expect(Object.keys(h)[0]).toMatch(/^pod-x:\d+$/);
    expect(Object.values(h)).toEqual(["7"]);
    env.commands.length = 0;
    await c.flush(); // nothing counted since: no Redis traffic
    expect(env.commands).toEqual([]);
  });

  it("keeps the count when a flush fails and retries it", async () => {
    const s = await netRoom("dormant");
    let fail = true;
    const router = {
      forRoom: async (rid: string) => {
        if (fail) throw new Error("down");
        return env.router.forRoom(rid);
      },
    };
    const c = new InflowCounter(router as never, { warn: () => {} }, "pod-y", 50);
    c.hit(s.rid);
    c.hit(s.rid);
    await c.flush();
    expect(await env.redis.exists(roomKeys(s.rid).inflow)).toBe(0);
    fail = false;
    c.hit(s.rid);
    await c.flush();
    expect(Object.values(await env.redis.hgetall(roomKeys(s.rid).inflow))).toEqual(["3"]);
  });

  it("the route feeds the counter (visible after the pod flushes)", async () => {
    const s = await netRoom("dormant");
    for (let i = 0; i < 3; i++) await call(s.rid, req());
    await env.app.inflow.flush();
    const total = Object.values(await env.redis.hgetall(roomKeys(s.rid).inflow)).reduce(
      (a, b) => a + Number(b),
      0,
    );
    expect(total).toBe(3);
  });
});
