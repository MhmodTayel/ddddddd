import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { HEADERS } from "@flowgate/protocol";
import { build } from "esbuild";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axiosInterceptors, flowgateFetch, installAxios, queueTarget } from "../src/index.ts";

const SRC = resolve(import.meta.dirname, "../src/index.ts");
const setUrl = (u: string) =>
  (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM.setURL(u);
/** Headers of the i-th call made through the wrapped fetch. */
const sent = (base: { mock: { calls: unknown[][] } }, i: number): Headers =>
  new Headers(((base.mock.calls[i] ?? [])[1] as RequestInit | undefined)?.headers);
const QUEUE = "https://queue.tazkarti.com/r/derby?target=https%3A%2F%2Ftazkarti.com%2Fapp";
const reply = (headers: Record<string, string> = {}) => new Response("{}", { headers });

beforeEach(() => {
  setUrl("https://tazkarti.com/app/events");
});

describe("constants", () => {
  it("match the protocol contract", async () => {
    const src = readFileSync(SRC, "utf8");
    expect(src).toContain(`"${HEADERS.ajax}"`);
    expect(src).toContain(`"${HEADERS.redirect}"`);
  });
});

describe("flowgateFetch", () => {
  it("adds x-flowgate-ajax with the current page URL to same-origin requests", async () => {
    const base = vi.fn(async (_i: unknown, _init?: RequestInit) => reply());
    await flowgateFetch(base as unknown as typeof fetch)("/api/events", { headers: { a: "b" } });
    const init = base.mock.calls[0]?.[1] as RequestInit;
    const h = new Headers(init.headers);
    expect(h.get("x-flowgate-ajax")).toBe("https://tazkarti.com/app/events");
    expect(h.get("a")).toBe("b");
  });

  it("keeps headers of a Request object", async () => {
    const base = vi.fn(async (_i: unknown, _init?: RequestInit) => reply());
    await flowgateFetch(base as unknown as typeof fetch)(
      new Request("https://tazkarti.com/api", { headers: { x: "1" } }),
    );
    expect(sent(base, 0).get("x")).toBe("1");
  });

  it("leaves other-origin requests untouched unless matched", async () => {
    const base = vi.fn(async (_i: unknown, _init?: RequestInit) => reply());
    await flowgateFetch(base as unknown as typeof fetch)("https://cdn.example/x.json");
    expect(base).toHaveBeenCalledWith("https://cdn.example/x.json", undefined);
    await flowgateFetch(base as unknown as typeof fetch, {
      match: (u) => u.host === "api.tazkarti.com",
    })("https://api.tazkarti.com/v1");
    expect(sent(base, 1).has("x-flowgate-ajax")).toBe(true);
  });

  it("navigates to the queue page on x-flowgate-redirect and never settles", async () => {
    const navigate = vi.fn();
    const base = vi.fn(async (_i: unknown, _init?: RequestInit) =>
      reply({ "x-flowgate-redirect": QUEUE }),
    );
    const p = flowgateFetch(base as unknown as typeof fetch, { navigate })("/api/book");
    const settled = await Promise.race([
      p.then(() => "settled"),
      new Promise((r) => setTimeout(() => r("pending"), 30)),
    ]);
    expect(settled).toBe("pending");
    expect(navigate).toHaveBeenCalledWith(QUEUE);
  });

  it("assigns location by default", async () => {
    const assign = vi.fn();
    vi.spyOn(window.location, "assign").mockImplementation(assign);
    void flowgateFetch((async () =>
      reply({ "x-flowgate-redirect": QUEUE })) as unknown as typeof fetch)("/api/book");
    await new Promise((r) => setTimeout(r, 10));
    expect(assign).toHaveBeenCalledWith(QUEUE);
  });

  it("passes normal responses through, and refuses unsafe redirect targets", async () => {
    const navigate = vi.fn();
    const ok = reply();
    expect(
      await flowgateFetch((async () => ok) as unknown as typeof fetch, { navigate })("/api/x"),
    ).toBe(ok);
    for (const bad of ["javascript:alert(1)", "data:text/html,x", "https://evil.example/q"]) {
      const res = reply({ "x-flowgate-redirect": bad });
      const out = await flowgateFetch((async () => res) as unknown as typeof fetch, {
        navigate,
        allowedQueueOrigins: ["https://queue.tazkarti.com"],
      })("/api/x");
      expect(out).toBe(res);
    }
    expect(navigate).not.toHaveBeenCalled();
  });

  it("supports a custom currentUrl", async () => {
    const base = vi.fn(async (_i: unknown, _init?: RequestInit) => reply());
    await flowgateFetch(base as unknown as typeof fetch, {
      currentUrl: () => "https://tazkarti.com/custom",
    })("/api");
    expect(sent(base, 0).get("x-flowgate-ajax")).toBe("https://tazkarti.com/custom");
  });
});

describe("axios helpers", () => {
  it("marks requests (AxiosHeaders.set and plain objects) and navigates on the redirect header", async () => {
    const navigate = vi.fn();
    const i = axiosInterceptors({ navigate });
    const set = vi.fn();
    i.request({ url: "/api/x", headers: { set } });
    expect(set).toHaveBeenCalledWith("x-flowgate-ajax", "https://tazkarti.com/app/events");
    const plain = i.request({ url: "/api/x", headers: {} });
    expect(plain.headers["x-flowgate-ajax"]).toBe("https://tazkarti.com/app/events");
    expect(
      i.request({ url: "https://other.example/x", headers: {} }).headers["x-flowgate-ajax"],
    ).toBeUndefined();
    const res = { headers: { "x-flowgate-redirect": QUEUE } };
    const out = i.response(res);
    expect(out).toBeInstanceOf(Promise);
    expect(navigate).toHaveBeenCalledWith(QUEUE);
    const normal = { headers: {} };
    expect(i.response(normal)).toBe(normal);
    // AxiosHeaders-style getter
    expect(
      i.response({ headers: { get: (k: string) => (k === "x-flowgate-redirect" ? QUEUE : null) } }),
    ).toBeInstanceOf(Promise);
  });

  it("installAxios registers both interceptors", () => {
    const use = { req: vi.fn(), res: vi.fn() };
    installAxios({ interceptors: { request: { use: use.req }, response: { use: use.res } } });
    expect(use.req).toHaveBeenCalledOnce();
    expect(use.res).toHaveBeenCalledOnce();
  });
});

describe("queueTarget", () => {
  it("only accepts http(s)", () => {
    expect(queueTarget(QUEUE)).toBe(QUEUE);
    expect(queueTarget("ftp://x")).toBeNull();
    expect(queueTarget("")).toBeNull();
    // Wave 7: the login hand-off lives in the fragment and must survive.
    expect(queueTarget(`${QUEUE}#idt=a.b.c.d`)).toBe(`${QUEUE}#idt=a.b.c.d`);
    expect(queueTarget(null)).toBeNull();
  });
});

describe("size budget", () => {
  it("stays ≤ 2 KB gzip when minified", async () => {
    const out = await build({
      entryPoints: [SRC],
      bundle: true,
      minify: true,
      format: "esm",
      target: "es2020",
      write: false,
    });
    const bytes = gzipSync(out.outputFiles[0]?.contents ?? new Uint8Array()).length;
    console.log(`spa-client: ${bytes} B gzip`);
    expect(bytes).toBeLessThanOrEqual(2048);
  });
});
