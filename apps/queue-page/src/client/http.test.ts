import { JWS_TYP, type RoomStateDoc } from "@flowgate/protocol";
import { type Ed25519Key, generateEd25519Key, jwks, signJws } from "@flowgate/protocol/node";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HttpQueueClient } from "./http.ts";

const BASE = "http://front.test";
const doc = (v: number) =>
  ({
    v,
    rid: "r1",
    phase: "queue",
    startsAt: null,
    theta: 0,
    revealKey: null,
    cohortN: 0,
    admittedCohort: 0,
    admittedSeq: 0,
    rateTargetPerMin: 60,
    rateObservedPerMin: 0,
    usersAheadCap: null,
    pollAfterSec: 5,
    message: null,
    layoutRef: null,
    issuedAt: Date.now(),
  }) satisfies RoomStateDoc;
const sign = (key: Ed25519Key, v: number) =>
  signJws(doc(v), { typ: JWS_TYP.state, kid: key.kid, privateKey: key.privateKey });

/** Front API double: serves the current JWKS and the current signed state; counts JWKS fetches. */
function fakeFront(initial: Ed25519Key[]) {
  const s = { published: initial, state: "", jwksFetches: 0 };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url.endsWith("/.well-known/flowgate-jwks.json")) {
        s.jwksFetches++;
        return new Response(JSON.stringify(jwks(s.published)), { status: 200 });
      }
      return new Response(s.state, { status: 200 });
    }),
  );
  return s;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("HttpQueueClient state keys (F10)", () => {
  it("refetches the JWKS once when a state arrives signed with an unknown kid", async () => {
    const k1 = generateEd25519Key("st-1");
    const k2 = generateEd25519Key("st-2");
    const front = fakeFront([k1]);
    const client = new HttpQueueClient(BASE);

    front.state = sign(k1, 1);
    expect((await client.getState("r1")).v).toBe(1);
    expect(front.jwksFetches).toBe(1);

    // Rotation while the page is open: the new key is published, then used.
    front.published = [k1, k2];
    front.state = sign(k2, 2);
    expect((await client.getState("r1")).v).toBe(2);
    expect(front.jwksFetches).toBe(2);

    // Known kid again: no extra fetch.
    front.state = sign(k1, 3);
    expect((await client.getState("r1")).v).toBe(3);
    expect(front.jwksFetches).toBe(2);
  });

  it("rate-limits refetches for a kid that stays unknown", async () => {
    const k1 = generateEd25519Key("st-1");
    const rogue = generateEd25519Key("st-x");
    const front = fakeFront([k1]);
    const client = new HttpQueueClient(BASE);
    front.state = sign(k1, 1);
    await client.getState("r1");

    front.state = sign(rogue, 2);
    await expect(client.getState("r1")).rejects.toThrow();
    await expect(client.getState("r1")).rejects.toThrow();
    expect(front.jwksFetches).toBe(2); // one refetch, not one per poll
  });
});

describe("HttpQueueClient key purposes (Review H13)", () => {
  const serve = (keys: unknown[]) =>
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.endsWith("/.well-known/flowgate-jwks.json")
          ? new Response(JSON.stringify({ keys }), { status: 200 })
          : new Response(current, { status: 200 }),
      ),
    );
  let current = "";

  it("verifies state docs only with fg_use=state keys", async () => {
    const st = generateEd25519Key("st-1");
    const adm = generateEd25519Key("adm-1");
    serve([...jwks([st], "state").keys, ...jwks([adm], "admission").keys]);
    const client = new HttpQueueClient(BASE);
    current = sign(st, 1);
    expect((await client.getState("r1")).v).toBe(1);
    current = sign(adm, 2); // an admission key must not vouch for a state doc
    await expect(client.getState("r1")).rejects.toThrow();
  });

  it("legacy JWKS without fg_use: every key is accepted, with a console warning", async () => {
    const k = generateEd25519Key("legacy-1");
    serve(jwks([k]).keys);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const client = new HttpQueueClient(BASE);
    current = sign(k, 1);
    expect((await client.getState("r1")).v).toBe(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("fg_use"));
    warn.mockRestore();
  });
});
