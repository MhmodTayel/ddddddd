import type { IntegrationConfigSnapshot } from "@flowgate/protocol";
import type { ConnectorSecret } from "@flowgate/protocol/node";
import { describe, expect, it, vi } from "vitest";
import {
  type ConnectorEvent,
  type ConnectorOptions,
  type ConnectorRequest,
  type DecisionRecord,
  FAIL_CLOSED,
  FetchFrontApi,
  FlowGateConnector,
  parseConnectorMode,
  resolveConnectorMode,
} from "../src/index.ts";
import vectors from "./vectors/decisions.json" with { type: "json" };

const snapshot = vectors.snapshot as unknown as IntegrationConfigSnapshot;
const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };

interface Calls {
  consume: string[];
  cancel: string[];
  /** Recorded when present (shadow mode must leave it empty). */
  tryPass?: string[];
}
/** `fetch` stand-in: JWKS and config endpoints are down; Front API answers as configured. */
function fakeFetch(calls: Calls, front: { consume?: number; cancel?: number } = {}): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/consume")) {
      calls.consume.push(url);
      return new Response(null, { status: front.consume ?? 204 });
    }
    if (url.includes("/try-pass")) {
      calls.tryPass?.push(url);
      throw new Error("connect ECONNREFUSED");
    }
    if (url.includes("/cancel")) {
      calls.cancel.push(url);
      return new Response(null, { status: front.cancel ?? 204 });
    }
    throw new Error("connect ECONNREFUSED");
  }) as typeof fetch;
}

function options(over: Partial<ConnectorOptions> = {}): ConnectorOptions {
  return {
    integrationId: "tz-web",
    configUrl: "http://cfg.test/v1/integrations/tz-web/config",
    readKey: "read",
    jwksUrl: "http://cfg.test/jwks.json",
    integrationKeys: vectors.keys.integrationKeys as ConnectorSecret[],
    pepper: Buffer.from(vectors.keys.pepperHex, "hex"),
    bootstrapConfig: snapshot,
    pinnedJwks: vectors.keys.admission.jwks.keys,
    frontApiBaseUrl: "http://front.test",
    poll: false,
    logger: silent,
    ...over,
  };
}

const request = (name: string): ConnectorRequest =>
  vectors.cases.find((c) => c.name.startsWith(name))?.request as unknown as ConnectorRequest;

describe("connector mode", () => {
  it("parses the env value; default is enforce; invalid values are rejected", () => {
    expect(parseConnectorMode(undefined)).toBe("enforce");
    expect(parseConnectorMode("")).toBe("enforce");
    expect(parseConnectorMode("Shadow")).toBe("shadow");
    expect(() => parseConnectorMode("log-only")).toThrow(/FLOWGATE_CONNECTOR_MODE/);
    expect(resolveConnectorMode(undefined, { FLOWGATE_CONNECTOR_MODE: "shadow" })).toBe("shadow");
    expect(resolveConnectorMode("enforce", { FLOWGATE_CONNECTOR_MODE: "shadow" })).toBe("enforce");
  });
});

describe("shadow mode over every conformance vector", () => {
  it("never applies anything or calls the Front API, and reports the same decision as enforce", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: vectors.nowSec * 1000 });
    try {
      for (const c of vectors.cases) {
        const sCalls: Calls = { consume: [], cancel: [], tryPass: [] };
        const eCalls: Calls = { consume: [], cancel: [] };
        const sRecords: DecisionRecord[] = [];
        const eRecords: DecisionRecord[] = [];
        const shadow = new FlowGateConnector(
          options({
            mode: "shadow",
            fetch: fakeFetch(sCalls),
            onDecision: (r) => sRecords.push(r),
          }),
        );
        const enforce = new FlowGateConnector(
          options({
            mode: "enforce",
            fetch: fakeFetch(eCalls),
            onDecision: (r) => eRecords.push(r),
          }),
        );
        const req = c.request as unknown as ConnectorRequest;
        const out = await shadow.handle(() => req);
        expect(out, c.name).toEqual({ kind: "continue", headers: {}, setCookies: [] });
        expect(sCalls, c.name).toEqual({ consume: [], cancel: [], tryPass: [] });
        await enforce.handle(() => req);
        const shadowed = (c as { shadow?: { decision: string; reason: string } }).shadow;
        expect({ ...sRecords[0], mode: "" }, c.name).toEqual(
          shadowed ? { ...eRecords[0], mode: "", ...shadowed } : { ...eRecords[0], mode: "" },
        );
        expect(sRecords[0]?.mode).toBe("shadow");
        expect(shadow.counters()).toHaveLength(1);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("logs one structured line per decision (not for unmatched requests) and counts all", async () => {
    const lines: Array<{ obj: object; msg?: string }> = [];
    const c = new FlowGateConnector(
      options({
        mode: "shadow",
        fetch: fakeFetch({ consume: [], cancel: [] }),
        logger: { ...silent, info: (obj, msg) => lines.push({ obj, ...(msg ? { msg } : {}) }) },
      }),
    );
    await c.handle(() => request("navigation without session"));
    await c.handle(() => request("navigation without session"));
    await c.handle(() => request("no rule matches"));
    expect(lines).toHaveLength(2);
    expect(lines[0]?.obj).toMatchObject({
      flowgateDecision: {
        mode: "shadow",
        decision: "redirect",
        rid: "match-1",
        reason: "no_session",
      },
    });
    expect(c.counters()).toEqual(
      expect.arrayContaining([
        { mode: "shadow", decision: "redirect", rid: "match-1", reason: "no_session", count: 2 },
        { mode: "shadow", decision: "ignore", reason: "no_rule", count: 1 },
      ]),
    );
  });

  it("a connector error never blocks in shadow mode but fails closed in enforce mode", async () => {
    const boom = () => {
      throw new Error("boom");
    };
    const shadow = new FlowGateConnector(options({ mode: "shadow" }));
    expect((await shadow.handle(boom)).kind).toBe("continue");
    const enforce = new FlowGateConnector(options({ mode: "enforce" }));
    expect(await enforce.handle(boom)).toBe(FAIL_CLOSED);
  });
});

describe("fail policy (active rooms fail closed)", () => {
  it("config endpoint down: the bootstrap rules keep queueing", async () => {
    const c = new FlowGateConnector(options({ fetch: fakeFetch({ consume: [], cancel: [] }) }));
    await c.start(); // config + JWKS fetch fail
    const out = await c.handle(() => request("navigation without session"));
    expect(out).toMatchObject({ kind: "respond", status: 302 });
  });

  it("JWKS down and no pinned keys: tokens cannot be verified, so the visitor is queued", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: vectors.nowSec * 1000 });
    try {
      const c = new FlowGateConnector(
        options({ pinnedJwks: [], fetch: fakeFetch({ consume: [], cancel: [] }) }),
      );
      await c.start();
      const out = await c.handle(() => request("valid token on navigation"));
      expect(out).toMatchObject({ kind: "respond", status: 302 });
      expect((out as { headers: Record<string, string> }).headers.location).toContain(
        "queue.tazkarti.com",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("no active integration key: fails closed (503), never passes", async () => {
    const retired = (vectors.keys.integrationKeys as ConnectorSecret[]).map((k) => ({
      ...k,
      status: "retired" as const,
    }));
    const c = new FlowGateConnector(options({ integrationKeys: retired }));
    expect(await c.handle(() => request("navigation without session"))).toBe(FAIL_CLOSED);
  });

  it("a rule pointing at a room missing from the snapshot fails closed (503) and is reported", async () => {
    const events: ConnectorEvent[] = [];
    const c = new FlowGateConnector(
      options({
        bootstrapConfig: { ...snapshot, rooms: {} },
        onEvent: (e) => events.push(e),
      }),
    );
    const out = await c.handle(() => request("navigation without session"));
    expect(out).toMatchObject({ kind: "respond", status: 503 });
    expect(events).toContainEqual({ type: "unknown_room", rid: "match-1" });
  });
});

describe("Front API 401/403 are configuration errors", () => {
  const keys = vectors.keys.integrationKeys as ConnectorSecret[];
  const singleUse = (policy: "open" | "closed"): IntegrationConfigSnapshot => ({
    ...snapshot,
    rooms: Object.fromEntries(
      Object.entries(snapshot.rooms).map(([k, r]) => [
        k,
        { ...r, singleUseAdmission: true, consumeFailPolicy: policy },
      ]),
    ),
  });
  const api = (status: number, errors: unknown[]) =>
    new FetchFrontApi({
      baseUrl: "http://front.test",
      iid: "tz-web",
      keys: () => keys,
      fetch: (async () => new Response(null, { status })) as typeof fetch,
      onConfigError: (e) => errors.push(e),
    });

  it("FetchFrontApi maps 403 → forbidden, 401 → unauthorized, and reports both", async () => {
    const errors: unknown[] = [];
    expect(await api(403, errors).consume("j", "r1")).toBe("forbidden");
    expect(await api(401, errors).consume("j", "r1")).toBe("unauthorized");
    expect(await api(403, errors).cancel("r1", "q1")).toBe(false);
    expect(await api(503, errors).consume("j", "r1")).toBe("unavailable");
    expect(errors).toEqual([
      { op: "consume", status: 403, rid: "r1" },
      { op: "consume", status: 401, rid: "r1" },
      { op: "cancel", status: 403, rid: "r1" },
    ]);
  });

  const tokenReq = () => request("single-use: consume ok");

  it.each([403, 401] as const)(
    "consume %i with a closed room policy → queue; loud event",
    async (status) => {
      vi.useFakeTimers({ toFake: ["Date"], now: vectors.nowSec * 1000 });
      try {
        const events: ConnectorEvent[] = [];
        const errors: string[] = [];
        const c = new FlowGateConnector(
          options({
            bootstrapConfig: singleUse("closed"),
            fetch: fakeFetch({ consume: [], cancel: [] }, { consume: status }),
            onEvent: (e) => events.push(e),
            logger: { ...silent, error: (_o, m) => errors.push(String(m)) },
          }),
        );
        const out = await c.handle(() => tokenReq());
        expect(out).toMatchObject({ kind: "respond", status: 302 });
        expect((out as { headers: Record<string, string> }).headers.location).toContain(
          "queue.tazkarti.com",
        );
        expect(events).toContainEqual({
          type: "front_api_config_error",
          op: "consume",
          status,
          rid: "match-single",
        });
        expect(events).toContainEqual(expect.objectContaining({ type: "consume_failed_closed" }));
        expect(errors.join("\n")).toContain(`answered ${status}`);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("consume 403 with an open room policy follows the policy (pass) and still shouts", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: vectors.nowSec * 1000 });
    try {
      const events: ConnectorEvent[] = [];
      const c = new FlowGateConnector(
        options({
          bootstrapConfig: singleUse("open"),
          fetch: fakeFetch({ consume: [], cancel: [] }, { consume: 403 }),
          onEvent: (e) => events.push(e),
        }),
      );
      const out = await c.handle(() => tokenReq());
      expect((out as { headers: Record<string, string> }).headers.location).not.toContain(
        "queue.tazkarti.com",
      );
      expect(events.map((e) => e.type)).toEqual(
        expect.arrayContaining(["front_api_config_error", "consume_failed_open"]),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancel 403: the request still completes, the config error is logged loudly", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: vectors.nowSec * 1000 });
    try {
      const events: ConnectorEvent[] = [];
      const c = new FlowGateConnector(
        options({
          fetch: fakeFetch({ consume: [], cancel: [] }, { cancel: 403 }),
          onEvent: (e) => events.push(e),
        }),
      );
      const out = await c.handle(() => request("cancel with a session"));
      expect(out.kind).toBe("continue");
      expect(events).toContainEqual({
        type: "front_api_config_error",
        op: "cancel",
        status: 403,
        rid: "match-1",
      });
      expect(events).toContainEqual(expect.objectContaining({ type: "cancel_failed" }));
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Review H13: admission keys are selected by fg_use", () => {
  const caseReq = request("valid token on a non-navigation request");
  const jwks = vectors.keys.admission.jwks.keys;
  const run = async (fgUse: string | undefined, otherUse?: string) => {
    vi.useFakeTimers({ toFake: ["Date"], now: vectors.nowSec * 1000 });
    try {
      const events: ConnectorEvent[] = [];
      const c = new FlowGateConnector(
        options({
          // the vectors' admission key is `jwks[0]`; every other key gets `otherUse`
          pinnedJwks: jwks.map((k, i) => ({
            ...k,
            ...((i === 0 ? fgUse : otherUse)
              ? { fg_use: (i === 0 ? fgUse : otherUse) as "state" }
              : {}),
          })),
          fetch: fakeFetch({ consume: [], cancel: [] }),
          onEvent: (e) => events.push(e),
        }),
      );
      const out = await c.handle(() => caseReq);
      return { out, events };
    } finally {
      vi.useRealTimers();
    }
  };

  it("accepts a token signed by an admission key", async () => {
    const r = await run("admission", "state");
    expect(r.out.kind).toBe("continue");
    expect(r.events.map((e) => e.type)).not.toContain("token_rejected");
  });
  it("rejects a token signed by a key whose purpose is state or snapshot", async () => {
    for (const use of ["state", "snapshot"]) {
      const r = await run(use, "admission");
      expect(r.out.kind).not.toBe("continue");
      expect(r.events).toContainEqual(
        expect.objectContaining({ type: "token_rejected", reason: expect.any(String) }),
      );
    }
  });
  it("legacy key set (no fg_use): accepts, and emits one jwks_legacy_keys warning", async () => {
    const r = await run(undefined);
    expect(r.out.kind).toBe("continue");
    expect(r.events).toContainEqual({ type: "jwks_legacy_keys", keys: jwks.length });
  });
});

describe("FetchFrontApi.tryPass", () => {
  const keys = vectors.keys.integrationKeys as ConnectorSecret[];
  const body = { clientIpHash: "iph", ua: "ua", url: "https://tazkarti.com/safety/x" };
  const api = (f: typeof fetch) =>
    new FetchFrontApi({ baseUrl: "http://front.test", iid: "tz-web", keys: () => keys, fetch: f });
  const json = (status: number, b: unknown) =>
    (async () => new Response(JSON.stringify(b), { status })) as unknown as typeof fetch;

  it("sends a signed POST to /v1/rooms/{rid}/try-pass and parses both answers", async () => {
    let seen: { url: string; headers: Record<string, string>; body: string } | undefined;
    const f = (async (u: URL, init: RequestInit) => {
      seen = {
        url: String(u),
        headers: init.headers as Record<string, string>,
        body: String(init.body),
      };
      return new Response(JSON.stringify({ decision: "pass", admissionToken: "a.b.c" }));
    }) as unknown as typeof fetch;
    expect(await api(f).tryPass("r1", body, 500)).toEqual({
      kind: "pass",
      admissionToken: "a.b.c",
    });
    expect(seen?.url).toBe("http://front.test/v1/rooms/r1/try-pass");
    expect(seen?.body).toBe(JSON.stringify(body));
    expect(
      Object.keys(seen?.headers ?? {}).some((h) => h.toLowerCase().includes("signature")),
    ).toBe(true);
    expect(
      await api(json(200, { decision: "queue", queueUrl: "https://q/r/r1" })).tryPass(
        "r1",
        body,
        500,
      ),
    ).toEqual({ kind: "queue", queueUrl: "https://q/r/r1" });
  });

  it("maps timeouts, network errors, HTTP errors and malformed bodies to error outcomes", async () => {
    const hang = ((_u: URL, init: RequestInit) =>
      new Promise((_r, rej) => {
        init.signal?.addEventListener("abort", () => rej(init.signal?.reason));
      })) as unknown as typeof fetch;
    expect(await api(hang).tryPass("r1", body, 30)).toEqual({ kind: "error", reason: "timeout" });
    const down = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    expect(await api(down).tryPass("r1", body, 500)).toEqual({ kind: "error", reason: "network" });
    expect(await api(json(503, {})).tryPass("r1", body, 500)).toEqual({
      kind: "error",
      reason: "http",
      status: 503,
    });
    expect(await api(json(200, { decision: "maybe" })).tryPass("r1", body, 500)).toEqual({
      kind: "error",
      reason: "bad_response",
    });
    expect(await api(json(200, { decision: "pass" })).tryPass("r1", body, 500)).toEqual({
      kind: "error",
      reason: "bad_response",
    });
  });
});
