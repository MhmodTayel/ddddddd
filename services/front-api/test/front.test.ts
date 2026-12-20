import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  type AdmissionClaims,
  API_ERROR_STATUS,
  b64uEncode,
  FIFO_BASE,
  type RedeemResponse,
  type RoomInfo,
  type TicketStatusResponse,
} from "@flowgate/protocol";
import {
  hashIpPrefix,
  publicKeyFromJwk,
  signChallenge,
  signConnectorRequest,
  signIdentityHandoff,
  verifyAdmission,
  verifyState,
  verifyTicket,
} from "@flowgate/protocol/node";
import { drainOutcomes, itemKey, roomKeys } from "@flowgate/redis-scripts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { JwksIdentityVerifier } from "../src/identity.ts";
import {
  CF,
  cleanupRoom,
  ctlTick,
  doEnqueue,
  type Env,
  IID,
  IK_SECRET,
  makeConfig,
  publishState,
  seedRoom,
  setupEnv,
  TARGET,
} from "./helpers.ts";
import { fakeJwks } from "./jwt.ts";

let env: Env;
const rooms: string[] = [];
const room = async (...a: Parameters<typeof seedRoom> extends [Env, ...infer R] ? R : never) => {
  const s = await seedRoom(env, ...a);
  rooms.push(s.rid);
  return s;
};
const th = (ticket: string) => ({ "x-flowgate-ticket": ticket });
const nowSec = () => Math.floor(env.clock.now / 1000);

const connector = (method: string, url: string, body: string, secret = IK_SECRET) => ({
  ...signConnectorRequest(
    { method, pathWithQuery: url, body },
    { iid: IID, kid: "ik1", secret },
    nowSec(),
  ),
  "content-type": "application/json",
});
const redeemReq = (rid: string, ticket: string) =>
  env.app.inject({ method: "POST", url: `/v1/rooms/${rid}/redeem`, payload: { ticket } });
const clearOutcomes = (rid: string) =>
  env.pool.query("DELETE FROM queue_item_outcome WHERE room_id=$1", [rid]);

const readKey = `rk-${randomUUID()}`;
beforeAll(async () => {
  env = await setupEnv();
  await env.pool.query(
    "INSERT INTO tenant (id, name) VALUES ('front-test','front-test') ON CONFLICT DO NOTHING",
  );
  await env.pool.query(
    "INSERT INTO integration (id, tenant_id, name, hmac_kid, read_key_hash) VALUES ($1,'front-test','t','ik1',$2)",
    [IID, createHash("sha256").update(readKey).digest("hex")],
  );
  for (const v of [1, 2]) {
    await env.pool.query(
      `INSERT INTO integration_config_version (integration_id, version, snapshot, jws, hash, published_by)
       VALUES ($1,$2,'{"rooms":{}}'::jsonb,$3,'h','test')`,
      [IID, v, `jws-v${v}`],
    );
  }
});
afterAll(async () => {
  for (const rid of rooms) await cleanupRoom(env, rid);
  await env.pool.query("DELETE FROM integration_config_version WHERE integration_id=$1", [IID]);
  await env.pool.query("DELETE FROM integration WHERE id=$1", [IID]);
  await env.close();
});

/** Adds the room to the integration's latest snapshot and lets the 5 s snapshot cache expire. */
async function grantRoom(rid: string): Promise<void> {
  await env.pool.query(
    `UPDATE integration_config_version
        SET snapshot = jsonb_set(snapshot, ARRAY['rooms', $2::text], '{}'::jsonb)
      WHERE integration_id = $1 AND version = 2`,
    [IID, rid],
  );
  env.clock.now += 6000;
}

describe("end to end (pre-queue → T0 → redeem → consume)", () => {
  it("runs the whole flow with one Redis command per data-plane request", async () => {
    const s = await room();
    expect((await env.app.inject({ url: `/v1/rooms/${s.rid}/info` })).statusCode).toBe(200); // warm cache

    env.commands.length = 0;
    const chRes = await env.app.inject({
      method: "POST",
      url: `/v1/rooms/${s.rid}/challenge`,
      headers: CF("198.51.100.9"),
    });
    expect(chRes.statusCode).toBe(200);
    expect(env.commands).toHaveLength(0); // challenge: memory only

    env.commands.length = 0;
    const enq = await doEnqueue(env, s.rid, { ip: "198.51.100.9" });
    expect(env.commands).toEqual(["evalsha"]); // enqueue: exactly one EVALSHA
    expect(enq.res.statusCode).toBe(201);
    const body = enq.res.json<{ ticket: string; qid: string; phase: string; existing: boolean }>();
    expect(body.phase).toBe("pre");
    expect(body.existing).toBe(false);
    const claims = verifyTicket(body.ticket, {
      keys: env.config.keyrings.ticket.verify,
      nowSec: nowSec(),
    });
    expect(claims.k).toBeUndefined(); // k is never plaintext before T0
    expect(claims.ke).toBeTypeOf("string");
    expect(claims.tgt).toBe(TARGET);

    const early = await redeemReq(s.rid, body.ticket);
    expect(early.statusCode).toBe(425);
    expect(early.json().code).toBe("NOT_YET_ELIGIBLE");

    await ctlTick(env, s, { cmd: "queue" });
    await ctlTick(env, s, { advanceN: 1 });
    const { jws, doc } = await publishState(env, s, { phase: "queue" });

    env.commands.length = 0;
    const st = await env.app.inject({ url: `/v1/rooms/${s.rid}/state` });
    expect(env.commands).toEqual(["get"]);
    expect(st.statusCode).toBe(200);
    expect(st.headers["content-type"]).toContain("application/jose");
    expect(st.headers["cache-control"]).toBe(
      "public, max-age=1, stale-while-revalidate=2, stale-if-error=30",
    );
    expect(st.body).toBe(jws);
    const parsed = verifyState(st.body, {
      keys: env.config.keyrings.state.verify,
      nowSec: nowSec(),
    });
    expect(parsed.v).toBe(doc.v);
    expect(parsed.revealKey).toBe(s.reveal);

    env.commands.length = 0;
    const red = await redeemReq(s.rid, body.ticket);
    expect(env.commands).toEqual(["evalsha"]); // redeem: exactly one EVALSHA
    expect(red.statusCode).toBe(200);
    const rr = red.json<RedeemResponse>();
    expect(rr.expiresIn).toBe(120);
    const url = new URL(rr.redirectUrl);
    expect(url.searchParams.get("x")).toBe("1"); // existing query preserved
    expect(url.searchParams.get("flowgate_token")).toBe(rr.admissionToken);

    const jwks = await env.app.inject({ url: "/.well-known/flowgate-jwks.json" });
    expect(jwks.headers["cache-control"]).toBe("public, max-age=3600");
    // Review H13: every key names its purpose, one per keyring, and kids never repeat across purposes.
    const tagged = jwks.json<{ keys: { kid: string; fg_use?: string }[] }>().keys;
    expect(new Set(tagged.map((k) => k.fg_use))).toEqual(
      new Set(["state", "admission", "snapshot"]),
    );
    expect(new Set(tagged.map((k) => k.kid)).size).toBe(tagged.length);
    const keys = new Map(
      jwks
        .json<{ keys: { kid: string; x: string }[] }>()
        .keys.map((k) => [k.kid, publicKeyFromJwk(k)] as const),
    );
    const adm: AdmissionClaims = verifyAdmission(rr.admissionToken, { keys, nowSec: nowSec() });
    expect(adm).toMatchObject({
      rid: s.rid,
      qid: body.qid,
      rt: "queue",
      sv: 20,
      sm: "f",
      tgt: TARGET,
    });
    expect(adm.exp - adm.iat).toBe(120);

    const payload = JSON.stringify({ rid: s.rid });
    const path = `/v1/admissions/${adm.jti}/consume`;
    await grantRoom(s.rid);
    env.commands.length = 0;
    const c1 = await env.app.inject({
      method: "POST",
      url: path,
      headers: connector("POST", path, payload),
      payload,
    });
    expect(env.commands).toEqual(["evalsha"]);
    expect(c1.statusCode).toBe(204);
    const c2 = await env.app.inject({
      method: "POST",
      url: path,
      headers: connector("POST", path, payload),
      payload,
    });
    expect(c2.statusCode).toBe(409);
    expect(c2.json().code).toBe("ALREADY_USED");

    // Review H11: redeem.lua XADDed the outcome to the room's stream; the controller (here: the helper) drains it.
    expect(await env.redis.xlen(roomKeys(s.rid).outcomes)).toBe(1);
    await drainOutcomes(env.redis, env.pool, s.rid);
    expect(await env.redis.xlen(roomKeys(s.rid).outcomes)).toBe(0);
    const rows = await env.pool.query(
      "SELECT status, redirects FROM queue_item_outcome WHERE room_id=$1 AND qid=$2",
      [s.rid, body.qid],
    );
    expect(rows.rows).toEqual([{ status: "redeemed", redirects: 1 }]);
    await clearOutcomes(s.rid);
  });

  it("FIFO flow after T0 issues a plaintext-k ticket and redeems", async () => {
    const s = await room();
    await ctlTick(env, s, { cmd: "queue" });
    const enq = await doEnqueue(env, s.rid);
    expect(enq.res.statusCode).toBe(201);
    const b = enq.res.json<{ ticket: string; phase: string }>();
    expect(b.phase).toBe("q");
    const t = verifyTicket(b.ticket, { keys: env.config.keyrings.ticket.verify, nowSec: nowSec() });
    expect(t.k).toBe(FIFO_BASE + 1);
    expect(t.ke).toBeUndefined();

    expect((await redeemReq(s.rid, b.ticket)).statusCode).toBe(425);
    await ctlTick(env, s, { advanceN: 1 });
    expect((await redeemReq(s.rid, b.ticket)).statusCode).toBe(200);
    expect((await redeemReq(s.rid, b.ticket)).statusCode).toBe(200); // token-lost fallback
    await drainOutcomes(env.redis, env.pool, s.rid);
    const rows = await env.pool.query("SELECT 1 FROM queue_item_outcome WHERE room_id=$1", [s.rid]);
    expect(rows.rowCount).toBe(1); // logged once
    await clearOutcomes(s.rid);
  });

  it("an item rebuilt at redeem carries enqAt = the ticket's iat (review #124)", async () => {
    const s = await room();
    await ctlTick(env, s, { cmd: "queue" });
    const enq = await doEnqueue(env, s.rid);
    const b = enq.res.json<{ ticket: string }>();
    const t = verifyTicket(b.ticket, { keys: env.config.keyrings.ticket.verify, nowSec: nowSec() });
    await env.redis.del(itemKey(s.rid, t.qid)); // lost at a failover
    await ctlTick(env, s, { advanceN: 1 });
    expect((await redeemReq(s.rid, b.ticket)).statusCode).toBe(200);
    const item = await env.redis.hgetall(itemKey(s.rid, t.qid));
    expect(item.rebuilt).toBe("1");
    expect(item.enqAt).toBe(String(t.iat * 1000));
    await clearOutcomes(s.rid);
  });

  it("redeem returns 425 + Retry-After when the bucket is empty", async () => {
    const s = await room();
    await ctlTick(env, s, { cmd: "queue" });
    const b = (await doEnqueue(env, s.rid)).res.json<{ ticket: string }>();
    await ctlTick(env, s, { advanceN: 1 });
    await env.redis.hset(`flowgate:{${s.rid}}:bucket`, "tokens", "0", "ratePerMs", "0.01");
    const r = await redeemReq(s.rid, b.ticket);
    expect(r.statusCode).toBe(425);
    expect(r.json().code).toBe("RATE_LIMITED");
    expect(Number(r.headers["retry-after"])).toBeGreaterThanOrEqual(1);
  });
});

describe("enqueue guards", () => {
  it("dedupes identity holders (200 existing, same qid); required room rejects anonymous", async () => {
    const { jwks, sign } = fakeJwks("ES256");
    const identity = new JwksIdentityVerifier("http://jwks.test/keys", () => env2.clock.now, jwks);
    const env2 = await setupEnv({ identity });
    try {
      const s = await seedRoom(env2, { identityPolicy: "required" });
      rooms.push(s.rid);
      const anon = await doEnqueue(env2, s.rid);
      expect(anon.res.statusCode).toBe(403);
      expect(anon.res.json().code).toBe("ROOM_REQUIRES_LOGIN");

      const jwt = sign({ sub: "user-42", exp: Math.floor(env2.clock.now / 1000) + 600 });
      const auth = { authorization: `Bearer ${jwt}` };
      const a = await doEnqueue(env2, s.rid, { headers: auth });
      expect(a.res.statusCode).toBe(201);
      const b = await doEnqueue(env2, s.rid, { headers: auth });
      expect(b.res.statusCode).toBe(200);
      expect(b.res.json().existing).toBe(true);
      expect(b.res.json().qid).toBe(a.res.json().qid);
      const t = verifyTicket(b.res.json().ticket, {
        keys: env2.config.keyrings.ticket.verify,
        nowSec: Math.floor(env2.clock.now / 1000),
      });
      expect(t.idh).toBeTypeOf("string");

      const bad = await doEnqueue(env2, s.rid, { headers: { authorization: "Bearer junk.x.y" } });
      expect(bad.res.statusCode).toBe(403);
    } finally {
      await env2.close();
    }
  });

  describe("web login hand-off (x-flowgate-identity)", () => {
    const handoff = (
      rid: string,
      o: { sub?: string; iat?: number; exp?: number; secret?: string; kid?: string } = {},
    ) =>
      signIdentityHandoff({
        iid: IID,
        kid: o.kid ?? "ik1",
        secret: o.secret ?? IK_SECRET,
        claims: {
          v: 1,
          rid,
          sub: o.sub ?? "web-user-1",
          iat: o.iat ?? nowSec(),
          exp: o.exp ?? nowSec() + 300,
        },
      });
    const idh = (token: string) => ({ "x-flowgate-identity": token });
    const identityCount = (source: string) => {
      const m = new RegExp(`flowgate_identity_total\\{source="${source}"\\} (\\d+)`).exec(
        env.app.metrics.render(),
      );
      return m ? Number(m[1]) : 0;
    };

    it("identifies a web visitor: same user dedupes to the same place; counts as handoff", async () => {
      const s = await room({ identityPolicy: "required" });
      const before = identityCount("handoff");
      const h = idh(handoff(s.rid));
      const a = await doEnqueue(env, s.rid, { headers: h });
      expect(a.res.statusCode).toBe(201);
      const b = await doEnqueue(env, s.rid, { headers: h });
      expect(b.res.statusCode).toBe(200);
      expect(b.res.json().existing).toBe(true);
      expect(b.res.json().qid).toBe(a.res.json().qid);
      const other = await doEnqueue(env, s.rid, { headers: idh(handoff(s.rid, { sub: "u-2" })) });
      expect(other.res.json().qid).not.toBe(a.res.json().qid);
      expect(identityCount("handoff") - before).toBe(3);
    });

    it("an invalid hand-off is no login, whatever the reason (same answer for all)", async () => {
      const s = await room({ identityPolicy: "required" });
      const before = identityCount("invalid");
      const bad = [
        handoff("some-other-room"),
        handoff(s.rid, { exp: nowSec() - 1, iat: nowSec() - 301 }),
        handoff(s.rid, { exp: nowSec() + 601 }),
        handoff(s.rid, { secret: b64uEncode(randomBytes(32)) }),
        handoff(s.rid, { kid: "ik-unknown" }),
        `${handoff(s.rid).slice(0, -3)}AAA`,
        "garbage",
      ];
      const answers = new Set<string>();
      for (const token of bad) {
        const r = await doEnqueue(env, s.rid, { headers: idh(token) });
        expect(r.res.statusCode).toBe(403);
        answers.add(r.res.body);
      }
      expect(answers.size).toBe(1);
      expect(JSON.parse([...answers][0] as string).code).toBe("ROOM_REQUIRES_LOGIN");
      expect(identityCount("invalid") - before).toBe(bad.length);
    });

    it("optional rooms treat an invalid hand-off as anonymous; none-policy rooms ignore it", async () => {
      const opt = await room({ identityPolicy: "optional" });
      const r = await doEnqueue(env, opt.rid, { headers: idh("garbage") });
      expect(r.res.statusCode).toBe(201);
      const none = await room({ identityPolicy: "none" });
      const n = await doEnqueue(env, none.rid, { headers: idh(handoff(none.rid)) });
      expect(n.res.statusCode).toBe(201);
      expect(
        verifyTicket(n.res.json().ticket, {
          keys: env.config.keyrings.ticket.verify,
          nowSec: nowSec(),
        }).idh,
      ).toBeUndefined();
    });

    it("a valid bearer JWT wins over the hand-off", async () => {
      const { jwks, sign } = fakeJwks("ES256");
      const identity = new JwksIdentityVerifier("http://jwks.test/k", () => env2.clock.now, jwks);
      const env2 = await setupEnv({ identity });
      try {
        const s = await seedRoom(env2, { identityPolicy: "required" });
        rooms.push(s.rid);
        const jwt = sign({ sub: "jwt-user", exp: Math.floor(env2.clock.now / 1000) + 600 });
        const viaJwt = await doEnqueue(env2, s.rid, {
          headers: { authorization: `Bearer ${jwt}` },
        });
        const both = await doEnqueue(env2, s.rid, {
          headers: { authorization: `Bearer ${jwt}`, ...idh(handoff(s.rid, { sub: "web-user" })) },
        });
        expect(both.res.statusCode).toBe(200);
        expect(both.res.json().qid).toBe(viaJwt.res.json().qid);
        // An invalid bearer does not block a valid hand-off.
        const fallback = await doEnqueue(env2, s.rid, {
          headers: {
            authorization: "Bearer junk.x.y",
            ...idh(handoff(s.rid, { sub: "web-user" })),
          },
        });
        expect(fallback.res.statusCode).toBe(201);
      } finally {
        await env2.close();
      }
    });

    it("CORS preflight allows the header", async () => {
      const pre = await env.app.inject({
        method: "OPTIONS",
        url: "/v1/rooms/x/enqueue",
        headers: { origin: "https://queue.example", "access-control-request-method": "POST" },
      });
      expect(pre.headers["access-control-allow-headers"]).toContain("x-flowgate-identity");
    });
  });

  it("rejects a replayed PoW challenge", async () => {
    const s = await room();
    const first = await doEnqueue(env, s.rid);
    expect(first.res.statusCode).toBe(201);
    const replay = await env.app.inject({
      method: "POST",
      url: `/v1/rooms/${s.rid}/enqueue`,
      headers: first.headers,
      payload: {
        challenge: first.challenge,
        solution: first.solution,
        target: TARGET,
        idempotencyKey: "again",
      },
    });
    expect(replay.statusCode).toBe(403);
    expect(replay.json().code).toBe("CHALLENGE_FAILED");
  });

  it("anonymous retry with the same challenge and idempotency key returns the same place (#35)", async () => {
    const s = await room();
    const first = await doEnqueue(env, s.rid);
    expect(first.res.statusCode).toBe(201);
    const retry = (idempotencyKey: string) =>
      env.app.inject({
        method: "POST",
        url: `/v1/rooms/${s.rid}/enqueue`,
        headers: first.headers,
        payload: {
          challenge: first.challenge,
          solution: first.solution,
          target: TARGET,
          idempotencyKey,
        },
      });
    const a = first.res.json<{ qid: string; ticket: string }>();
    const same = await retry(first.idempotencyKey);
    expect(same.statusCode).toBe(200);
    const b = same.json<{ qid: string; existing: boolean; ticket: string }>();
    expect(b.existing).toBe(true);
    expect(b.qid).toBe(a.qid);
    const keyOf = (ticket: string) =>
      verifyTicket(ticket, {
        keys: env.config.keyrings.ticket.verify,
        nowSec: nowSec(),
      });
    expect(keyOf(b.ticket).ke).toBeTypeOf("string"); // pre-queue: encrypted k, same position
    expect(await env.redis.zcard(`flowgate:{${s.rid}}:cohort`)).toBe(1);
    const other = await retry("a-different-key");
    expect(other.statusCode).toBe(403);
    expect(other.json().code).toBe("CHALLENGE_FAILED");
  });

  it("rejects a challenge issued to another IP prefix", async () => {
    const s = await room();
    const first = await doEnqueue(env, s.rid, { ip: "203.0.113.5" }); // spends nothing we reuse below
    const other = await env.app.inject({
      method: "POST",
      url: `/v1/rooms/${s.rid}/enqueue`,
      headers: CF("192.0.2.77"),
      payload: {
        challenge: first.challenge,
        solution: first.solution,
        target: TARGET,
        idempotencyKey: "x",
      },
    });
    expect(other.statusCode).toBe(403);
    expect(other.json().code).toBe("CHALLENGE_FAILED");
  });

  it("rejects an expired challenge", async () => {
    const s = await room();
    const ch = await env.app.inject({
      method: "POST",
      url: `/v1/rooms/${s.rid}/challenge`,
      headers: CF("203.0.113.7"),
    });
    const { challenge } = ch.json<{ challenge: string }>();
    env.clock.now += 200_000;
    try {
      const r = await env.app.inject({
        method: "POST",
        url: `/v1/rooms/${s.rid}/enqueue`,
        headers: CF("203.0.113.7"),
        payload: { challenge, solution: "0", target: TARGET, idempotencyKey: "e" },
      });
      expect(r.statusCode).toBe(403);
      expect(r.json().code).toBe("CHALLENGE_FAILED");
    } finally {
      env.clock.now -= 200_000;
    }
  });

  it("rejects a challenge for another room and a forged signature", async () => {
    const s = await room();
    const other = await room();
    const ch = await env.app.inject({
      method: "POST",
      url: `/v1/rooms/${other.rid}/challenge`,
      headers: CF("203.0.113.7"),
    });
    const r = await env.app.inject({
      method: "POST",
      url: `/v1/rooms/${s.rid}/enqueue`,
      headers: CF("203.0.113.7"),
      payload: {
        challenge: ch.json().challenge,
        solution: "0",
        target: TARGET,
        idempotencyKey: "w",
      },
    });
    expect(r.json().code).toBe("CHALLENGE_FAILED");
    const forged = signChallenge(
      {
        rid: s.rid,
        nonce: "AAAAAAAAAAAAAAAAAAAAAA",
        ipp: hashIpPrefix(env.config.hashPepper, "203.0.113.7"),
        diff: 0,
        algo: "scrypt-lz",
        exp: nowSec() + 100,
      },
      makeConfig().keyrings.challenge.active, // a different key
    );
    const f = await env.app.inject({
      method: "POST",
      url: `/v1/rooms/${s.rid}/enqueue`,
      headers: CF("203.0.113.7"),
      payload: { challenge: forged, solution: "0", target: TARGET, idempotencyKey: "f" },
    });
    expect(f.json().code).toBe("CHALLENGE_FAILED");
  });

  it("rejects targets outside the allowlist", async () => {
    const s = await room();
    for (const target of [
      "https://evil.example/book/x",
      "https://tazkarti.example.evil.com/book/",
      "http://tazkarti.example/book/x",
      "https://user:pw@tazkarti.example/book/x",
      "javascript:alert(1)",
      "/book/x",
    ]) {
      const r = await doEnqueue(env, s.rid, { target });
      expect(r.res.statusCode, target).toBe(400);
      expect(r.res.json().code).toBe("BAD_REQUEST");
    }
  });

  it("captcha always: requires a valid token", async () => {
    const s = await room({ captcha: { mode: "always", siteKey: "sk" } });
    const none = await doEnqueue(env, s.rid);
    expect(none.res.statusCode).toBe(403);
    expect(none.res.json().code).toBe("CAPTCHA_REQUIRED");
    expect((await doEnqueue(env, s.rid, { captchaToken: "nope" })).res.json().code).toBe(
      "CAPTCHA_REQUIRED",
    );
    expect((await doEnqueue(env, s.rid, { captchaToken: "ok" })).res.statusCode).toBe(201);
  });

  it("legacy captcha mode risk: treated as always with a siteKey, off without (H4)", async () => {
    const withKey = await room({ captcha: { mode: "risk", siteKey: "sk" } });
    expect((await doEnqueue(env, withKey.rid)).res.json().code).toBe("CAPTCHA_REQUIRED");
    expect((await doEnqueue(env, withKey.rid, { captchaToken: "ok" })).res.statusCode).toBe(201);
    const noKey = await room({ captcha: { mode: "risk", siteKey: null } });
    expect((await doEnqueue(env, noKey.rid)).res.statusCode).toBe(201);
  });

  it("maps Lua errors: ended → 410, idle → 425, unknown room → 404", async () => {
    const s = await room({}, "pre");
    await ctlTick(env, s, { cmd: "queue" });
    await ctlTick(env, s, { cmd: "post" });
    expect((await doEnqueue(env, s.rid)).res.statusCode).toBe(API_ERROR_STATUS.ROOM_ENDED);
    const idle = await room({}, "idle");
    expect((await doEnqueue(env, idle.rid)).res.statusCode).toBe(425);
    const unknown = await env.app.inject({
      method: "POST",
      url: "/v1/rooms/nope-nope-1/challenge",
    });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json().code).toBe("ROOM_NOT_FOUND");
  });

  it("validates bodies strictly and returns problem+json", async () => {
    const s = await room();
    const r = await env.app.inject({
      method: "POST",
      url: `/v1/rooms/${s.rid}/enqueue`,
      payload: { challenge: "x", solution: "1", target: TARGET, idempotencyKey: "i", extra: 1 },
    });
    expect(r.statusCode).toBe(400);
    expect(r.headers["content-type"]).toContain("application/problem+json");
    expect(r.json()).toMatchObject({ status: 400, code: "BAD_REQUEST" });
    const big = await env.app.inject({
      method: "POST",
      url: `/v1/rooms/${s.rid}/enqueue`,
      headers: { "content-type": "application/json" },
      payload: JSON.stringify({ pad: "x".repeat(5000) }),
    });
    expect(big.statusCode).toBe(413);
  });
});

describe("state, info, headers", () => {
  it("serves 503 fail-closed when no state is published", async () => {
    const s = await room();
    const r = await env.app.inject({ url: `/v1/rooms/${s.rid}/state` });
    expect(r.statusCode).toBe(503);
    expect(r.headers["retry-after"]).toBe("2");
    expect(r.headers["cache-control"]).toBe("max-age=1");
  });

  it("serves RoomInfo with showUsersAhead, security and CORS headers", async () => {
    const s = await room({ showUsersAhead: false, captcha: { mode: "risk", siteKey: "sk1" } });
    const r = await env.app.inject({
      url: `/v1/rooms/${s.rid}/info`,
      headers: { origin: "https://queue.example" },
    });
    expect(r.statusCode).toBe(200);
    expect(r.headers["cache-control"]).toBe("public, max-age=60");
    expect(r.headers["referrer-policy"]).toBe("no-referrer");
    expect(r.headers["x-content-type-options"]).toBe("nosniff");
    expect(r.headers["access-control-allow-origin"]).toBe("https://queue.example");
    expect(r.json<RoomInfo>()).toMatchObject({
      rid: s.rid,
      showUsersAhead: false,
      bookingWindowSec: 600,
      configVersion: 1,
      captcha: { provider: "turnstile", siteKey: "sk1" },
    });
    const other = await env.app.inject({
      url: `/v1/rooms/${s.rid}/info`,
      headers: { origin: "https://evil.example" },
    });
    expect(other.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("refreshes cached config on pub/sub", async () => {
    const env2 = await setupEnv({ deps: { roomConfigRefreshMs: 100, subscribeConfig: true } });
    try {
      const s = await seedRoom(env2);
      rooms.push(s.rid);
      expect((await env2.app.inject({ url: `/v1/rooms/${s.rid}/info` })).json().configVersion).toBe(
        1,
      );
      await env2.redis.set(`flowgate:{${s.rid}}:config`, JSON.stringify({ ...s.cfg, version: 2 }));
      await env2.redis.publish("flowgate:config", s.rid);
      await new Promise((r) => setTimeout(r, 300));
      expect((await env2.app.inject({ url: `/v1/rooms/${s.rid}/info` })).json().configVersion).toBe(
        2,
      );
    } finally {
      await env2.close();
    }
  });

  it("health and readiness", async () => {
    expect((await env.app.inject({ url: "/healthz" })).statusCode).toBe(200);
    expect((await env.app.inject({ url: "/readyz" })).statusCode).toBe(200);
  });
});

describe("ticket status", () => {
  it("returns eligibleUntil and rate-limits to 1 per 30 s per qid", async () => {
    const s = await room();
    await ctlTick(env, s, { cmd: "queue" });
    const e = (await doEnqueue(env, s.rid)).res.json<{ ticket: string; qid: string }>();
    await ctlTick(env, s, { advanceN: 1 });
    const url = `/v1/rooms/${s.rid}/tickets/${e.qid}`;

    env.commands.length = 0;
    const r1 = await env.app.inject({ url, headers: th(e.ticket) });
    expect(env.commands).toEqual(["evalsha"]);
    expect(r1.statusCode).toBe(200);
    const st = r1.json<TicketStatusResponse>();
    expect(st).toMatchObject({ status: "waiting", eligible: true, usersAhead: 0 });
    expect(st.eligibleUntil).toBeGreaterThan(Date.now());

    const r2 = await env.app.inject({ url, headers: th(e.ticket) });
    expect(r2.statusCode).toBe(429);
    expect(r2.json().code).toBe("TOO_MANY_REQUESTS");
    expect(Number(r2.headers["retry-after"])).toBeGreaterThan(0);
    env.clock.now += 31_000;
    expect((await env.app.inject({ url, headers: th(e.ticket) })).statusCode).toBe(200);
    env.clock.now -= 31_000;
  });

  it("rejects missing, foreign and mismatched tickets", async () => {
    const s = await room();
    const other = await room();
    const e = (await doEnqueue(env, s.rid)).res.json<{ ticket: string; qid: string }>();
    const get = (url: string, headers = {}) => env.app.inject({ url, headers });
    expect((await get(`/v1/rooms/${s.rid}/tickets/${e.qid}`)).statusCode).toBe(401);
    expect((await get(`/v1/rooms/${other.rid}/tickets/${e.qid}`, th(e.ticket))).statusCode).toBe(
      401,
    );
    expect(
      (await get(`/v1/rooms/${s.rid}/tickets/${"A".repeat(22)}`, th(e.ticket))).statusCode,
    ).toBe(401);
  });
});

describe("cancel and consume auth", () => {
  it("visitor cancel with the ticket → 204, item cancelled, outcome row", async () => {
    const s = await room();
    const e = (await doEnqueue(env, s.rid)).res.json<{ ticket: string; qid: string }>();
    const r = await env.app.inject({
      method: "POST",
      url: `/v1/rooms/${s.rid}/tickets/${e.qid}/cancel`,
      headers: th(e.ticket),
    });
    expect(r.statusCode).toBe(204);
    expect(await env.redis.hget(`flowgate:{${s.rid}}:q:${e.qid}`, "status")).toBe("cancelled");
    await drainOutcomes(env.redis, env.pool, s.rid);
    const rows = await env.pool.query(
      "SELECT status FROM queue_item_outcome WHERE room_id=$1 AND qid=$2",
      [s.rid, e.qid],
    );
    expect(rows.rows).toEqual([{ status: "cancelled" }]);
    await clearOutcomes(s.rid);
  });

  it("connector cancel (completed) works; bad signature and no credentials → 401", async () => {
    const s = await room();
    const e = (await doEnqueue(env, s.rid)).res.json<{ qid: string }>();
    const path = `/v1/rooms/${s.rid}/tickets/${e.qid}/cancel`;
    const payload = JSON.stringify({ reason: "completed" });
    await grantRoom(s.rid);
    const bad = await env.app.inject({
      method: "POST",
      url: path,
      headers: connector("POST", path, payload, "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"),
      payload,
    });
    expect(bad.statusCode).toBe(401);
    expect((await env.app.inject({ method: "POST", url: path })).statusCode).toBe(401);
    const ok = await env.app.inject({
      method: "POST",
      url: path,
      headers: connector("POST", path, payload),
      payload,
    });
    expect(ok.statusCode).toBe(204);
    expect(await env.redis.hget(`flowgate:{${s.rid}}:q:${e.qid}`, "status")).toBe("completed");
    await drainOutcomes(env.redis, env.pool, s.rid);
    await clearOutcomes(s.rid);
  });

  it("consume rejects a tampered body signature", async () => {
    const s = await room();
    const payload = JSON.stringify({ rid: s.rid });
    const path = `/v1/admissions/${"B".repeat(22)}/consume`;
    const r = await env.app.inject({
      method: "POST",
      url: path,
      headers: connector("POST", path, `${payload} `),
      payload,
    });
    expect(r.statusCode).toBe(401);
  });
});

describe("connector room scope (#37)", () => {
  it("consume and connector cancel require the room in the latest published snapshot", async () => {
    const s = await room();
    const e = (await doEnqueue(env, s.rid)).res.json<{ qid: string }>();
    const jti = "C".repeat(22);
    const consumePath = `/v1/admissions/${jti}/consume`;
    const consumeBody = JSON.stringify({ rid: s.rid });
    const cancelPath = `/v1/rooms/${s.rid}/tickets/${e.qid}/cancel`;
    const cancelBody = JSON.stringify({ reason: "completed" });
    const callConsume = () =>
      env.app.inject({
        method: "POST",
        url: consumePath,
        headers: connector("POST", consumePath, consumeBody),
        payload: consumeBody,
      });
    const callCancel = () =>
      env.app.inject({
        method: "POST",
        url: cancelPath,
        headers: connector("POST", cancelPath, cancelBody),
        payload: cancelBody,
      });

    const c1 = await callConsume();
    expect(c1.statusCode).toBe(403);
    expect(c1.json().code).toBe("FORBIDDEN");
    expect((await callCancel()).statusCode).toBe(403);
    expect(await env.redis.hget(`flowgate:{${s.rid}}:q:${e.qid}`, "status")).toBe("waiting");

    await grantRoom(s.rid);
    expect((await callConsume()).statusCode).toBe(204);
    expect((await callCancel()).statusCode).toBe(204);
    await drainOutcomes(env.redis, env.pool, s.rid);
    await clearOutcomes(s.rid);
  });
});

describe("integration config", () => {
  const url = `/v1/integrations/${IID}/config`;
  const auth = () => ({ authorization: `Bearer ${readKey}` });

  it("serves the latest JWS with ETag and 304", async () => {
    const r = await env.app.inject({ url, headers: auth() });
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-type"]).toContain("application/jose");
    expect(r.headers.etag).toBe('"v2"');
    expect(r.body).toBe("jws-v2");
    expect(
      (await env.app.inject({ url, headers: { ...auth(), "if-none-match": '"v2"' } })).statusCode,
    ).toBe(304);
    expect(
      (await env.app.inject({ url, headers: { ...auth(), "if-none-match": '"v1"' } })).statusCode,
    ).toBe(200);
  });

  it("rejects a bad or missing read key and unknown integrations", async () => {
    expect(
      (await env.app.inject({ url, headers: { authorization: "Bearer wrong" } })).statusCode,
    ).toBe(401);
    expect((await env.app.inject({ url })).statusCode).toBe(401);
    expect(
      (await env.app.inject({ url: "/v1/integrations/nope/config", headers: auth() })).statusCode,
    ).toBe(401);
  });
});
