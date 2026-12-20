import { describe, expect, it } from "vitest";
import { createFlowGateWorker, forwardRequest, VISITOR_HEADERS } from "../src/index.ts";
import { baseEnv, ctxStub, FakeCache, FakeNet, token } from "./harness.ts";

const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
const REAL_QID = "Q7mK2xT9bVwL4nR8sD1fGh";
const SPOOF = {
  "x-flowgate-visitor-rid": "evil",
  "x-flowgate-visitor-qid": "S".repeat(20),
  "x-flowgate-visitor-reason": "queue",
  "X-FlowGate-Visitor-Extra": "1",
};

function setup() {
  const net = new FakeNet();
  const seen: Request[] = [];
  const worker = createFlowGateWorker({
    fetch: net.fetch as typeof fetch,
    cache: new FakeCache(),
    logger: silent,
    originFetch: async (r) => {
      seen.push(r);
      return new Response("origin-body");
    },
  });
  const ctx = ctxStub();
  const call = (url: string, headers: Record<string, string>) =>
    worker.fetch(new Request(url, { headers }), baseEnv(), ctx);
  return { seen, call };
}

const visitorHeaders = (r: Request): Record<string, string> => {
  const out: Record<string, string> = {};
  r.headers.forEach((v, k) => {
    if (k.startsWith("x-flowgate-visitor-")) out[k] = v;
  });
  return out;
};

describe("Worker forwards the visitor to the origin", () => {
  it("sets rid/qid/reason from a redeemed admission token", async () => {
    const { call, seen } = setup();
    const t = token({ qid: REAL_QID });
    const res = await call(`https://shop.test/buy/1?flowgate_token=${t}`, {
      accept: "application/json",
    });
    expect(res.status).toBe(200);
    expect(visitorHeaders(seen[0] as Request)).toEqual({
      [VISITOR_HEADERS.rid]: "r1",
      [VISITOR_HEADERS.qid]: REAL_QID,
      [VISITOR_HEADERS.reason]: "queue",
    });
  });

  it("omits the qid header when the qid is not a real queue id", async () => {
    const { call, seen } = setup();
    const t = token({ qid: "qid1" });
    await call(`https://shop.test/buy/1?flowgate_token=${t}`, { accept: "application/json" });
    expect(visitorHeaders(seen[0] as Request)).toEqual({
      [VISITOR_HEADERS.rid]: "r1",
      [VISITOR_HEADERS.reason]: "queue",
    });
  });

  it("strips client-supplied visitor headers on unmatched requests", async () => {
    const { call, seen } = setup();
    await call("https://shop.test/about", { accept: "text/html", ...SPOOF });
    expect(visitorHeaders(seen[0] as Request)).toEqual({});
    expect(seen[0]?.headers.get("accept")).toBe("text/html"); // other headers survive
  });

  it("replaces spoofed headers with the real visitor and drops a spoofed qid", async () => {
    const { call, seen } = setup();
    const t = token({ qid: "qid1" }); // pseudo qid: no qid header may reach the origin
    await call(`https://shop.test/buy/1?flowgate_token=${t}`, {
      accept: "application/json",
      ...SPOOF,
    });
    expect(visitorHeaders(seen[0] as Request)).toEqual({
      [VISITOR_HEADERS.rid]: "r1",
      [VISITOR_HEADERS.reason]: "queue",
    });
  });

  it("forwardRequest keeps method, url and body", async () => {
    const r = new Request("https://shop.test/x?y=1", {
      method: "POST",
      body: "payload",
      headers: SPOOF,
    });
    const f = forwardRequest(r, { rid: "r1", reason: "exempt", via: "cookie" });
    expect(f.method).toBe("POST");
    expect(f.url).toBe(r.url);
    expect(await f.text()).toBe("payload");
    expect(visitorHeaders(f)).toEqual({
      [VISITOR_HEADERS.rid]: "r1",
      [VISITOR_HEADERS.reason]: "exempt",
    });
  });
});
