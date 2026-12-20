import type { ConnectorEvent, DecisionRecord } from "@flowgate/connector-core";
import {
  type AdmissionClaims,
  b64uEncode,
  cookieName,
  HEADERS,
  type IntegrationConfigSnapshot,
  JWS_TYP,
} from "@flowgate/protocol";
import {
  type ConnectorSecret,
  ed25519FromSeed,
  hashIdentity,
  jwks,
  signAdmission,
  signJws,
  verifyConnectorRequest,
} from "@flowgate/protocol/node";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type FlowGateConnectorOptions, flowgate } from "../src/index.ts";

const signing = ed25519FromSeed(new Uint8Array(32).fill(1), "k1");
const secret = b64uEncode(new Uint8Array(32).fill(7));
const keys: ConnectorSecret[] = [{ kid: "ik1", secret, status: "active" }];
const pepper = "pepper";
const HOST = "tazkarti.test";
const BASE = `http://${HOST}`;

const snapshot = (
  over: Partial<IntegrationConfigSnapshot["rooms"][string]> = {},
): IntegrationConfigSnapshot => ({
  v: 1,
  iid: "tz",
  version: 1,
  queueBaseUrl: "https://queue.test",
  publishedAt: "2026-01-01T00:00:00Z",
  rooms: {
    r1: {
      rid: "r1",
      enabled: true,
      mode: "scheduled",
      sessionValidityMin: 20,
      sessionMode: "f",
      cookieDomain: null,
      singleUseAdmission: false,
      consumeFailPolicy: "closed",
      identityRequired: false,
      linkedRoomIds: [],
      safetyNet: null,
      ...over,
    },
  },
  rules: [
    {
      name: "book",
      triggers: [
        {
          logic: "and",
          parts: [
            {
              validator: "path",
              operator: "starts-with",
              values: ["/book"],
              negate: false,
              ignoreCase: false,
            },
          ],
        },
      ],
      action: { type: "queue", rid: "r1" },
    },
  ],
});

interface Fake {
  app: FastifyInstance;
  url: string;
  consumeCalls: Array<{ jti: string; verified: boolean }>;
  consumeStatus: number;
  cancelled: string[];
  /** try-pass: status/body to answer, `hang` to never answer; verified = HMAC signature ok. */
  tryPass: { status: number; body: unknown; hang: boolean };
  tryPassCalls: Array<{ rid: string; body: Record<string, string>; verified: boolean }>;
  config: { body: string; etag: string };
}

async function fakeFrontApi(): Promise<Fake> {
  const app = Fastify();
  const fake = {
    app,
    url: "",
    consumeCalls: [] as Fake["consumeCalls"],
    consumeStatus: 204,
    cancelled: [] as string[],
    tryPass: { status: 200, body: { decision: "queue", queueUrl: "https://x" }, hang: false },
    tryPassCalls: [] as Fake["tryPassCalls"],
    config: { body: "", etag: '"v1"' },
  };
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("*", { parseAs: "string" }, (_r, b, d) => d(null, b));
  app.get("/.well-known/flowgate-jwks.json", async () => jwks([signing]));
  app.get("/v1/integrations/tz/config", async (req, reply) => {
    if (req.headers.authorization !== "Bearer read-key") return reply.code(401).send();
    return reply.header("etag", fake.config.etag).send(fake.config.body);
  });
  app.post("/v1/admissions/:jti/consume", async (req, reply) => {
    const v = verifyConnectorRequest(
      {
        method: "POST",
        pathWithQuery: req.url,
        body: req.body as string,
        headers: req.headers as Record<string, string>,
      },
      new Map([["tz", keys]]),
    );
    fake.consumeCalls.push({ jti: (req.params as { jti: string }).jti, verified: v.ok });
    return reply.code(fake.consumeStatus).send();
  });
  app.post("/v1/rooms/:rid/try-pass", async (req, reply) => {
    const v = verifyConnectorRequest(
      {
        method: "POST",
        pathWithQuery: req.url,
        body: req.body as string,
        headers: req.headers as Record<string, string>,
      },
      new Map([["tz", keys]]),
    );
    fake.tryPassCalls.push({
      rid: (req.params as { rid: string }).rid,
      body: JSON.parse(req.body as string),
      verified: v.ok,
    });
    if (fake.tryPass.hang) return new Promise(() => undefined);
    return reply.code(fake.tryPass.status).send(fake.tryPass.body);
  });
  app.post("/v1/rooms/:rid/tickets/:qid/cancel", async (req, reply) => {
    fake.cancelled.push((req.params as { qid: string }).qid);
    return reply.code(204).send();
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  fake.url = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  return fake;
}

let fake: Fake;
let events: ConnectorEvent[];
const apps: FastifyInstance[] = [];

async function sampleApp(
  bootstrap: IntegrationConfigSnapshot,
  extra: Partial<FlowGateConnectorOptions> = {},
): Promise<FastifyInstance> {
  const app = Fastify({ trustProxy: true });
  await app.register(flowgate, {
    integrationId: "tz",
    configUrl: `${fake.url}/v1/integrations/tz/config`,
    readKey: "read-key",
    jwksUrl: `${fake.url}/.well-known/flowgate-jwks.json`,
    integrationKeys: keys,
    pepper,
    bootstrapConfig: bootstrap,
    frontApiBaseUrl: fake.url,
    poll: false,
    onEvent: (e) => events.push(e),
    ...extra,
  });
  app.get("/book/:id", async () => ({ ok: true }));
  app.get("/open", async () => ({ open: true }));
  app.get("/book/who", async (req) => ({ visitor: req.flowgate ?? null }));
  app.get("/open/who", async (req) => ({ visitor: req.flowgate ?? null }));
  app.get("/done", async () => "bye");
  await app.ready();
  apps.push(app);
  return app;
}

const token = (over: Partial<AdmissionClaims> = {}) =>
  signAdmission(
    {
      rid: "r1",
      qid: "q1",
      rt: "queue",
      iat: Math.floor(Date.now() / 1000) - 5,
      exp: Math.floor(Date.now() / 1000) + 60,
      tgt: `${BASE}/book/1`,
      sv: 20,
      sm: "f",
      jti: "jti-1",
      ...over,
    },
    { kid: "k1", privateKey: signing.privateKey },
  );
const get = (app: FastifyInstance, url: string, headers: Record<string, string> = {}) =>
  app.inject({ method: "GET", url, headers: { host: HOST, ...headers } });
const NAV = { accept: "text/html" };

beforeEach(async () => {
  fake = await fakeFrontApi();
  events = [];
});
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
  await fake.app.close();
});

describe("connector-fastify", () => {
  it("redirects a navigation without a session to the queue (no-store)", async () => {
    const app = await sampleApp(snapshot());
    const res = await get(app, "/book/1?x=1", NAV);
    expect(res.statusCode).toBe(302);
    expect(res.headers["cache-control"]).toBe("no-store");
    const loc = new URL(res.headers.location as string);
    expect(loc.origin + loc.pathname).toBe("https://queue.test/r/r1");
    expect(loc.searchParams.get("target")).toBe(`${BASE}/book/1?x=1`);
  });

  it("lets non-matching requests through", async () => {
    const app = await sampleApp(snapshot());
    const res = await get(app, "/open", NAV);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ open: true });
  });

  it("returning with a valid token sets a cookie and redirects to the clean URL; the cookie then passes", async () => {
    const app = await sampleApp(snapshot());
    const res = await get(app, `/book/1?flowgate_token=${token()}`, NAV);
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe(`${BASE}/book/1`);
    const setCookie = ([] as string[]).concat(
      res.headers["set-cookie"] as string | string[],
    )[0] as string;
    expect(setCookie).toMatch(new RegExp(`^${cookieName("r1")}=v1\\.ik1\\.r1\\.q1\\.`));
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Max-Age=1200");
    const value = setCookie.split(";")[0] as string;
    const pass = await get(app, "/book/1", { ...NAV, cookie: value });
    expect(pass.statusCode).toBe(200);
    expect(pass.json()).toEqual({ ok: true });
  });

  it("AJAX requests get 200 with x-flowgate-redirect", async () => {
    const app = await sampleApp(snapshot());
    const res = await get(app, "/book/1", {
      accept: "application/json",
      [HEADERS.ajax]: `${BASE}/book/page`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers[HEADERS.redirect]).toContain("https://queue.test/r/r1?target=");
    expect(res.headers["access-control-expose-headers"]).toBe(HEADERS.redirect);
  });

  it("native clients get 403 QUEUE_REQUIRED JSON; token then yields x-flowgate-session", async () => {
    const app = await sampleApp(snapshot());
    const native = { accept: "application/json", "x-flowgate-client": "native" };
    const res = await get(app, "/book/1", native);
    expect(res.statusCode).toBe(403);
    expect(res.headers[HEADERS.queue]).toBe("r1");
    expect(res.json()).toEqual({
      code: "QUEUE_REQUIRED",
      rid: "r1",
      enqueueUrl: "https://queue.test/v1/rooms/r1/enqueue",
    });
    const ok = await get(app, "/book/1", { ...native, [HEADERS.token]: token() });
    expect(ok.statusCode).toBe(200);
    const session = ok.headers[HEADERS.session] as string;
    expect(session).toMatch(/^v1\.ik1\.r1\.q1\./);
    expect(ok.headers["set-cookie"]).toBeUndefined();
    const again = await get(app, "/book/1", { ...native, [HEADERS.session]: session });
    expect(again.statusCode).toBe(200);
  });

  it("single-use admissions are consumed through the signed Front API call; ALREADY_USED → queue", async () => {
    const app = await sampleApp(snapshot({ singleUseAdmission: true }));
    const first = await get(app, `/book/1?flowgate_token=${token()}`, NAV);
    expect(first.statusCode).toBe(302);
    expect(first.headers.location).toBe(`${BASE}/book/1`);
    expect(fake.consumeCalls).toEqual([{ jti: "jti-1", verified: true }]);
    fake.consumeStatus = 409;
    const second = await get(app, `/book/1?flowgate_token=${token()}`, NAV);
    expect(second.statusCode).toBe(302);
    expect(second.headers.location).toContain("https://queue.test/r/r1");
    expect(events).toContainEqual({ type: "token_rejected", rid: "r1", reason: "already_used" });
  });

  it("applies the consume fail policy when the Front API is down", async () => {
    const closed = await sampleApp(snapshot({ singleUseAdmission: true }), {
      frontApiBaseUrl: "http://127.0.0.1:1",
    });
    const res = await get(closed, `/book/1?flowgate_token=${token()}`, NAV);
    expect(res.headers.location).toContain("https://queue.test/r/r1");
    const open = await sampleApp(
      snapshot({ singleUseAdmission: true, consumeFailPolicy: "open" }),
      {
        frontApiBaseUrl: "http://127.0.0.1:1",
      },
    );
    const res2 = await get(open, `/book/1?flowgate_token=${token()}`, NAV);
    expect(res2.headers.location).toBe(`${BASE}/book/1`);
  });

  it("resolves the user through getUserId for identity-bound rooms", async () => {
    const app = await sampleApp(snapshot({ identityRequired: true }), {
      getUserId: (req) => req.headers["x-user"] as string | undefined,
    });
    const t = token({ idh: hashIdentity(pepper, "u1") });
    const bad = await get(app, `/book/1?flowgate_token=${t}`, { ...NAV, "x-user": "u2" });
    expect(bad.headers.location).toContain("queue.test");
    const good = await get(app, `/book/1?flowgate_token=${t}`, { ...NAV, "x-user": "u1" });
    expect(good.headers.location).toBe(`${BASE}/book/1`);
  });

  it("fetches the signed config on startup and replaces the bootstrap config", async () => {
    const empty: IntegrationConfigSnapshot = { ...snapshot(), rules: [] };
    fake.config.body = signJws(snapshot(), {
      typ: JWS_TYP.snapshot,
      kid: "k1",
      privateKey: signing.privateKey,
    });
    const app = await sampleApp(empty);
    expect((await get(app, "/book/1", NAV)).statusCode).toBe(302); // rules came from the fetched config
  });

  it("keeps the bootstrap config when the config endpoint serves garbage", async () => {
    fake.config.body = "garbage";
    const app = await sampleApp(snapshot());
    expect((await get(app, "/book/1", NAV)).statusCode).toBe(302);
  });

  it("fails closed with 503 on internal errors", async () => {
    const app = await sampleApp(snapshot(), {
      getUserId: () => {
        throw new Error("boom");
      },
    });
    const res = await get(app, "/book/1", NAV);
    expect(res.statusCode).toBe(503);
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("cancel action clears the cookie and calls the cancel endpoint", async () => {
    const snap = snapshot();
    snap.rules.push({
      name: "done",
      triggers: [
        {
          logic: "and",
          parts: [
            {
              validator: "path",
              operator: "equals",
              values: ["/done"],
              negate: false,
              ignoreCase: false,
            },
          ],
        },
      ],
      action: { type: "cancel", rid: "r1" },
    });
    const app = await sampleApp(snap);
    const first = await get(app, `/book/1?flowgate_token=${token()}`, NAV);
    const cookie = ([] as string[])
      .concat(first.headers["set-cookie"] as string[])[0]
      ?.split(";")[0];
    const res = await get(app, "/done", { ...NAV, cookie: cookie as string });
    expect(res.statusCode).toBe(200);
    expect(fake.cancelled).toEqual(["q1"]);
    expect(String(res.headers["set-cookie"])).toContain("Max-Age=0");
  });

  it("shadow mode: computes the decision, applies nothing, counts it", async () => {
    const records: DecisionRecord[] = [];
    const app = await sampleApp(snapshot({ singleUseAdmission: true }), {
      mode: "shadow",
      onDecision: (r) => records.push(r),
    });
    const res = await get(app, "/book/1", NAV);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(res.headers.location).toBeUndefined();
    const withToken = await get(app, `/book/1?flowgate_token=${token()}`, NAV);
    expect(withToken.statusCode).toBe(200);
    expect(withToken.headers["set-cookie"]).toBeUndefined();
    expect(fake.consumeCalls).toEqual([]);
    expect(records.map((r) => [r.mode, r.decision, r.rid, r.reason])).toEqual([
      ["shadow", "redirect", "r1", "no_session"],
      ["shadow", "redirect", "r1", "token_accepted"],
    ]);
    expect(app.flowgate.counters()).toHaveLength(2);
  });

  it("shadow mode never fails closed on internal errors", async () => {
    const app = await sampleApp(snapshot(), {
      mode: "shadow",
      getUserId: () => {
        throw new Error("boom");
      },
    });
    expect((await get(app, "/book/1", NAV)).statusCode).toBe(200);
  });

  it("reads the mode from FLOWGATE_CONNECTOR_MODE when the option is absent", async () => {
    process.env.FLOWGATE_CONNECTOR_MODE = "shadow";
    try {
      const app = await sampleApp(snapshot());
      expect((await get(app, "/book/1", NAV)).statusCode).toBe(200);
    } finally {
      delete process.env.FLOWGATE_CONNECTOR_MODE;
    }
  });

  it("consume answered 403 FORBIDDEN is a loud config error and follows the room policy", async () => {
    fake.consumeStatus = 403;
    const app = await sampleApp(snapshot({ singleUseAdmission: true }));
    const res = await get(app, `/book/1?flowgate_token=${token()}`, NAV);
    expect(res.headers.location).toContain("https://queue.test/r/r1");
    expect(events).toContainEqual({
      type: "front_api_config_error",
      op: "consume",
      status: 403,
      rid: "r1",
    });
  });

  describe("safety-net rooms", () => {
    const net = (policy: "open" | "closed" = "open") =>
      snapshot({
        mode: "safety_net",
        safetyNet: { timeoutPolicy: policy, timeoutSessionMin: 3, tryPassTimeoutMs: 300 },
      });
    const passToken = () =>
      token({ rt: "safetynet", qid: "sn-1", tgt: `${BASE}/book/1?x=1`, jti: "jti-sn" });

    it("try-pass PASS: signed call, session cookie (rt=safetynet), request continues", async () => {
      fake.tryPass.body = { decision: "pass", admissionToken: passToken(), expiresIn: 60 };
      const app = await sampleApp(net());
      const res = await get(app, "/book/1?x=1", { ...NAV, "user-agent": "vitest-ua" });
      expect(res.statusCode).toBe(200);
      expect(String(res.headers["set-cookie"])).toMatch(
        new RegExp(`${cookieName("r1")}=v1\\.ik1\\.r1\\.sn-1\\.\\d+\\.20\\.f\\.safetynet\\.`),
      );
      expect(fake.tryPassCalls).toHaveLength(1);
      expect(fake.tryPassCalls[0]).toMatchObject({
        rid: "r1",
        verified: true,
        body: { url: `${BASE}/book/1?x=1`, ua: "vitest-ua" },
      });
      expect(fake.tryPassCalls[0]?.body.clientIpHash).toMatch(/^[A-Za-z0-9_-]+$/);
      // session reuse: no second call
      const cookie = String(res.headers["set-cookie"]).split(";")[0] as string;
      const again = await get(app, "/book/1?x=1", { ...NAV, cookie });
      expect(again.statusCode).toBe(200);
      expect(fake.tryPassCalls).toHaveLength(1);
    });

    it("try-pass QUEUE redirects to the queue", async () => {
      const app = await sampleApp(net());
      const res = await get(app, "/book/1", NAV);
      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toContain("https://queue.test/r/r1");
    });

    it("timeout + open → short rt=timeout session; closed → 503", async () => {
      fake.tryPass.hang = true;
      const open = await sampleApp(net("open"));
      const res = await get(open, "/book/1", NAV);
      expect(res.statusCode).toBe(200);
      expect(String(res.headers["set-cookie"])).toContain(".3.f.timeout.");
      expect(String(res.headers["set-cookie"])).toContain("Max-Age=180");
      expect(events).toContainEqual({
        type: "try_pass_failed",
        rid: "r1",
        reason: "timeout",
        policy: "open",
      });
      const closed = await sampleApp(net("closed"));
      const res2 = await get(closed, "/book/1", NAV);
      expect(res2.statusCode).toBe(503);
      expect(res2.json()).toEqual({ code: "CONNECTOR_ERROR" });
    });

    it("Review H1: any HTTP answer fails closed (queue), even with an open policy", async () => {
      for (const status of [429, 503, 404]) {
        fake.tryPass.status = status;
        fake.tryPass.body = {};
        const app = await sampleApp(net("open"));
        const res = await get(app, "/book/1", NAV);
        expect(res.statusCode).toBe(302);
        expect(res.headers.location).toContain("https://queue.test/r/r1");
        expect(res.headers["set-cookie"]).toBeUndefined();
        await app.close();
      }
      expect(events).toContainEqual(expect.objectContaining({ type: "try_pass_fail_closed" }));
    });

    it("Review H1: a timeout right after a queue answer fails closed (connector memory)", async () => {
      const app = await sampleApp(net("open"));
      expect((await get(app, "/book/1", NAV)).statusCode).toBe(302); // queue answer remembered
      fake.tryPass.hang = true;
      const res = await get(app, "/book/1", NAV);
      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toContain("https://queue.test/r/r1");
      expect(events).toContainEqual({
        type: "try_pass_fail_closed",
        rid: "r1",
        reason: "timeout",
        why: "recent_queue",
      });
    });

    it("shadow mode never calls try-pass", async () => {
      const app = await sampleApp(net(), { mode: "shadow" });
      const res = await get(app, "/book/1", NAV);
      expect(res.statusCode).toBe(200);
      expect(fake.tryPassCalls).toEqual([]);
      expect(app.flowgate.counters()).toContainEqual(
        expect.objectContaining({ reason: "would_try_pass", mode: "shadow" }),
      );
    });
  });
});

describe("request.flowgate (visitor accessor)", () => {
  const JSON_ACCEPT = { accept: "application/json" };
  const REAL = "Q7mK2xT9bVwL4nR8sD1fGh";

  it("is undefined on requests no rule matched", async () => {
    const app = await sampleApp(snapshot());
    const res = await get(app, "/open/who", JSON_ACCEPT);
    expect(res.json()).toEqual({ visitor: null });
  });

  it("exposes rid, real qid, reason and via after token redemption and on the session cookie", async () => {
    const app = await sampleApp(snapshot());
    const t = token({ qid: REAL, tgt: `${BASE}/book/who` });
    const first = await get(app, `/book/who?flowgate_token=${t}`, JSON_ACCEPT);
    expect(first.json()).toEqual({
      visitor: { rid: "r1", qid: REAL, reason: "queue", via: "cookie" },
    });
    const setCookie = ([] as string[]).concat(
      first.headers["set-cookie"] as string | string[],
    )[0] as string;
    const again = await get(app, "/book/who", {
      ...JSON_ACCEPT,
      cookie: setCookie.split(";")[0] as string,
    });
    expect(again.json()).toEqual({
      visitor: { rid: "r1", qid: REAL, reason: "queue", via: "cookie" },
    });
  });

  it("leaves qid out for pseudo qids (timeout session after a failed try-pass)", async () => {
    const sn = snapshot({
      mode: "safety_net",
      safetyNet: { timeoutPolicy: "open", timeoutSessionMin: 3, tryPassTimeoutMs: 200 },
    });
    fake.tryPass.hang = true;
    const app = await sampleApp(sn);
    const res = await get(app, "/book/who", JSON_ACCEPT);
    expect(res.json()).toEqual({ visitor: { rid: "r1", reason: "timeout", via: "cookie" } });
  });

  it("is reported via header for the x-flowgate-session header", async () => {
    const app = await sampleApp(snapshot());
    const t = token({ qid: REAL, tgt: `${BASE}/book/who` });
    const res = await get(app, "/book/who", {
      ...JSON_ACCEPT,
      "x-flowgate-client": "native",
      [HEADERS.token]: t,
    });
    expect(res.json()).toEqual({
      visitor: { rid: "r1", qid: REAL, reason: "queue", via: "header" },
    });
  });
});
