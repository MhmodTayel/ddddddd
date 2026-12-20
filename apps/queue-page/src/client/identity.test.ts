import { afterEach, describe, expect, it, vi } from "vitest";
import { HttpQueueClient } from "./http.ts";
import {
  captureHandoff,
  getHandoff,
  type HandoffEnv,
  handoffExpiry,
  parseHandoffFragment,
  resetHandoff,
} from "./identity.ts";

const NOW = 1_800_000_000_000;
const b64u = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const token = (exp = NOW / 1000 + 300) => `tz-web.ik-1.${b64u({ v: 1, rid: "r1", exp })}.c2ln`;

function env(hash: string, storage?: Record<string, string>) {
  const replaced: string[] = [];
  const store = storage ?? {};
  const e: HandoffEnv = {
    hash,
    urlWithoutHash: "/r/r1?target=x",
    replaceUrl: (u) => replaced.push(u),
    nowMs: NOW,
    storage: {
      getItem: (k) => store[k] ?? null,
      setItem: (k, v) => {
        store[k] = v;
      },
      removeItem: (k) => {
        delete store[k];
      },
    },
  };
  return { e, replaced, store };
}

afterEach(() => {
  resetHandoff();
  vi.unstubAllGlobals();
});

describe("parseHandoffFragment", () => {
  it("reads #idt and keeps other fragment parts", () => {
    expect(parseHandoffFragment("#idt=a.b.c.d")).toEqual({ token: "a.b.c.d", rest: "" });
    expect(parseHandoffFragment("#x=1&idt=a.b.c.d&y=2")).toEqual({
      token: "a.b.c.d",
      rest: "x=1&y=2",
    });
  });
  it("ignores missing, empty and malformed values", () => {
    for (const h of [
      "",
      "#",
      "#foo",
      "#idt=",
      "#idt=a b",
      "#idt=<script>",
      `#idt=${"a".repeat(1025)}`,
    ]) {
      expect(parseHandoffFragment(h)).toBeNull();
    }
  });
});

describe("handoffExpiry", () => {
  it("decodes exp without verifying, null when unreadable", () => {
    expect(handoffExpiry(token(1234))).toBe(1234);
    expect(handoffExpiry("garbage")).toBeNull();
    expect(handoffExpiry("a.b.!!!.d")).toBeNull();
  });
});

describe("captureHandoff", () => {
  it("scrubs the fragment, keeps the token in memory and sessionStorage per room", () => {
    const t = token();
    const { e, replaced, store } = env(`#idt=${t}`);
    captureHandoff("r1", e);
    expect(replaced).toEqual(["/r/r1?target=x"]);
    expect(getHandoff("r1")).toBe(t);
    expect(getHandoff("r2")).toBeUndefined();
    expect(store["flowgate:idt:r1"]).toBe(t);
  });
  it("keeps unrelated fragment parts in the address bar", () => {
    const { e, replaced } = env(`#a=1&idt=${token()}`);
    captureHandoff("r1", e);
    expect(replaced).toEqual(["/r/r1?target=x#a=1"]);
  });
  it("restores a saved token after a reload, unless it expired", () => {
    const t = token();
    captureHandoff("r1", env("", { "flowgate:idt:r1": t }).e);
    expect(getHandoff("r1")).toBe(t);
    resetHandoff();
    const old = env("", { "flowgate:idt:r1": token(NOW / 1000 - 1) });
    captureHandoff("r1", old.e);
    expect(getHandoff("r1")).toBeUndefined();
    expect(old.store["flowgate:idt:r1"]).toBeUndefined();
  });
  it("does not store an already expired fragment token, but still scrubs the URL", () => {
    const { e, replaced } = env(`#idt=${token(NOW / 1000 - 5)}`);
    captureHandoff("r1", e);
    expect(replaced).toHaveLength(1);
    expect(getHandoff("r1")).toBeUndefined();
  });
  it("does nothing without a fragment or storage", () => {
    const { e, replaced } = env("");
    captureHandoff("r1", { ...e, storage: undefined });
    expect(replaced).toEqual([]);
    expect(getHandoff("r1")).toBeUndefined();
  });
  it("survives a throwing storage", () => {
    const { e } = env(`#idt=${token()}`);
    const boom = () => {
      throw new Error("quota");
    };
    captureHandoff("r1", { ...e, storage: { getItem: boom, setItem: boom, removeItem: boom } });
    expect(getHandoff("r1")).toBeDefined();
  });
});

describe("HttpQueueClient identity header", () => {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const stub = () =>
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
        return new Response(JSON.stringify({ challenge: "c", algo: "scrypt-lz" }), { status: 200 });
      }),
    );

  it("sends x-flowgate-identity on challenge only when a hand-off exists for the room", async () => {
    calls.length = 0;
    stub();
    const client = new HttpQueueClient("http://front.test");
    await client.challenge("r1");
    expect(calls[0]?.headers["x-flowgate-identity"]).toBeUndefined();
    const t = token();
    captureHandoff("r1", env(`#idt=${t}`).e);
    await client.challenge("r1");
    await client.challenge("r2");
    expect(calls[1]?.headers["x-flowgate-identity"]).toBe(t);
    expect(calls[1]?.headers["content-type"]).toBe("application/json");
    expect(calls[2]?.headers["x-flowgate-identity"]).toBeUndefined();
  });

  it("sends it on enqueue too", async () => {
    calls.length = 0;
    stub();
    const t = token();
    captureHandoff("r1", env(`#idt=${t}`).e);
    const client = new HttpQueueClient("http://front.test");
    // The stub's answer is not a ticket: only the outgoing request matters here.
    await client
      .enqueue("r1", { challenge: "c", solution: "s", target: "x", idempotencyKey: "k" })
      .catch(() => undefined);
    expect(calls[0]?.url).toBe("http://front.test/v1/rooms/r1/enqueue");
    expect(calls[0]?.headers["x-flowgate-identity"]).toBe(t);
  });
});
