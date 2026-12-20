import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { IntegrationConfigSnapshot } from "@flowgate/protocol";
import { b64uEncode } from "@flowgate/protocol";
import {
  ed25519FromSeed,
  publicJwk,
  signJws,
  verifyConnectorRequest,
} from "@flowgate/protocol/node";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigProvider, FetchFrontApi, JwksProvider } from "../src/index.ts";

const key = ed25519FromSeed(new Uint8Array(32).fill(3), "k1");
const other = ed25519FromSeed(new Uint8Array(32).fill(4), "k1");
const snap = (
  version: number,
  extra: Partial<IntegrationConfigSnapshot> = {},
): IntegrationConfigSnapshot => ({
  v: 1,
  iid: "tz",
  version,
  queueBaseUrl: "https://q.example",
  rooms: {},
  rules: [],
  publishedAt: "2026-01-01T00:00:00Z",
  ...extra,
});
const sign = (s: unknown, k = key) =>
  signJws(s, { typ: "flowgate-snap+jws", kid: k.kid, privateKey: k.privateKey });

let server: Server | undefined;
afterEach(() => {
  server?.close();
  server = undefined;
});
async function listen(h: Parameters<typeof createServer>[1]): Promise<string> {
  const s = createServer(h);
  server = s;
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

describe("ConfigProvider", () => {
  it("starts from bootstrap, updates with ETag, keeps last good on failure", async () => {
    let body = sign(snap(2));
    let status = 200;
    const seen: Array<string | undefined> = [];
    const base = await listen((req, res) => {
      seen.push(req.headers.authorization, req.headers["if-none-match"] as string | undefined);
      if (req.headers["if-none-match"] === '"e1"') {
        res.writeHead(304).end();
        return;
      }
      res.writeHead(status, { etag: '"e1"' }).end(body);
    });
    const errors: string[] = [];
    const p = new ConfigProvider({
      iid: "tz",
      configUrl: `${base}/c`,
      readKey: "rk",
      keys: () => new Map([[key.kid, key.publicKey]]),
      bootstrap: snap(1),
      onError: (e) => errors.push(e),
    });
    expect(p.current().snapshot.version).toBe(1);
    expect(await p.refresh()).toEqual({ status: "updated", version: 2 });
    expect(p.current().snapshot.version).toBe(2);
    expect(seen[0]).toBe("Bearer rk");
    expect(await p.refresh()).toEqual({ status: "not_modified" });
    expect(seen[3]).toBe('"e1"');
    // garbage afterwards: still version 2
    body = "garbage";
    const p2 = new ConfigProvider({
      iid: "tz",
      configUrl: `${base}/c`,
      readKey: "rk",
      keys: () => new Map([[key.kid, key.publicKey]]),
      bootstrap: snap(1),
      onError: (e) => errors.push(e),
    });
    expect((await p2.refresh()).status).toBe("error");
    expect(p2.current().snapshot.version).toBe(1);
    status = 500;
    expect((await p2.refresh()).status).toBe("error");
    expect(errors.length).toBe(2);
  });

  it("rejects wrong signer, wrong iid, wrong typ and version regression", async () => {
    const bodies = [
      sign(snap(5), other),
      sign(snap(5, { iid: "evil" })),
      signJws(snap(5), { typ: "flowgate-adm+jws", kid: key.kid, privateKey: key.privateKey }),
      sign(snap(1)),
    ];
    let i = 0;
    const base = await listen((_req, res) => void res.writeHead(200).end(bodies[i++]));
    const p = new ConfigProvider({
      iid: "tz",
      configUrl: base,
      readKey: "rk",
      keys: () => new Map([[key.kid, key.publicKey]]),
      bootstrap: snap(3),
    });
    for (let n = 0; n < bodies.length; n++) {
      expect((await p.refresh()).status).toBe("error");
    }
    expect(p.current().snapshot.version).toBe(3);
  });

  it("reports skipped rules and never throws on network errors", async () => {
    const skipped: unknown[] = [];
    const p = new ConfigProvider({
      iid: "tz",
      configUrl: "http://127.0.0.1:1/x",
      readKey: "rk",
      timeoutMs: 200,
      keys: () => new Map(),
      bootstrap: snap(1, {
        rules: [
          {
            name: "bad",
            triggers: [
              {
                logic: "and",
                parts: [
                  {
                    validator: "path",
                    operator: "regex",
                    values: ["(a+)+"],
                    negate: false,
                    ignoreCase: false,
                  },
                ],
              },
            ],
            action: { type: "queue", rid: "r" },
          },
        ],
      }),
      onSkippedRules: (s) => skipped.push(s),
    });
    expect(skipped).toHaveLength(1);
    expect((await p.refresh()).status).toBe("error");
    p.start();
    p.stop();
  });
});

describe("JwksProvider", () => {
  it("uses pinned keys, replaces with fetched, falls back on failure", async () => {
    let ok = true;
    const base = await listen((_req, res) => {
      if (!ok) return void res.writeHead(500).end();
      res.writeHead(200).end(JSON.stringify({ keys: [publicJwk(other)] }));
    });
    const errors: unknown[] = [];
    const p = new JwksProvider({
      url: `${base}/jwks`,
      pinned: [{ kid: "pinned", x: publicJwk(key).x }],
      onError: (e) => errors.push(e),
    });
    expect([...p.keys().keys()]).toEqual(["pinned"]);
    expect(await p.refresh()).toBe(true);
    expect([...p.keys().keys()].sort()).toEqual(["k1", "pinned"]);
    ok = false;
    expect(await p.refresh()).toBe(false);
    expect(p.keys().has("k1")).toBe(true); // last good fetched set kept
    expect(errors).toHaveLength(1);
    p.start();
    p.stop();
  });
  it("Review H13: selects keys by fg_use; a legacy key set (no fg_use) accepts all and warns", async () => {
    const k2 = ed25519FromSeed(new Uint8Array(32).fill(5), "k2");
    const k3 = ed25519FromSeed(new Uint8Array(32).fill(6), "k3");
    const jwks = {
      keys: [
        { ...publicJwk(key), fg_use: "state" },
        { ...publicJwk(k2), fg_use: "admission" },
        { ...publicJwk(k3), fg_use: "snapshot" },
        { ...publicJwk(ed25519FromSeed(new Uint8Array(32).fill(7), "k4")), fg_use: "bogus" },
      ],
    };
    const base = await listen((_r, res) => void res.writeHead(200).end(JSON.stringify(jwks)));
    const legacy: number[] = [];
    const p = new JwksProvider({ url: base, pinned: [], onLegacyKeys: (n) => legacy.push(n) });
    expect(await p.refresh()).toBe(true);
    expect([...p.keys("admission").keys()]).toEqual(["k2"]);
    expect([...p.keys("snapshot").keys()]).toEqual(["k3"]);
    expect([...p.keys("state").keys()]).toEqual(["k1"]);
    expect([...p.keys().keys()]).toEqual(["k2"]); // default purpose: admission
    expect(legacy).toEqual([]);

    // legacy pinned keys: everything accepted for every purpose, one warning
    const q = new JwksProvider({
      url: base,
      pinned: [
        { kid: "a", x: publicJwk(key).x },
        { kid: "b", x: publicJwk(k2).x },
      ],
      onLegacyKeys: (n) => legacy.push(n),
    });
    expect([...q.keys("admission").keys()].sort()).toEqual(["a", "b"]);
    expect([...q.keys("state").keys()].sort()).toEqual(["a", "b"]);
    expect(legacy).toEqual([2]);

    // pinned keys that carry fg_use are strict, too
    const r = new JwksProvider({
      url: base,
      pinned: [
        { kid: "a", x: publicJwk(key).x, fg_use: "state" },
        { kid: "b", x: publicJwk(k2).x, fg_use: "admission" },
      ],
      onLegacyKeys: (n) => legacy.push(n),
    });
    expect([...r.keys("admission").keys()]).toEqual(["b"]);
    expect(legacy).toEqual([2]);
  });
  it("rejects an empty key set", async () => {
    const base = await listen((_r, res) => void res.writeHead(200).end('{"keys":[]}'));
    const p = new JwksProvider({ url: base, pinned: [] });
    expect(await p.refresh()).toBe(false);
  });
});

describe("FetchFrontApi", () => {
  const secret = b64uEncode(new Uint8Array(32).fill(9));
  const keys = [
    { kid: "old", secret: b64uEncode(new Uint8Array(32).fill(1)), status: "retired" as const },
    { kid: "ik", secret, status: "active" as const },
  ];
  it("signs consume and cancel requests and maps statuses", async () => {
    const calls: Array<{ path: string; body: string; ok: boolean }> = [];
    let status = 204;
    const base = await listen((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const headers = req.headers as Record<string, string>;
        const v = verifyConnectorRequest(
          { method: req.method ?? "", pathWithQuery: req.url ?? "", body, headers },
          new Map([["tz", keys]]),
        );
        calls.push({ path: req.url ?? "", body, ok: v.ok && v.kid === "ik" });
        res.writeHead(status).end();
      });
    });
    const api = new FetchFrontApi({ baseUrl: base, iid: "tz", keys: () => keys });
    expect(await api.consume("j1", "r1")).toBe("ok");
    status = 409;
    expect(await api.consume("j2", "r1")).toBe("already_used");
    status = 503;
    expect(await api.consume("j3", "r1")).toBe("unavailable");
    status = 204;
    expect(await api.cancel("r1", "q1")).toBe(true);
    status = 500;
    expect(await api.cancel("r1", "q1")).toBe(false);
    expect(calls.map((c) => c.path)).toEqual([
      "/v1/admissions/j1/consume",
      "/v1/admissions/j2/consume",
      "/v1/admissions/j3/consume",
      "/v1/rooms/r1/tickets/q1/cancel",
      "/v1/rooms/r1/tickets/q1/cancel",
    ]);
    expect(calls.every((c) => c.ok)).toBe(true);
    expect(calls[3]?.body).toBe('{"reason":"completed"}');
  });
  it("times out and survives connection errors", async () => {
    const base = await listen(() => {
      /* never answers */
    });
    const slow = new FetchFrontApi({ baseUrl: base, iid: "tz", keys: () => keys, timeoutMs: 100 });
    const t0 = Date.now();
    expect(await slow.consume("j", "r")).toBe("unavailable");
    expect(Date.now() - t0).toBeLessThan(1500);
    const dead = new FetchFrontApi({ baseUrl: "http://127.0.0.1:1", iid: "tz", keys: () => keys });
    expect(await dead.cancel("r", "q")).toBe(false);
    const nokey = new FetchFrontApi({ baseUrl: base, iid: "tz", keys: () => [] });
    expect(await nokey.consume("j", "r")).toBe("unavailable");
  });
});
