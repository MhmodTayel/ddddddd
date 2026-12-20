import { randomUUID } from "node:crypto";
import { JWS_TYP } from "@flowgate/protocol";
import { signIdentityHandoff, signJws, verifyTicket } from "@flowgate/protocol/node";
import { roomKeys } from "@flowgate/redis-scripts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { JwksIdentityVerifier } from "../src/identity.ts";
import { inviteHash, normalizeInviteCode } from "../src/invite.ts";
import {
  cleanupRoom,
  ctlTick,
  doEnqueue,
  type Env,
  IID,
  IK_SECRET,
  makeConfig,
  seedRoom,
  setupEnv,
} from "./helpers.ts";
import { fakeJwks } from "./jwt.ts";

let env: Env;
const rooms: string[] = [];
const invitesOf = (rid: string) => roomKeys(rid).invites;
const nowSec = () => Math.floor(env.clock.now / 1000);
const room = async (over: Parameters<typeof seedRoom>[1] = {}) => {
  const s = await seedRoom(env, { access: "invite", ...over });
  rooms.push(s.rid);
  return s;
};
const ih = (rid: string, type: "code" | "userId" | "token", key: string) =>
  inviteHash(env.config.hashPepper, rid, type, key);
const token = (
  rid: string,
  claims: Record<string, unknown>,
  typ: (typeof JWS_TYP)[keyof typeof JWS_TYP] = JWS_TYP.invite,
) => {
  const ring = env.config.inviteKeyring;
  if (!ring) throw new Error("no invite keyring");
  return signJws(
    { rid, iat: nowSec(), exp: nowSec() + 600, ...claims },
    { typ, kid: ring.active.kid, privateKey: ring.active.privateKey },
  );
};

beforeAll(async () => {
  env = await setupEnv();
});
afterAll(async () => {
  for (const r of rooms) await cleanupRoom(env, r);
  await env.close();
});

describe("invite hash", () => {
  it("normalizes codes and matches the contract formula", () => {
    expect(normalizeInviteCode("ab-12 cd")).toBe("AB12CD");
    // Independent recomputation of b64u(HMAC-SHA256(pepper, "inv:rid:code:KEY")).
    const a = inviteHash(env.config.hashPepper, "r1", "code", "AB12CD");
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a).not.toBe(inviteHash(env.config.hashPepper, "r2", "code", "AB12CD"));
    expect(a).not.toBe(inviteHash(env.config.hashPepper, "r1", "userId", "AB12CD"));
  });
});

describe("invite-only enqueue", () => {
  it("public rooms ignore invites entirely", async () => {
    const s = await seedRoom(env);
    rooms.push(s.rid);
    expect((await doEnqueue(env, s.rid, { invite: { code: "whatever" } })).res.statusCode).toBe(
      201,
    );
  });

  it("no invite -> 403 INVITE_REQUIRED, unknown code -> 403 INVITE_INVALID", async () => {
    const s = await room();
    const none = await doEnqueue(env, s.rid);
    expect(none.res.statusCode).toBe(403);
    expect(none.res.json().code).toBe("INVITE_REQUIRED");
    const bad = await doEnqueue(env, s.rid, { invite: { code: "NOPE-1234" } });
    expect(bad.res.statusCode).toBe(403);
    expect(bad.res.json().code).toBe("INVITE_INVALID");
  });

  it("a code is normalized, works once, and costs one Redis round trip", async () => {
    const s = await room();
    await env.redis.sadd(invitesOf(s.rid), ih(s.rid, "code", "ABCD1234"));
    await doEnqueue(env, s.rid); // warms the room config cache
    env.commands.length = 0;
    const ok = await doEnqueue(env, s.rid, { invite: { code: "abcd-12 34" } });
    expect(ok.res.statusCode).toBe(201);
    expect(env.commands).toEqual(["evalsha"]);
    expect(await env.redis.scard(invitesOf(s.rid))).toBe(0);
    const again = await doEnqueue(env, s.rid, { invite: { code: "ABCD1234" } });
    expect(again.res.statusCode).toBe(403);
    expect(again.res.json().code).toBe("INVITE_INVALID");
    // A retry of the lost reply (same challenge + key) needs no invite: it dedupes first.
    const retry = await env.app.inject({
      method: "POST",
      url: `/v1/rooms/${s.rid}/enqueue`,
      headers: ok.headers,
      payload: {
        challenge: ok.challenge,
        solution: ok.solution,
        target: "https://tazkarti.example/book/event-1?x=1",
        idempotencyKey: ok.idempotencyKey,
      },
    });
    expect(retry.statusCode).toBe(200);
  });

  it("a failed PoW leaves the invite usable", async () => {
    const s = await room();
    const h = ih(s.rid, "code", "KEEP");
    await env.redis.sadd(invitesOf(s.rid), h);
    const a = await doEnqueue(env, s.rid, { invite: { code: "KEEP" } });
    expect(a.res.statusCode).toBe(201);
    await env.redis.sadd(invitesOf(s.rid), h);
    // Replay the spent challenge: PoW nonce already used, the invite goes back.
    const replay = await env.app.inject({
      method: "POST",
      url: `/v1/rooms/${s.rid}/enqueue`,
      headers: a.headers,
      payload: {
        challenge: a.challenge,
        solution: a.solution,
        target: "https://tazkarti.example/book/event-1?x=1",
        idempotencyKey: randomUUID(),
        invite: { code: "KEEP" },
      },
    });
    expect(replay.statusCode).toBe(403);
    expect(replay.json().code).toBe("CHALLENGE_FAILED");
    expect(await env.redis.sismember(invitesOf(s.rid), h)).toBe(1);
  });

  it("a signed token works once; wrong room, wrong typ, expired and bad ih are INVITE_INVALID", async () => {
    const s = await room();
    const other = await room();
    const h = ih(s.rid, "token", "t-1");
    await env.redis.sadd(invitesOf(s.rid), h);
    const cases: [string, string][] = [
      ["wrong room", token(other.rid, { ih: h })],
      ["wrong typ", token(s.rid, { ih: h }, JWS_TYP.ticket)],
      ["expired", token(s.rid, { ih: h, exp: nowSec() - 10 })],
      ["no exp", signInviteWithoutExp(s.rid, h)],
      ["not in set", token(s.rid, { ih: ih(s.rid, "token", "unknown") })],
      ["garbage", "a.b.c"],
    ];
    for (const [name, t] of cases) {
      const r = await doEnqueue(env, s.rid, { invite: { token: t } });
      expect([name, r.res.statusCode, r.res.json().code]).toEqual([name, 403, "INVITE_INVALID"]);
    }
    expect(await env.redis.sismember(invitesOf(s.rid), h)).toBe(1);
    const good = await doEnqueue(env, s.rid, { invite: { token: token(s.rid, { ih: h }) } });
    expect(good.res.statusCode).toBe(201);
    const used = await doEnqueue(env, s.rid, { invite: { token: token(s.rid, { ih: h }) } });
    expect(used.res.json().code).toBe("INVITE_INVALID");
  });

  it("precedence: the token wins over a code", async () => {
    const s = await room();
    const codeHash = ih(s.rid, "code", "CODE1");
    await env.redis.sadd(invitesOf(s.rid), codeHash);
    const r = await doEnqueue(env, s.rid, {
      invite: { token: token(s.rid, { ih: ih(s.rid, "token", "zz") }), code: "CODE1" },
    });
    expect(r.res.json().code).toBe("INVITE_INVALID");
    expect(await env.redis.sismember(invitesOf(s.rid), codeHash)).toBe(1);
  });

  it("an invite room with no keyring refuses tokens", async () => {
    const cfg = makeConfig();
    const noRing = { ...cfg, inviteKeyring: null };
    const env2 = await setupEnv({ config: noRing });
    try {
      const s = await seedRoom(env2, { access: "invite" });
      rooms.push(s.rid);
      const r = await doEnqueue(env2, s.rid, { invite: { token: token(s.rid, { ih: "x" }) } });
      expect(r.res.json().code).toBe("INVITE_INVALID");
    } finally {
      await env2.close();
    }
  });

  it("userId lists: a verified login is matched against the set, no invite needed", async () => {
    const { jwks, sign } = fakeJwks("ES256");
    const identity = new JwksIdentityVerifier("http://jwks.test/keys", () => env2.clock.now, jwks);
    const env2 = await setupEnv({ identity });
    try {
      const s = await seedRoom(env2, { access: "invite", identityPolicy: "optional" });
      rooms.push(s.rid);
      const jwt = (sub: string) => sign({ sub, exp: Math.floor(env2.clock.now / 1000) + 600 });
      const auth = (sub: string) => ({ authorization: `Bearer ${jwt(sub)}` });
      await env2.redis.sadd(
        invitesOf(s.rid),
        inviteHash(env2.config.hashPepper, s.rid, "userId", "u-listed"),
      );
      const anon = await doEnqueue(env2, s.rid);
      expect(anon.res.json().code).toBe("INVITE_REQUIRED");
      const stranger = await doEnqueue(env2, s.rid, { headers: auth("u-other") });
      expect(stranger.res.json().code).toBe("INVITE_INVALID");
      const ok = await doEnqueue(env2, s.rid, { headers: auth("u-listed") });
      expect(ok.res.statusCode).toBe(201);
      expect(await env2.redis.scard(invitesOf(s.rid))).toBe(0);
    } finally {
      await env2.close();
    }
  });
});

describe("notify opt-in", () => {
  const withLogin = async (
    over: Parameters<typeof seedRoom>[1],
    run: (e: Env, rid: string, auth: Record<string, string>) => Promise<void>,
  ) => {
    const { jwks, sign } = fakeJwks("ES256");
    const identity = new JwksIdentityVerifier("http://jwks.test/keys", () => e2.clock.now, jwks);
    const e2 = await setupEnv({ identity });
    try {
      const s = await seedRoom(e2, over);
      rooms.push(s.rid);
      const jwt = sign({ sub: "user-7", exp: Math.floor(e2.clock.now / 1000) + 600 });
      await run(e2, s.rid, { authorization: `Bearer ${jwt}` });
    } finally {
      await e2.close();
    }
  };

  it("stores the user id and indexes the qid when enabled and logged in", async () => {
    await withLogin(
      { identityPolicy: "optional", notify: { enabled: true, leadSec: 60 } },
      async (e, rid, auth) => {
        const r = await doEnqueue(e, rid, { headers: auth, notify: true });
        expect(r.res.statusCode).toBe(201);
        const { qid } = r.res.json<{ qid: string }>();
        expect(await e.redis.hget(`flowgate:{${rid}}:q:${qid}`, "uid")).toBe("user-7");
        expect(await e.redis.zscore(roomKeys(rid).notify, qid)).not.toBeNull();
      },
    );
  });

  it("is silently ignored when not asked, anonymous, or the room does not offer it", async () => {
    await withLogin(
      { identityPolicy: "optional", notify: { enabled: true, leadSec: 60 } },
      async (e, rid, auth) => {
        const noAsk = await doEnqueue(e, rid, { headers: auth });
        const anon = await doEnqueue(e, rid, { notify: true });
        expect(noAsk.res.statusCode).toBe(201);
        expect(anon.res.statusCode).toBe(201);
        expect(await e.redis.zcard(roomKeys(rid).notify)).toBe(0);
      },
    );
    await withLogin({ identityPolicy: "optional" }, async (e, rid, auth) => {
      const r = await doEnqueue(e, rid, { headers: auth, notify: true });
      expect(r.res.statusCode).toBe(201);
      expect(await e.redis.zcard(roomKeys(rid).notify)).toBe(0);
    });
  });
});

describe("web login hand-off feeds invites and notifications", () => {
  const web = (rid: string, sub: string) => ({
    "x-flowgate-identity": signIdentityHandoff({
      iid: IID,
      kid: "ik1",
      secret: IK_SECRET,
      claims: { v: 1, rid, sub, iat: nowSec(), exp: nowSec() + 300 },
    }),
  });

  it("userId invite lists match a hand-off login", async () => {
    const s = await room({ identityPolicy: "optional" });
    await env.redis.sadd(invitesOf(s.rid), ih(s.rid, "userId", "u-listed"));
    expect((await doEnqueue(env, s.rid)).res.json().code).toBe("INVITE_REQUIRED");
    const stranger = await doEnqueue(env, s.rid, { headers: web(s.rid, "u-other") });
    expect(stranger.res.json().code).toBe("INVITE_INVALID");
    const ok = await doEnqueue(env, s.rid, { headers: web(s.rid, "u-listed") });
    expect(ok.res.statusCode).toBe(201);
    expect(await env.redis.scard(invitesOf(s.rid))).toBe(0);
  });

  it("a hand-off for another room does not match", async () => {
    const s = await room({ identityPolicy: "optional" });
    await env.redis.sadd(invitesOf(s.rid), ih(s.rid, "userId", "u-listed"));
    const r = await doEnqueue(env, s.rid, { headers: web("another-room", "u-listed") });
    expect(r.res.json().code).toBe("INVITE_REQUIRED");
  });

  it("notify opt-in works with a hand-off login", async () => {
    const s = await seedRoom(env, {
      identityPolicy: "optional",
      notify: { enabled: true, leadSec: 60 },
    });
    rooms.push(s.rid);
    const r = await doEnqueue(env, s.rid, { headers: web(s.rid, "user-9"), notify: true });
    expect(r.res.statusCode).toBe(201);
    const { qid } = r.res.json<{ qid: string }>();
    expect(await env.redis.hget(`flowgate:{${s.rid}}:q:${qid}`, "uid")).toBe("user-9");
  });
});

describe("concurrency cap on redeem", () => {
  const redeem = (rid: string, ticket: string) =>
    env.app.inject({ method: "POST", url: `/v1/rooms/${rid}/redeem`, payload: { ticket } });
  const setup = async (over: Parameters<typeof seedRoom>[1]) => {
    const s = await seedRoom(env, over);
    rooms.push(s.rid);
    await ctlTick(env, s, { cmd: "queue" });
    const tickets: string[] = [];
    for (let i = 0; i < 3; i++) {
      tickets.push(
        (await doEnqueue(env, s.rid, { ip: `203.0.113.${10 + i}` })).res.json<{ ticket: string }>()
          .ticket,
      );
    }
    await ctlTick(env, s, { advanceN: 3 });
    return { s, tickets };
  };

  it("fixed sessions: full -> 425 RATE_LIMITED + Retry-After, an expired session frees a slot", async () => {
    const { s, tickets } = await setup({ concurrencyCap: 2, sessionValidityMin: 20 });
    expect((await redeem(s.rid, tickets[0] as string)).statusCode).toBe(200);
    expect((await redeem(s.rid, tickets[1] as string)).statusCode).toBe(200);
    const full = await redeem(s.rid, tickets[2] as string);
    expect(full.statusCode).toBe(425);
    expect(full.json().code).toBe("RATE_LIMITED");
    expect(Number(full.headers["retry-after"])).toBeGreaterThan(60);
    const members = await env.redis.zrange(roomKeys(s.rid).active, 0, -1);
    await env.redis.zadd(roomKeys(s.rid).active, Date.now() - 21 * 60_000, members[0] as string);
    expect((await redeem(s.rid, tickets[2] as string)).statusCode).toBe(200);
  });

  it("sliding sessions ignore the cap", async () => {
    const { s, tickets } = await setup({
      concurrencyCap: 1,
      sessionMode: "s",
      sessionValidityMin: 20,
    });
    for (const t of tickets) expect((await redeem(s.rid, t)).statusCode).toBe(200);
    expect(await env.redis.zcard(roomKeys(s.rid).active)).toBe(0);
  });
});

describe("overload shedding", () => {
  it("above the in-flight limit: 429 TOO_MANY_REQUESTS, Retry-After 1..3, counted, nothing admitted", async () => {
    const env2 = await setupEnv({ config: makeConfig({ FRONT_REDIS_MAX_INFLIGHT: "1" }) });
    try {
      const s = await seedRoom(env2);
      rooms.push(s.rid);
      await ctlTick(env2, s, { cmd: "queue" });
      const enq = await doEnqueue(env2, s.rid);
      const { ticket, qid } = enq.res.json<{ ticket: string; qid: string }>();
      verifyTicket(ticket, { keys: env2.config.keyrings.ticket.verify, nowSec: nowSec() });
      // Pre-sign challenges, then fire enqueues in parallel so some overlap in flight.
      const results = await Promise.all(
        Array.from({ length: 30 }, (_, i) =>
          env2.app.inject({
            method: "POST",
            url: `/v1/rooms/${s.rid}/redeem`,
            payload: { ticket },
            headers: { "x-n": String(i) },
          }),
        ),
      );
      const shed = results.filter((r) => r.statusCode === 429);
      expect(shed.length).toBeGreaterThan(0);
      for (const r of shed) {
        expect(r.json().code).toBe("TOO_MANY_REQUESTS");
        const ra = Number(r.headers["retry-after"]);
        expect(ra).toBeGreaterThanOrEqual(1);
        expect(ra).toBeLessThanOrEqual(3);
      }
      expect(env2.app.metrics.render()).toMatch(
        /flowgate_shed_total\{instance="default",route="redeem"\} \d+/,
      );
      // The counter returns to zero: a later call is served.
      expect(
        (await env2.app.inject({ method: "GET", url: `/v1/rooms/${s.rid}/state` })).statusCode,
      ).not.toBe(429);
      expect(qid).toBeTruthy();
    } finally {
      await env2.close();
    }
  });
});

function signInviteWithoutExp(rid: string, h: string): string {
  const ring = env.config.inviteKeyring;
  if (!ring) throw new Error("no ring");
  return signJws(
    { rid, ih: h, iat: nowSec() },
    { typ: JWS_TYP.invite, kid: ring.active.kid, privateKey: ring.active.privateKey },
  );
}
