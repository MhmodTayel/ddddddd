import { describe, expect, it } from "vitest";
import { createFlowGateWorker, type FlowGateWorkerOptions } from "../src/index.ts";
import {
  baseEnv,
  ctxStub,
  FakeCache,
  FakeNet,
  integrationSecret,
  signSnapshot,
  snapshot,
  token,
} from "./harness.ts";

const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
const html = { accept: "text/html" };

function setup(over: Partial<FlowGateWorkerOptions> = {}, net = new FakeNet()) {
  const cache = new FakeCache();
  const origin: string[] = [];
  let clock = 1_000_000;
  const worker = createFlowGateWorker({
    fetch: net.fetch as typeof fetch,
    cache,
    logger: silent,
    now: () => clock,
    originFetch: async (r) => {
      origin.push(`${r.method} ${new URL(r.url).pathname}`);
      return new Response("origin-body", { headers: { "x-origin": "1" } });
    },
    ...over,
  });
  const ctx = ctxStub();
  const call = (url: string, headers: Record<string, string> = html, env = baseEnv()) =>
    worker.fetch(new Request(url, { headers }), env, ctx);
  return { worker, net, cache, origin, ctx, call, advance: (ms: number) => (clock += ms) };
}

describe("Worker decisions (same semantics as the Node adapters)", () => {
  it("passes unmatched URLs to the origin untouched", async () => {
    const { call, origin } = setup();
    const res = await call("https://shop.test/about");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("origin-body");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(origin).toEqual(["GET /about"]);
  });

  it("ignore rules pass without a session", async () => {
    const { call, origin } = setup();
    expect((await call("https://shop.test/static/app.js")).status).toBe(200);
    expect(origin).toHaveLength(1);
  });

  it("redirects visitors without a session to the queue (302, no-store); origin untouched", async () => {
    const { call, origin } = setup();
    const res = await call("https://shop.test/buy/1?x=1");
    expect(res.status).toBe(302);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const loc = new URL(res.headers.get("location") as string);
    expect(loc.origin + loc.pathname).toBe("https://queue.test/r/r1");
    expect(loc.searchParams.get("target")).toBe("https://shop.test/buy/1?x=1");
    expect(origin).toEqual([]);
  });

  it("answers AJAX callers 200 + x-flowgate-redirect and native apps 403 QUEUE_REQUIRED", async () => {
    const { call } = setup();
    const ajax = await call("https://shop.test/buy/1", {
      "x-flowgate-ajax": "https://shop.test/page",
    });
    expect(ajax.status).toBe(200);
    expect(ajax.headers.get("x-flowgate-redirect")).toContain("https://queue.test/r/r1");
    const native = await call("https://shop.test/buy/1", { "x-flowgate-client": "native" });
    expect(native.status).toBe(403);
    expect(native.headers.get("content-type")).toBe("application/json");
    expect(await native.json()).toMatchObject({ code: "QUEUE_REQUIRED", rid: "r1" });
  });

  it("accepts a valid admission token: sets the session cookie, redirects to the clean URL, then passes with the cookie", async () => {
    const { call, origin } = setup();
    const t = token();
    const res = await call(`https://shop.test/buy/1?flowgate_token=${t}&x=1`);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://shop.test/buy/1?x=1");
    const cookie = res.headers.get("set-cookie") as string;
    expect(cookie).toMatch(/^flowgate_s_r1=v1\.ik-1\.r1\.qid1\./);
    expect(cookie).toMatch(/HttpOnly/);
    expect(origin).toEqual([]);

    const value = cookie.split(";")[0] as string;
    const pass = await call("https://shop.test/buy/1", { ...html, cookie: value });
    expect(pass.status).toBe(200);
    expect(await pass.text()).toBe("origin-body");
    expect(origin).toEqual(["GET /buy/1"]);
  });

  it("rejects a token for another target / a tampered token (queue)", async () => {
    const { call } = setup();
    const res = await call(`https://shop.test/buy/2?flowgate_token=${token()}`);
    expect(res.status).toBe(302);
    expect(new URL(res.headers.get("location") as string).host).toBe("queue.test");
    const bad = await call(`https://shop.test/buy/1?flowgate_token=${token().slice(0, -3)}AAA`);
    expect(bad.status).toBe(302);
    expect(new URL(bad.headers.get("location") as string).host).toBe("queue.test");
  });

  it("token via x-flowgate-token (API caller) passes and returns the session header", async () => {
    const { call, origin } = setup();
    const res = await call("https://shop.test/buy/1", {
      "x-flowgate-client": "native",
      "x-flowgate-token": token(),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-flowgate-session")).toMatch(/^v1\.ik-1\.r1\./);
    expect(origin).toHaveLength(1);
  });

  it("single-use rooms call consume with a Front API signature the server accepts; replay queues", async () => {
    const { call, net, origin } = setup();
    const t = token({
      rid: "single",
      tgt: "https://shop.test/single/x",
      jti: "AAAAAAAAAAAAAAAAAAAAAA",
    });
    const ok = await call(`https://shop.test/single/x?flowgate_token=${t}`);
    expect(ok.status).toBe(302);
    expect(ok.headers.get("location")).toBe("https://shop.test/single/x");
    expect(net.front).toHaveLength(1);
    expect(net.front[0]?.path).toBe("/v1/admissions/AAAAAAAAAAAAAAAAAAAAAA/consume");
    expect(net.front[0]?.auth).toEqual({ ok: true, iid: "tz-web", kid: "ik-1" });
    net.consume = "already_used";
    const replay = await call(`https://shop.test/single/x?flowgate_token=${t}`);
    expect(new URL(replay.headers.get("location") as string).host).toBe("queue.test");
    net.consume = "down";
    const down = await call(`https://shop.test/single/x?flowgate_token=${t}`);
    expect(new URL(down.headers.get("location") as string).host).toBe("queue.test"); // closed
    expect(origin).toEqual([]);
  });

  it("cancel rule: clears the cookie on the origin's answer and tells the Front API", async () => {
    const { call, net } = setup();
    const t = token();
    const issued = await call(`https://shop.test/buy/1?flowgate_token=${t}`);
    const value = (issued.headers.get("set-cookie") as string).split(";")[0] as string;
    const res = await call("https://shop.test/done", { ...html, cookie: value });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("origin-body");
    expect(res.headers.get("x-origin")).toBe("1");
    expect(res.headers.get("set-cookie")).toMatch(/^flowgate_s_r1=; .*Max-Age=0/);
    expect(net.front.map((c) => c.path)).toEqual(["/v1/rooms/r1/tickets/qid1/cancel"]);
    expect(net.front[0]?.auth.ok).toBe(true);
  });

  it("session cookies signed by Node adapters verify here (cross-implementation)", async () => {
    const { formatSessionCookie } = await import("@flowgate/protocol/node");
    const now = Math.floor(Date.now() / 1000);
    const v = formatSessionCookie(
      { rid: "r1", qid: "qx", iat: now, sv: 20, sm: "f", rt: "queue" },
      "ik-1",
      integrationSecret,
    );
    const { call, origin } = setup();
    const res = await call("https://shop.test/buy/9", { ...html, cookie: `flowgate_s_r1=${v}` });
    expect(res.status).toBe(200);
    expect(origin).toEqual(["GET /buy/9"]);
  });

  it("identity rooms: getUserId binds the session; another user's cookie is rejected; no user = queue", async () => {
    let user: string | undefined = "alice";
    const { call } = setup({ getUserId: () => user });
    const t = token({
      rid: "ident",
      tgt: "https://shop.test/ident/1",
      idh: await idh("alice"),
    });
    const res = await call(`https://shop.test/ident/1?flowgate_token=${t}`);
    expect(res.status).toBe(302);
    const cookie = (res.headers.get("set-cookie") as string).split(";")[0] as string;
    expect((await call("https://shop.test/ident/1", { ...html, cookie })).status).toBe(200);
    user = "bob";
    expect((await call("https://shop.test/ident/1", { ...html, cookie })).status).toBe(302);
    user = undefined;
    expect((await call("https://shop.test/ident/1", { ...html, cookie })).status).toBe(302);
  });

  it("getUserId throwing fails closed (503) in enforce mode", async () => {
    const { call, origin } = setup({
      getUserId: () => {
        throw new Error("boom");
      },
    });
    const res = await call("https://shop.test/buy/1");
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ code: "CONNECTOR_ERROR" });
    expect(res.headers.get("retry-after")).toBe("5");
    expect(origin).toEqual([]);
  });

  it("safety-net try-pass: pass issues a session; failure with closed policy is 503", async () => {
    const { call, net } = setup();
    const admission = token({ rid: "sn", rt: "safetynet", tgt: "https://shop.test/sn/1" });
    net.tryPass = () => Response.json({ decision: "pass", admissionToken: admission });
    const ok = await call("https://shop.test/sn/1", { ...html, "cf-connecting-ip": "203.0.113.5" });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("set-cookie")).toMatch(/^flowgate_s_sn=v1\.ik-1\.sn\.qid1\./);
    expect(JSON.parse(net.front[0]?.body as string).clientIpHash).toMatch(/^[A-Za-z0-9_-]{22}$/);
    // Review H1: an HTTP answer (any non-200) fails closed with the queue redirect, never a pass.
    net.tryPass = () => new Response("x", { status: 500 });
    const http = await call("https://shop.test/sn/1");
    expect(http.status).toBe(302);
    expect(http.headers.get("location")).toContain("/r/sn");
    expect(http.headers.get("set-cookie")).toBeNull();
    // No answer at all + closed policy: 503.
    net.tryPass = () => {
      throw new Error("network down");
    };
    const closed = await call("https://shop.test/sn/1");
    expect(closed.status).toBe(503);
  });

  it("shadow mode applies nothing and records decisions", async () => {
    const { call, origin, worker } = setup();
    const env = baseEnv({ FLOWGATE_CONNECTOR_MODE: "shadow" });
    const res = await call("https://shop.test/buy/1", html, env);
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(origin).toEqual(["GET /buy/1"]);
    expect(worker.counters()).toEqual([
      { mode: "shadow", decision: "redirect", rid: "r1", reason: "no_session", count: 1 },
    ]);
  });

  it("an unreachable origin is a 502, not a pass", async () => {
    const { call } = setup({
      originFetch: async () => {
        throw new Error("down");
      },
    });
    expect((await call("https://shop.test/about")).status).toBe(502);
  });
});

async function idh(userId: string): Promise<string> {
  const { hashIdentity } = await import("@flowgate/protocol/node");
  return hashIdentity("test-pepper", userId);
}

describe("config and JWKS lifecycle", () => {
  it("first request on a cold isolate fetches JWKS + config (Bearer read key) before deciding", async () => {
    const { call, net } = setup();
    expect((await call("https://shop.test/buy/1")).status).toBe(302);
    expect(net.calls).toEqual([
      "GET /.well-known/flowgate-jwks.json",
      "GET /v1/integrations/tz-web/config",
    ]);
    expect(net.configAuth).toEqual(["Bearer read-key"]);
  });

  it("refreshes on TTL in the background (waitUntil) with ETag, picks up new versions, does not refetch before the TTL", async () => {
    const { call, net, ctx, advance } = setup();
    await call("https://shop.test/about");
    const n = net.calls.length;
    advance(10_000);
    await call("https://shop.test/about");
    expect(net.calls.length).toBe(n);
    advance(25_000); // 35 s since the load
    await call("https://shop.test/about");
    await ctx.settle();
    expect(net.calls.slice(n)).toEqual(["GET /v1/integrations/tz-web/config"]); // JWKS TTL is 1 h; config sent If-None-Match

    // New version removes the /buy/ rule: visitors pass after the next refresh.
    net.etag = '"e2"';
    const s = snapshot(2);
    s.rules = s.rules.filter((r) => r.name !== "buy");
    net.configBody = signSnapshot(s);
    advance(31_000);
    await call("https://shop.test/about");
    await ctx.settle();
    expect((await call("https://shop.test/buy/1")).status).toBe(200);
  });

  it("keeps the last good config when a refresh fails or the signature is bad", async () => {
    const { call, net, ctx, advance } = setup();
    await call("https://shop.test/about");
    net.configDown = true;
    advance(31_000);
    await call("https://shop.test/about");
    await ctx.settle();
    expect((await call("https://shop.test/buy/1")).status).toBe(302); // still enforced
    net.configDown = false;
    net.etag = '"bad"';
    net.configBody = `${signSnapshot(snapshot(5)).slice(0, -4)}AAAA`;
    advance(31_000);
    await call("https://shop.test/about");
    await ctx.settle();
    expect((await call("https://shop.test/buy/1")).status).toBe(302);
  });

  it("no config and no bootstrap: fails closed (503) until the first signed config arrives", async () => {
    const net = new FakeNet();
    net.configDown = true;
    const { call, advance, origin } = setup({}, net);
    expect((await call("https://shop.test/about")).status).toBe(503);
    expect(origin).toEqual([]);
    net.configDown = false;
    advance(1500);
    expect((await call("https://shop.test/about")).status).toBe(200);
    expect((await call("https://shop.test/buy/1")).status).toBe(302);
  });

  it("bootstrap config enforces while the control plane is unreachable", async () => {
    const net = new FakeNet();
    net.configDown = true;
    const { call } = setup({}, net);
    const env = baseEnv({ FLOWGATE_BOOTSTRAP_CONFIG: JSON.stringify(snapshot(1)) });
    expect((await call("https://shop.test/buy/1", html, env)).status).toBe(302);
    expect((await call("https://shop.test/about", html, env)).status).toBe(200);
  });

  it("a new isolate falls back to the Cache API copy when the control plane is down", async () => {
    const net = new FakeNet();
    const a = setup({}, net);
    expect((await a.call("https://shop.test/buy/1")).status).toBe(302);
    expect([...a.cache.store.keys()].some((k) => k.includes("config"))).toBe(true);
    expect([...a.cache.store.keys()].some((k) => k.includes("jwks"))).toBe(true);

    net.configDown = true;
    net.jwksDown = true;
    const b = setup({ cache: a.cache }, net); // fresh isolate, shared Cache API
    const res = await b.call(`https://shop.test/buy/1?flowgate_token=${token()}`);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://shop.test/buy/1"); // verified with cached JWKS
    expect(res.headers.get("set-cookie")).toMatch(/^flowgate_s_r1=/);
  });

  it("uses the KV namespace as a second last-known-good store", async () => {
    const kv = new Map<string, string>();
    const KV = {
      get: async (k: string) => kv.get(k) ?? null,
      put: async (k: string, v: string) => void kv.set(k, v),
    };
    const net = new FakeNet();
    const a = setup({ cache: null }, net);
    await a.call("https://shop.test/buy/1", html, baseEnv({ FLOWGATE_KV: KV }));
    expect([...kv.keys()].sort()).toEqual([
      "flowgate:lkg:config:tz-web",
      "flowgate:lkg:jwks:tz-web",
    ]);
    net.configDown = true;
    net.jwksDown = true;
    const b = setup({ cache: null }, net);
    expect(
      (await b.call("https://shop.test/buy/1", html, baseEnv({ FLOWGATE_KV: KV }))).status,
    ).toBe(302);
  });
});

describe("misconfiguration", () => {
  it("missing/invalid bindings fail closed; an explicit shadow Worker keeps serving", async () => {
    const { call, origin } = setup();
    const res = await call("https://shop.test/about", html, baseEnv({ FLOWGATE_PEPPER: "" }));
    expect(res.status).toBe(503);
    const bad = await call(
      "https://shop.test/about",
      html,
      baseEnv({ FLOWGATE_INTEGRATION_KEYS: "[]" }),
    );
    expect(bad.status).toBe(503);
    const mode = await call(
      "https://shop.test/about",
      html,
      baseEnv({ FLOWGATE_CONNECTOR_MODE: "bogus" }),
    );
    expect(mode.status).toBe(503);
    expect(origin).toEqual([]);
    const shadow = await call(
      "https://shop.test/about",
      html,
      baseEnv({ FLOWGATE_CONNECTOR_MODE: "shadow", FLOWGATE_PEPPER: "" }),
    );
    expect(shadow.status).toBe(200);
  });
});
