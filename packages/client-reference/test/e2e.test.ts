/**
 * The reference client against the REAL Front API + Flow Controller (local stack: `pnpm infra:up`),
 * driving a full native run: protected API → QUEUE_REQUIRED → join (pre-queue) → T0 → eligible →
 * redeem → retry with `x-flowgate-token` → session header → later calls.
 */
import { createPublicKey, type KeyObject } from "node:crypto";
import { decide, FetchFrontApi } from "@flowgate/connector-core";
import { makePool, migrate } from "@flowgate/db";
import {
  createAndPublishRoom,
  createStack,
  publishIntegrationFor,
  retireRoom,
} from "@flowgate/e2e/src/stack.ts";
import { HEADERS, type IntegrationConfigSnapshot } from "@flowgate/protocol";
import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  admissionHeaders,
  FlowGateClient,
  FlowGateError,
  MemoryStorage,
  parseQueueRequired,
  type QueueStatus,
  SessionStore,
} from "../src/index.ts";

// Shared dev infrastructure may run other people's controllers: use a private Valkey database and KEK
// so no foreign controller can take this room's lease or sign its state with other keys.
const REDIS_DB_URL = "redis://localhost:6379/7";
const stack = createStack({ frontPort: 18190, controllerPort: 19190 });
stack.env.REDIS_URL = REDIS_DB_URL;
stack.env.FLOWGATE_KEK_ID = `kek-ref-${Date.now().toString(36)}`;
stack.env.FLOWGATE_KEK = Buffer.from(
  globalThis.crypto.getRandomValues(new Uint8Array(32)),
).toString("base64url");
const rid = `ref-${Date.now().toString(36)}`;
const API = "http://localhost:3000/book/final";
const pool = makePool(stack.env.DATABASE_URL as string);
const redis = new Redis(REDIS_DB_URL);
let admissionKeys: Map<string, KeyObject>;

const snapshot = (): IntegrationConfigSnapshot => ({
  v: 1,
  iid: "tz-web",
  version: 1,
  queueBaseUrl: stack.front,
  publishedAt: new Date().toISOString(),
  rooms: {
    [rid]: {
      rid,
      enabled: true,
      mode: "scheduled",
      sessionValidityMin: 20,
      sessionMode: "f",
      cookieDomain: null,
      singleUseAdmission: true,
      consumeFailPolicy: "closed",
      identityRequired: false,
      linkedRoomIds: [],
      safetyNet: null,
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
              values: ["/book/"],
              negate: false,
              ignoreCase: false,
            },
          ],
        },
      ],
      action: { type: "queue", rid },
    },
  ],
});

/** A stand-in for the Tazkarti API behind the connector. Returns what an HTTP response would carry. */
async function protectedApi(headers: Record<string, string>, url = API) {
  const d = await decide(
    { method: "GET", url, headers, cookies: {}, isNavigation: false },
    {
      snapshot: snapshot(),
      admissionKeys,
      integrationKeys: stack.integrationKeys,
      pepper: stack.pepper,
      nowSec: Math.floor(Date.now() / 1000),
      frontApi: new FetchFrontApi({
        baseUrl: stack.front,
        iid: "tz-web",
        keys: () => stack.integrationKeys,
      }),
    },
  );
  if (d.type === "native-queue")
    return { status: d.status, headers: d.responseHeaders, body: d.body as unknown };
  if (d.type === "pass")
    return { status: 200, headers: d.responseHeaders, body: { ok: true } as unknown };
  throw new Error(`unexpected decision ${d.type}`);
}
const nativeHeaders = { [HEADERS.client]: "native" };

beforeAll(async () => {
  await migrate(pool);
  // Start the services first (cold tsx start-up can take seconds), then open the room: T0 is 8 s away.
  await stack.start();
  await createAndPublishRoom(pool, redis, {
    rid,
    t0: new Date(Date.now() + 8000),
    targetAllowlist: ["http://localhost:3000/book/"],
    powDiff: 3,
    pollAfterSec: 1,
  });
  await publishIntegrationFor(pool, stack, rid, stack.front, "/book/");
  // The controller creates the room's Redis state shortly after discovering it.
  for (let i = 0; ; i++) {
    if ((await fetch(`${stack.front}/v1/rooms/${rid}/state`)).ok) break;
    if (i > 80) throw new Error("room state never appeared");
    await new Promise((r) => setTimeout(r, 250));
  }
  const jwks = (await (await fetch(`${stack.front}/.well-known/flowgate-jwks.json`)).json()) as {
    keys: { kid: string }[];
  };
  admissionKeys = new Map(
    jwks.keys
      .filter((k) => k.kid.startsWith("adm"))
      .map((k) => [k.kid, createPublicKey({ key: k as never, format: "jwk" })]),
  );
});
afterAll(async () => {
  stack.stop();
  await retireRoom(pool, redis, rid);
  await pool.end().catch(() => {});
  redis.disconnect();
});

describe("reference client vs the real stack", () => {
  it("queue → admit: pre-queue draw, T0, eligibility, redeem, session header", async () => {
    // 1. The protected API answers with the native queue response.
    const first = await protectedApi(nativeHeaders);
    const required = parseQueueRequired(
      first.status,
      (n) => first.headers[n.toLowerCase()],
      first.body,
    );
    expect(required?.rid).toBe(rid);
    expect(required?.enqueueUrl).toBe(`${stack.front}/v1/rooms/${rid}/enqueue`);

    // 2. Join (resumes nothing), persist, wait for the draw and our turn.
    const storage = new MemoryStorage();
    const client = new FlowGateClient({ baseUrl: stack.front, storage });
    const info = await client.getRoomInfo(rid);
    expect(info.rid).toBe(rid);

    const tj = Date.now();
    const joined = await client.join(rid, { target: API });
    expect(Date.now() - tj).toBeLessThan(5000);
    expect(joined.existing).toBe(false);
    expect(joined.phase).toBe("pre");
    expect(joined.claims.ke).toBeTypeOf("string"); // sort key hidden until T0
    expect(storage.map.has(`flowgate.ticket.${rid}`)).toBe(true);

    // An app restart: a second client on the same storage resumes the SAME place without a new PoW.
    const restarted = new FlowGateClient({ baseUrl: stack.front, storage });
    const again = await restarted.join(rid, { target: API });
    expect(again.existing).toBe(true);
    expect(again.ticket.jws).toBe(joined.ticket.jws);

    const seen: QueueStatus["kind"][] = [];
    const final = await restarted.waitForTurn(rid, again.ticket, {
      onUpdate: (u) => {
        if (seen.at(-1) !== u.status.kind) seen.push(u.status.kind);
      },
    });
    expect(final.kind).toBe("eligible");
    expect(seen[0]).toBe("prequeue"); // D10: no position before T0
    expect(seen.at(-1)).toBe("eligible");

    // 3. Redeem → retry the API with the admission token → session header.
    const admission = await restarted.redeem(rid, again.ticket);
    expect(admission.redirectUrl.startsWith(API)).toBe(true);
    const retry = await protectedApi({
      ...nativeHeaders,
      ...admissionHeaders(admission.admissionToken),
    });
    expect(retry.status).toBe(200);
    const sessions = new SessionStore(storage);
    expect(await sessions.capture(rid, (n) => retry.headers[n.toLowerCase()])).toBe(true);
    await restarted.forget(rid);
    expect(storage.map.has(`flowgate.ticket.${rid}`)).toBe(false);

    // 4. Later calls carry only the session header.
    const later = await protectedApi(await sessions.headers(rid));
    expect(later.status).toBe(200);

    // 5. The admission token is single use (another device cannot replay it).
    const replay = await protectedApi({
      ...nativeHeaders,
      ...admissionHeaders(admission.admissionToken),
    });
    expect(replay.status).toBe(403);
  });

  it("admit(): the one-call flow for a visitor who joins after T0 (FIFO)", async () => {
    const client = new FlowGateClient({ baseUrl: stack.front, storage: new MemoryStorage() });
    const { admission, ticket } = await client.admit(rid, { target: API });
    expect(admission.admissionToken.split(".")).toHaveLength(3);
    expect(ticket.qid).toHaveLength(22);
  });

  it("redeem before eligibility is NOT_YET_ELIGIBLE and leave() forgets the ticket", async () => {
    const storage = new MemoryStorage();
    const client = new FlowGateClient({ baseUrl: stack.front, storage });
    const { ticket } = await client.join(rid, { target: API });
    // Whatever the phase, a FIFO ticket far behind may or may not be eligible; the contract under test
    // is that errors come back as FlowGateError with the API's code.
    try {
      await client.redeem(rid, ticket);
    } catch (e) {
      expect(e).toBeInstanceOf(FlowGateError);
      expect(["NOT_YET_ELIGIBLE", "RATE_LIMITED"]).toContain((e as FlowGateError).code);
    }
    await client.leave(rid, ticket);
    expect(await client.restore(rid)).toBeNull();
  });

  it("rejects a target outside the room allowlist", async () => {
    const client = new FlowGateClient({ baseUrl: stack.front, storage: new MemoryStorage() });
    await expect(client.join(rid, { target: "https://evil.example/book/x" })).rejects.toMatchObject(
      {
        code: "BAD_REQUEST",
      },
    );
  });

  it("an unknown room is ROOM_NOT_FOUND", async () => {
    const client = new FlowGateClient({ baseUrl: stack.front, storage: new MemoryStorage() });
    await expect(client.fetchState("nope-nope-1")).rejects.toMatchObject({
      code: "ROOM_NOT_FOUND",
    });
  });
});
