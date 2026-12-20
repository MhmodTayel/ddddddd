import { randomUUID } from "node:crypto";
import {
  type AccessRule,
  type AdmissionClaims,
  FIFO_BASE,
  type RedeemResponse,
  type RoomInfo,
  solvePow,
} from "@flowgate/protocol";
import { hashIdentity, verifyAdmission, verifyPow, verifyTicket } from "@flowgate/protocol/node";
import { itemKey } from "@flowgate/redis-scripts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { JwksIdentityVerifier } from "../src/identity.ts";
import {
  CF,
  cleanupRoom,
  ctlTick,
  doEnqueue,
  type Env,
  makeConfig,
  publishState,
  seedRoom,
  setupEnv,
  TARGET,
} from "./helpers.ts";
import { fakeJwks } from "./jwt.ts";

let env: Env;
const rooms: string[] = [];
const room = async (
  rules: AccessRule[],
  over: Parameters<typeof seedRoom>[1] = {},
  phase?: "queue",
) => {
  const s = await seedRoom(env, { accessRules: rules, ...over }, phase ?? "pre");
  rooms.push(s.rid);
  return s;
};
let n = 0;
const rule = (
  action: AccessRule["action"],
  conditions: AccessRule["conditions"],
  over: Partial<AccessRule> = {},
): AccessRule => ({
  id: String(900_000 + ++n),
  action,
  conditions,
  expiresAt: null,
  note: null,
  ...over,
});

beforeAll(async () => {
  env = await setupEnv({ deps: { abuseFlushMs: 3_600_000 } });
});
afterAll(async () => {
  for (const rid of rooms) await cleanupRoom(env, rid);
  await env.close();
});

const challenge = (rid: string, ip: string, extra: Record<string, string> = {}) =>
  env.app.inject({
    method: "POST",
    url: `/v1/rooms/${rid}/challenge`,
    headers: { ...CF(ip), ...extra },
  });

function failingSolution(nonce: string, diff: number): string {
  for (let i = 0; ; i++) if (!verifyPow(nonce, String(i), diff)) return String(i);
}

async function rawEnqueue(
  rid: string,
  ip: string,
  o: {
    extra?: Record<string, string>;
    solution?: string;
    /** Send a solution guaranteed to fail (test diff is 2 bits, so a fixed guess passes 1 in 4). */
    badPow?: boolean;
    captchaToken?: string;
  } = {},
) {
  const ch = await challenge(rid, ip, o.extra);
  if (ch.statusCode !== 200) return ch;
  const { challenge: jws } = ch.json<{ challenge: string }>();
  const claims = JSON.parse(Buffer.from(jws.split(".")[1] as string, "base64url").toString());
  return env.app.inject({
    method: "POST",
    url: `/v1/rooms/${rid}/enqueue`,
    headers: { ...CF(ip), ...o.extra },
    payload: {
      challenge: jws,
      solution: o.badPow
        ? failingSolution(claims.nonce, claims.diff)
        : (o.solution ?? solvePow(claims.nonce, claims.diff)),
      target: TARGET,
      idempotencyKey: randomUUID(),
      ...(o.captchaToken ? { captchaToken: o.captchaToken } : {}),
    },
  });
}

const flushAbuse = async () => {
  await env.app.abuse.flush();
};
const abuseRows = async (rid: string) =>
  (
    await env.pool.query(
      "SELECT reason, iph, country, count FROM abuse_minute WHERE room_id = $1 ORDER BY reason",
      [rid],
    )
  ).rows;

describe("block", () => {
  it("403 BLOCKED_BY_RULE at challenge and enqueue, by CIDR; others unaffected", async () => {
    const r = rule("block", { cidrs: ["203.0.113.0/24"] });
    const s = await room([r]);
    const blocked = await challenge(s.rid, "203.0.113.50");
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json().code).toBe("BLOCKED_BY_RULE");
    const enq = await env.app.inject({
      method: "POST",
      url: `/v1/rooms/${s.rid}/enqueue`,
      headers: CF("203.0.113.51"),
      payload: { challenge: "x", solution: "y", target: TARGET, idempotencyKey: "k" },
    });
    expect(enq.statusCode).toBe(403);
    expect(enq.json().code).toBe("BLOCKED_BY_RULE");
    expect((await doEnqueue(env, s.rid, { ip: "198.51.100.1" })).res.statusCode).toBe(201);
  });

  it("matches IPv6 clients and country / user-agent from edge headers", async () => {
    const s = await room([
      rule("block", { cidrs: ["2001:db8::/32"] }),
      rule("block", { countries: ["RU"] }),
      rule("block", { uaContains: ["badbot"] }),
    ]);
    expect((await challenge(s.rid, "2001:db8::77")).statusCode).toBe(403);
    expect((await challenge(s.rid, "198.51.100.4", { "cf-ipcountry": "ru" })).statusCode).toBe(403);
    expect((await challenge(s.rid, "198.51.100.4", { "user-agent": "xBadBot/1" })).statusCode).toBe(
      403,
    );
    expect((await challenge(s.rid, "198.51.100.4", { "cf-ipcountry": "EG" })).statusCode).toBe(200);
  });

  it("an expired rule is ignored even if it is still in the snapshot", async () => {
    const s = await room([
      rule(
        "block",
        { cidrs: ["203.0.113.0/24"] },
        { expiresAt: new Date(Date.now() - 1000).toISOString() },
      ),
    ]);
    expect((await challenge(s.rid, "203.0.113.5")).statusCode).toBe(200);
  });

  it("needs no Redis round trip: challenge stays memory-only with rules", async () => {
    const s = await room([rule("block", { countries: ["RU"] }), rule("allow", { asns: [1] })]);
    await env.app.inject({ url: `/v1/rooms/${s.rid}/info` });
    env.commands.length = 0;
    await challenge(s.rid, "198.51.100.4", { "cf-ipcountry": "RU" });
    await challenge(s.rid, "198.51.100.4");
    expect(env.commands).toHaveLength(0);
  });
});

describe("challenge action", () => {
  it("forces CAPTCHA even when the room's captcha mode is off", async () => {
    const s = await room([rule("challenge", { cidrs: ["203.0.113.0/24"] })], {
      captcha: { mode: "off", siteKey: "sk" },
    });
    const noToken = await rawEnqueue(s.rid, "203.0.113.9");
    expect(noToken.statusCode).toBe(403);
    expect(noToken.json().code).toBe("CAPTCHA_REQUIRED");
    const bad = await rawEnqueue(s.rid, "203.0.113.9", { captchaToken: "nope" });
    expect(bad.json().code).toBe("CAPTCHA_REQUIRED");
    const ok = await rawEnqueue(s.rid, "203.0.113.9", { captchaToken: "ok" });
    expect(ok.statusCode).toBe(201);
    // outside the rule: no CAPTCHA
    expect((await rawEnqueue(s.rid, "198.51.100.2")).statusCode).toBe(201);
  });

  it("/info advertises the CAPTCHA site key when a challenge rule exists", async () => {
    const withRule = await room([rule("challenge", { countries: ["RU"] })], {
      captcha: { mode: "off", siteKey: "sk-1" },
    });
    const without = await room([], { captcha: { mode: "off", siteKey: "sk-1" } });
    const a = (await env.app.inject({ url: `/v1/rooms/${withRule.rid}/info` })).json<RoomInfo>();
    const b = (await env.app.inject({ url: `/v1/rooms/${without.rid}/info` })).json<RoomInfo>();
    expect(a.captcha).toEqual({ provider: "turnstile", siteKey: "sk-1" });
    expect(b.captcha).toBeNull();
  });
});

describe("allow action", () => {
  it("skips PoW and CAPTCHA but is still queued", async () => {
    const s = await room([rule("allow", { cidrs: ["192.0.2.0/24"] })], {
      pow: { enabled: true, diff: 12 },
      captcha: { mode: "always", siteKey: "sk" },
    });
    const ch = await challenge(s.rid, "192.0.2.10");
    const claims = JSON.parse(
      Buffer.from(
        ch.json<{ challenge: string }>().challenge.split(".")[1] as string,
        "base64url",
      ).toString(),
    );
    expect(claims.diff).toBe(0);
    const ok = await rawEnqueue(s.rid, "192.0.2.10", { solution: "0" });
    expect(ok.statusCode).toBe(201);
    const { qid, phase } = ok.json<{ qid: string; phase: string }>();
    expect(phase).toBe("pre");
    expect(await env.redis.exists(itemKey(s.rid, qid))).toBe(1); // a real queue place
    // another network still faces both
    const other = await rawEnqueue(s.rid, "198.51.100.77", { badPow: true });
    expect(other.statusCode).toBe(403);
    expect(other.json().code).toBe("CHALLENGE_FAILED");
  });

  it("allow does not override an earlier block (order decides)", async () => {
    const s = await room([
      rule("block", { cidrs: ["192.0.2.66/32"] }),
      rule("allow", { cidrs: ["192.0.2.0/24"] }),
    ]);
    expect((await challenge(s.rid, "192.0.2.66")).statusCode).toBe(403);
    expect((await challenge(s.rid, "192.0.2.67")).statusCode).toBe(200);
  });

  it("a replayed challenge is still rejected for allowed clients (nonce is single use)", async () => {
    const s = await room([rule("allow", { cidrs: ["192.0.2.0/24"] })]);
    const first = await doEnqueue(env, s.rid, { ip: "192.0.2.20" });
    expect(first.res.statusCode).toBe(201);
    const replay = await env.app.inject({
      method: "POST",
      url: `/v1/rooms/${s.rid}/enqueue`,
      headers: first.headers,
      payload: {
        challenge: first.challenge,
        solution: "0",
        target: TARGET,
        idempotencyKey: "again",
      },
    });
    expect(replay.statusCode).toBe(403);
  });
});

describe("abuse analytics", () => {
  it("counts rejects per reason in memory and flushes one batch to abuse_minute / access_rule_hit", async () => {
    const r = rule("block", { cidrs: ["203.0.113.0/24"] });
    const s = await room([r], { captcha: { mode: "always", siteKey: "sk" } });
    await env.pool.query("DELETE FROM abuse_minute WHERE room_id = $1", [s.rid]);

    // blocked x3 from one prefix with a country
    for (const last of [1, 2, 3])
      await challenge(s.rid, `203.0.113.${last}`, { "cf-ipcountry": "ru" });
    // pow_failed x1
    await rawEnqueue(s.rid, "198.51.100.5", { badPow: true });
    // captcha_failed x1 (token present but bad)
    await rawEnqueue(s.rid, "198.51.100.6", { captchaToken: "bad" });
    // challenge_reuse x1 (spent nonce)
    const first = await doEnqueue(env, s.rid, { ip: "198.51.100.7", captchaToken: "ok" });
    expect(first.res.statusCode).toBe(201);
    await env.app.inject({
      method: "POST",
      url: `/v1/rooms/${s.rid}/enqueue`,
      headers: first.headers,
      payload: {
        challenge: first.challenge,
        solution: first.solution,
        captchaToken: "ok",
        target: TARGET,
        idempotencyKey: "again",
      },
    });

    expect(await abuseRows(s.rid)).toEqual([]); // nothing on the request path
    await flushAbuse();
    const rows = await abuseRows(s.rid);
    const byReason = Object.fromEntries(rows.map((x) => [x.reason, x]));
    expect(byReason.rule_blocked).toMatchObject({ count: 3, country: "RU" });
    expect(byReason.pow_failed.count).toBe(1);
    expect(byReason.captcha_failed.count).toBe(1);
    expect(byReason.challenge_reuse.count).toBe(1);
    expect(byReason.rule_blocked.iph).toMatch(/^[A-Za-z0-9_-]{22}$/); // a hash, never a raw IP
    const hits = await env.pool.query(
      "SELECT sum(count)::int AS n FROM access_rule_hit WHERE rule_id = $1 AND room_id = $2",
      [r.id, s.rid],
    );
    expect(hits.rows[0].n).toBe(3);

    // a second flush adds to the same minute rows
    await challenge(s.rid, "203.0.113.4");
    await flushAbuse();
    const again = await abuseRows(s.rid);
    expect(again.find((x) => x.reason === "rule_blocked")?.count).toBe(4);
    await env.pool.query("DELETE FROM access_rule_hit WHERE rule_id = $1", [r.id]);
  });

  it("counts ticket-poll rate limiting", async () => {
    const s = await room([], {}, "queue");
    await env.pool.query("DELETE FROM abuse_minute WHERE room_id = $1", [s.rid]);
    const e = await doEnqueue(env, s.rid, { ip: "198.51.100.30" });
    const { qid, ticket } = e.res.json<{ qid: string; ticket: string }>();
    const poll = () =>
      env.app.inject({
        url: `/v1/rooms/${s.rid}/tickets/${qid}`,
        headers: { "x-flowgate-ticket": ticket },
      });
    expect((await poll()).statusCode).toBe(200);
    expect((await poll()).statusCode).toBe(429);
    await flushAbuse();
    expect((await abuseRows(s.rid)).find((x) => x.reason === "rate_limited")?.count).toBe(1);
  });
});

describe("identity binding (one place per account)", () => {
  it("required room: JWT needed, enqueue dedupes by idh, the ticket and admission carry idh", async () => {
    const { jwks, sign } = fakeJwks("ES256");
    const identity = new JwksIdentityVerifier("http://jwks.test/keys", () => env2.clock.now, jwks);
    const config = makeConfig();
    const env2 = await setupEnv({ identity, config });
    try {
      const s = await seedRoom(env2, { identityPolicy: "required" }, "queue");
      rooms.push(s.rid);
      const jwt = (sub: string) => sign({ sub, exp: Math.floor(env2.clock.now / 1000) + 600 });
      const as = (sub: string) => ({ authorization: `Bearer ${jwt(sub)}` });
      expect((await doEnqueue(env2, s.rid)).res.json().code).toBe("ROOM_REQUIRES_LOGIN");

      // same account from two different networks and tabs → one place
      const a = await doEnqueue(env2, s.rid, { ip: "198.51.100.1", headers: as("user-1") });
      const b = await doEnqueue(env2, s.rid, { ip: "198.51.100.2", headers: as("user-1") });
      const c = await doEnqueue(env2, s.rid, { ip: "198.51.100.3", headers: as("user-2") });
      expect([a.res.statusCode, b.res.statusCode, c.res.statusCode]).toEqual([201, 200, 201]);
      expect(b.res.json().qid).toBe(a.res.json().qid);
      expect(c.res.json().qid).not.toBe(a.res.json().qid);
      // the cohort/FIFO item exists once
      expect(await env2.redis.get(`flowgate:{${s.rid}}:seq`)).toBe("2");

      const idh = hashIdentity(config.hashPepper, "user-1");
      const nowSec = Math.floor(env2.clock.now / 1000);
      const t = verifyTicket(b.res.json().ticket, { keys: config.keyrings.ticket.verify, nowSec });
      expect(t.idh).toBe(idh);
      expect(t.k).toBeGreaterThanOrEqual(FIFO_BASE);

      await ctlTick(env2, s, { advanceN: 2 });
      await publishState(env2, s, { phase: "queue" });
      const red = await env2.app.inject({
        method: "POST",
        url: `/v1/rooms/${s.rid}/redeem`,
        payload: { ticket: b.res.json().ticket },
      });
      expect(red.statusCode).toBe(200);
      const jwksRes = await env2.app.inject({ url: "/.well-known/flowgate-jwks.json" });
      const { publicKeyFromJwk } = await import("@flowgate/protocol/node");
      const keys = new Map(
        jwksRes
          .json<{ keys: { kid: string; x: string }[] }>()
          .keys.map((k) => [k.kid, publicKeyFromJwk(k)] as const),
      );
      const adm: AdmissionClaims = verifyAdmission(red.json<RedeemResponse>().admissionToken, {
        keys,
        nowSec,
      });
      expect(adm.idh).toBe(idh);
      expect(adm.idh).not.toBe(hashIdentity(config.hashPepper, "user-2"));
    } finally {
      await env2.close();
    }
  });
});
