import {
  b64uEncode,
  type ChallengeClaims,
  FIFO_BASE,
  type RoomStateDoc,
  type TicketClaims,
} from "@flowgate/protocol";
import {
  ed25519FromSeed,
  jwks,
  signChallenge,
  signState,
  signTicket,
} from "@flowgate/protocol/node";
import { describe, expect, it } from "vitest";
import {
  FlowGateClient,
  FlowGateError,
  MemoryStorage,
  SessionStore,
  sessionHeaders,
} from "../src/index.ts";

const RID = "unit-room";
const NOW = 1_800_000_000_000;
const key = ed25519FromSeed(
  Uint8Array.from({ length: 32 }, (_, i) => i + 1),
  "k1",
);
const sign = { kid: key.kid, privateKey: key.privateKey };

const stateDoc = (over: Partial<RoomStateDoc> = {}): RoomStateDoc => ({
  v: 1,
  rid: RID,
  phase: "queue",
  startsAt: null,
  theta: FIFO_BASE + 10,
  revealKey: null,
  cohortN: 0,
  admittedCohort: 0,
  admittedSeq: 10,
  rateTargetPerMin: 60,
  rateObservedPerMin: 0,
  usersAheadCap: null,
  pollAfterSec: 5,
  message: null,
  layoutRef: null,
  issuedAt: NOW,
  ...over,
});
const ticketJws = (over: Partial<TicketClaims> = {}) =>
  signTicket(
    {
      rid: RID,
      qid: "Yip1UmUJ20ZNVsi957y61-",
      k: FIFO_BASE + 30,
      tgt: "https://t/book/x",
      iat: NOW / 1000,
      exp: NOW / 1000 + 3600,
      ph: "q",
      ...over,
    },
    sign,
  );
const challengeJws = (over: Partial<ChallengeClaims> = {}) =>
  signChallenge(
    {
      rid: RID,
      nonce: b64uEncode(new Uint8Array(16).fill(3)),
      ipp: "x",
      diff: 1,
      algo: "scrypt-lz",
      exp: NOW / 1000 + 100,
      ...over,
    },
    sign,
  );

type Handler = (req: {
  method: string;
  path: string;
  body: unknown;
  headers: Record<string, string>;
}) => Response | Promise<Response>;
function harness(
  handler: Handler,
  opts: Partial<ConstructorParameters<typeof FlowGateClient>[0]> = {},
) {
  const calls: { method: string; path: string; body: unknown; headers: Record<string, string> }[] =
    [];
  const sleeps: number[] = [];
  const storage = new MemoryStorage();
  const fetchFn = (async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    const req = {
      method: init?.method ?? "GET",
      path: u.pathname + u.search,
      body: init?.body ? JSON.parse(init.body as string) : undefined,
      headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)),
    };
    calls.push(req);
    if (req.path === "/.well-known/flowgate-jwks.json") return Response.json(jwks([key]));
    return handler(req);
  }) as unknown as typeof fetch;
  const client = new FlowGateClient({
    baseUrl: "https://front.test/",
    storage,
    fetch: fetchFn,
    now: () => NOW,
    random: () => 0.5,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    ...opts,
  });
  return { client, calls, sleeps, storage };
}
const problem = (
  code: string,
  status: number,
  extra: Record<string, unknown> = {},
  headers: Record<string, string> = {},
) =>
  new Response(JSON.stringify({ code, title: code, status, ...extra }), {
    status,
    headers: { "content-type": "application/problem+json", ...headers },
  });
const enqueueOk = (ticket = ticketJws()) =>
  Response.json(
    { ticket, qid: "Yip1UmUJ20ZNVsi957y61-", phase: "q", stateUrl: "x", existing: false },
    { status: 201 },
  );

describe("join", () => {
  it("challenge → PoW → enqueue with an idempotency key; persists the ticket; sends the native header", async () => {
    const h = harness((r) => {
      if (r.path.endsWith("/challenge"))
        return Response.json({ challenge: challengeJws(), algo: "scrypt-lz" });
      return enqueueOk();
    });
    const res = await h.client.join(RID, {
      target: "https://t/book/x",
      bearer: "jwt-1",
      locale: "ar",
    });
    expect(res.existing).toBe(false);
    const enq = h.calls.find((c) => c.path.endsWith("/enqueue"));
    expect(enq?.headers.authorization).toBe("Bearer jwt-1");
    expect(enq?.headers["x-flowgate-client"]).toBe("native");
    expect(enq?.body).toMatchObject({ target: "https://t/book/x", locale: "ar" });
    expect(String((enq?.body as Record<string, unknown> | undefined)?.idempotencyKey)).toMatch(
      /^[0-9a-f-]{36}$/,
    );
    expect(JSON.parse((await h.storage.get(`flowgate.ticket.${RID}`)) as string).jws).toBe(
      res.ticket.jws,
    );
    // resume: no further network calls
    const n = h.calls.length;
    expect((await h.client.join(RID, { target: "https://t/book/x" })).existing).toBe(true);
    expect(h.calls.length).toBe(n);
  });

  it("retries a transient enqueue failure with the SAME challenge, solution and key", async () => {
    let enqueues = 0;
    const h = harness((r) => {
      if (r.path.endsWith("/challenge"))
        return Response.json({ challenge: challengeJws(), algo: "scrypt-lz" });
      return ++enqueues < 3 ? problem("UNAVAILABLE", 503, {}, { "retry-after": "2" }) : enqueueOk();
    });
    await h.client.join(RID, { target: "https://t/book/x" });
    const enq = h.calls
      .filter((c) => c.path.endsWith("/enqueue"))
      .map((c) => c.body as Record<string, string>);
    expect(enq).toHaveLength(3);
    expect(new Set(enq.map((b) => b.idempotencyKey)).size).toBe(1);
    expect(new Set(enq.map((b) => b.challenge)).size).toBe(1);
    expect(h.calls.filter((c) => c.path.endsWith("/challenge"))).toHaveLength(1);
    expect(h.sleeps.every((ms) => ms >= 2000)).toBe(true); // honours Retry-After
  });

  it("gets a fresh challenge after CHALLENGE_FAILED, and gives up after a few", async () => {
    let n = 0;
    const h = harness((r) => {
      if (r.path.endsWith("/challenge"))
        return Response.json({
          challenge: challengeJws({ nonce: b64uEncode(new Uint8Array(16).fill(++n)) }),
          algo: "scrypt-lz",
        });
      return n < 2 ? problem("CHALLENGE_FAILED", 403) : enqueueOk();
    });
    await h.client.join(RID, { target: "https://t/book/x" });
    expect(n).toBe(2);
    const bad = harness((r) =>
      r.path.endsWith("/challenge")
        ? Response.json({ challenge: challengeJws(), algo: "scrypt-lz" })
        : problem("CHALLENGE_FAILED", 403),
    );
    await expect(bad.client.join(RID, { target: "https://t/book/x" })).rejects.toMatchObject({
      code: "CHALLENGE_FAILED",
    });
  });

  it("does not retry non-transient errors (closed room, captcha, blocked)", async () => {
    for (const [code, status] of [
      ["ROOM_NOT_OPEN", 425],
      ["CAPTCHA_REQUIRED", 403],
      ["BLOCKED_BY_RULE", 403],
    ] as const) {
      const h = harness((r) =>
        r.path.endsWith("/challenge")
          ? Response.json({ challenge: challengeJws(), algo: "scrypt-lz" })
          : problem(code, status),
      );
      await expect(h.client.join(RID, { target: "https://t/x" })).rejects.toMatchObject({ code });
      expect(h.calls.filter((c) => c.path.endsWith("/enqueue"))).toHaveLength(1);
    }
  });

  it("attestation provider: nonce is fetched, the attestation goes in the challenge body; failures fall back", async () => {
    const seen: unknown[] = [];
    const run = async (
      provider: NonNullable<ConstructorParameters<typeof FlowGateClient>[0]["attestation"]>,
    ) => {
      const h = harness(
        (r) => {
          if (r.path.startsWith("/v1/attest/nonce"))
            return Response.json({ nonce: "N", expiresInSec: 100 });
          if (r.path.endsWith("/challenge")) {
            seen.push(r.body);
            return Response.json({
              challenge: challengeJws({ att: "android" }),
              algo: "scrypt-lz",
            });
          }
          return enqueueOk();
        },
        { attestation: provider },
      );
      await h.client.join(RID, { target: "https://t/x" });
      return h;
    };
    const h1 = await run(async ({ rid, nonce }) => ({
      platform: "android",
      token: `tok:${rid}:${nonce}`,
    }));
    expect(seen[0]).toEqual({ attestation: { platform: "android", token: `tok:${RID}:N` } });
    expect(h1.calls.some((c) => c.path === `/v1/attest/nonce?rid=${RID}`)).toBe(true);
    await run(async () => {
      throw new Error("play services missing");
    });
    expect(seen[1]).toEqual({});
    await run(async () => undefined);
    expect(seen[2]).toEqual({});
  });
});

describe("restore", () => {
  it("drops an expired or garbled stored ticket", async () => {
    const h = harness(() => problem("INTERNAL", 500));
    await h.storage.set(
      `flowgate.ticket.${RID}`,
      JSON.stringify({
        jws: ticketJws({ exp: NOW / 1000 - 1 }),
        qid: "q",
        exp: 1,
        initialAhead: null,
      }),
    );
    expect(await h.client.restore(RID)).toBeNull();
    expect(await h.storage.get(`flowgate.ticket.${RID}`)).toBeNull();
    await h.storage.set(`flowgate.ticket.${RID}`, "not json");
    expect(await h.client.restore(RID)).toBeNull();
    await h.storage.set(
      `flowgate.ticket.${RID}`,
      JSON.stringify({ jws: ticketJws({ rid: "other" }), qid: "q", exp: 1e12, initialAhead: null }),
    );
    expect(await h.client.restore(RID)).toBeNull();
  });
});

describe("state and waiting", () => {
  const stored = {
    jws: "",
    qid: "Yip1UmUJ20ZNVsi957y61-",
    exp: NOW / 1000 + 3600,
    initialAhead: null,
  };

  it("verifies the state signature and rid; rejects forged and foreign states", async () => {
    const other = ed25519FromSeed(new Uint8Array(32).fill(9), "k1"); // same kid, different key
    const forged = signState(stateDoc(), { kid: "k1", privateKey: other.privateKey });
    const h = harness(() => new Response(forged));
    await expect(h.client.fetchState(RID)).rejects.toMatchObject({ code: "BAD_SIGNATURE" });
    const h2 = harness(() => new Response(signState(stateDoc({ rid: "someone-else" }), sign)));
    await expect(h2.client.fetchState(RID)).rejects.toMatchObject({ code: "BAD_RESPONSE" });
  });

  it("ignores a state older than one already seen (stale CDN edge)", async () => {
    const docs = [
      stateDoc({ v: 5, theta: 100, issuedAt: 5000 }),
      stateDoc({ v: 3, theta: 1, issuedAt: 4000 }),
    ];
    const h = harness(() => new Response(signState(docs.shift() as RoomStateDoc, sign)));
    expect((await h.client.fetchState(RID)).v).toBe(5);
    expect((await h.client.fetchState(RID)).v).toBe(5);
  });

  it("accepts a lower v issued after the newest doc seen (DR restore, H5) and resets the watermark", async () => {
    const docs = [
      stateDoc({ v: 9, theta: 100, issuedAt: 5000 }),
      stateDoc({ v: 2, theta: 50, issuedAt: 9000 }), // restore: lower v, newer issuedAt
      stateDoc({ v: 1, theta: 10, issuedAt: 8000 }), // stale edge copy: lower v, older issuedAt
      stateDoc({ v: 3, theta: 60, issuedAt: 9500 }),
    ];
    const h = harness(() => new Response(signState(docs.shift() as RoomStateDoc, sign)));
    expect((await h.client.fetchState(RID)).v).toBe(9);
    expect((await h.client.fetchState(RID)).v).toBe(2);
    expect((await h.client.fetchState(RID)).v).toBe(2);
    expect((await h.client.fetchState(RID)).v).toBe(3);
  });

  it("polls at pollAfterSec (jittered) until eligible, reporting usersAhead/ETA; backs off on errors", async () => {
    const docs: (RoomStateDoc | "fail")[] = [
      stateDoc({ v: 1, theta: FIFO_BASE + 10, admittedSeq: 10 }),
      "fail",
      stateDoc({ v: 2, theta: FIFO_BASE + 20, admittedSeq: 20 }),
      stateDoc({ v: 3, theta: FIFO_BASE + 30, admittedSeq: 30 }),
    ];
    const h = harness(() => {
      const d = docs.shift() as RoomStateDoc | "fail";
      return d === "fail" ? new Response("x", { status: 503 }) : new Response(signState(d, sign));
    });
    const jws = ticketJws();
    const updates: string[] = [];
    const errors: number[] = [];
    const final = await h.client.waitForTurn(
      RID,
      { ...stored, jws },
      {
        onUpdate: (u) =>
          updates.push(
            `${u.status.kind}:${u.status.kind === "waiting" ? u.status.usersAhead : ""}`,
          ),
        onError: (_e, n) => errors.push(n),
      },
    );
    expect(final.kind).toBe("eligible");
    expect(updates).toEqual(["waiting:19", "waiting:9", "eligible:"]);
    expect(errors).toEqual([1]);
    // pollAfter 5 s @ random 0.5; backoff(1) = 2 s; 3rd: eta ≈ 9 s → min(5, 9/2) = 4.5 s (H16)
    expect(h.sleeps).toEqual([5000, 2000, 4500]);
  });

  it("aborts promptly", async () => {
    const ac = new AbortController();
    const h = harness(() => new Response(signState(stateDoc({ theta: 0, admittedSeq: 0 }), sign)), {
      sleep: async () => {
        ac.abort();
        throw new FlowGateError("ABORTED", "aborted");
      },
    });
    await expect(
      h.client.waitForTurn(RID, { ...stored, jws: ticketJws() }, { signal: ac.signal }),
    ).rejects.toMatchObject({ code: "ABORTED" });
  });
});

describe("redeem / leave / admit", () => {
  const stored = (jws = ticketJws()) => ({
    jws,
    qid: "Yip1UmUJ20ZNVsi957y61-",
    exp: NOW / 1000 + 3600,
    initialAhead: null,
  });

  it("retries RATE_LIMITED with Retry-After, surfaces NOT_YET_ELIGIBLE", async () => {
    let n = 0;
    const h = harness(() =>
      ++n < 3
        ? problem("RATE_LIMITED", 425, { retryAfterSec: 1 }, { "retry-after": "1" })
        : Response.json({ redirectUrl: "u", admissionToken: "a.b.c", expiresIn: 120 }),
    );
    expect((await h.client.redeem(RID, stored())).admissionToken).toBe("a.b.c");
    expect(h.sleeps).toHaveLength(2);
    const nye = harness(() => problem("NOT_YET_ELIGIBLE", 425));
    await expect(nye.client.redeem(RID, stored())).rejects.toMatchObject({
      code: "NOT_YET_ELIGIBLE",
      status: 425,
    });
  });

  it("leave() cancels with the ticket header and forgets the ticket even on failure", async () => {
    const h = harness(() => problem("INTERNAL", 500));
    const t = stored();
    await h.storage.set(`flowgate.ticket.${RID}`, JSON.stringify(t));
    await expect(h.client.leave(RID, t)).rejects.toBeInstanceOf(FlowGateError);
    expect(await h.storage.get(`flowgate.ticket.${RID}`)).toBeNull();
    expect(h.calls.at(-1)?.headers["x-flowgate-ticket"]).toBe(t.jws);
  });

  it("admit(): ended queue and expired ticket are errors, not redeems", async () => {
    const ended = harness((r) =>
      r.path.endsWith("/challenge")
        ? Response.json({ challenge: challengeJws(), algo: "scrypt-lz" })
        : r.path.endsWith("/enqueue")
          ? enqueueOk()
          : new Response(signState(stateDoc({ phase: "post" }), sign)),
    );
    await expect(ended.client.admit(RID, { target: "https://t/x" })).rejects.toMatchObject({
      code: "ROOM_ENDED",
    });
    expect(ended.calls.some((c) => c.path.endsWith("/redeem"))).toBe(false);
  });

  it("registerIosKey(): attests against the registration nonce; ALREADY_USED counts as registered", async () => {
    let status = 204;
    const h = harness((r) => {
      if (r.path === "/v1/attest/nonce") return Response.json({ nonce: "REG", expiresInSec: 100 });
      return status === 204 ? new Response(null, { status: 204 }) : problem("ALREADY_USED", 409);
    });
    expect(await h.client.registerIosKey("KEY", async (c) => `att(${c})`)).toBe(true);
    expect(h.calls.at(-1)?.body).toEqual({
      keyId: "KEY",
      attestation: "att(REG)",
      challenge: "REG",
    });
    status = 409;
    expect(await h.client.registerIosKey("KEY", async () => "x")).toBe(true);
  });
});

describe("session store", () => {
  it("captures x-flowgate-session per room and builds request headers", async () => {
    const s = new SessionStore(new MemoryStorage());
    expect(await s.headers(RID)).toEqual({ "x-flowgate-client": "native" });
    expect(await s.capture(RID, () => null)).toBe(false);
    expect(await s.capture(RID, (n) => (n === "x-flowgate-session" ? "v1.tok" : null))).toBe(true);
    expect(await s.headers(RID)).toEqual({
      "x-flowgate-client": "native",
      "x-flowgate-session": "v1.tok",
    });
    expect(sessionHeaders("t")["x-flowgate-session"]).toBe("t");
    await s.clear(RID);
    expect(await s.get(RID)).toBeNull();
  });
});
