/**
 * FlowGate e2e: invite-only room and concurrency cap (wave 6). Starts the real Front API and Flow
 * Controller, publishes a room with `access = "invite"` and `concurrencyCap = 2`, and checks:
 *   no invite → 403 INVITE_REQUIRED; a code → 201 once; the same code from another visitor →
 *   403 INVITE_INVALID; a signed token → 201 once; three eligible visitors with cap 2 → the third
 *   redeem is refused (RATE_LIMITED + Retry-After) until a session expires.
 * Invite hashes are written straight into the room's Redis `invites` set (admin-api builds that path).
 */
import { createHmac, createPublicKey, type KeyObject } from "node:crypto";
import { INVITES_LOADED, makePool, migrate, republishRoom } from "@flowgate/db";
import {
  b64uEncode,
  type EnqueueResponse,
  type InviteClaims,
  JWS_TYP,
  type RoomInfo,
  type RoomStateDoc,
  solvePow,
} from "@flowgate/protocol";
import { parseKeyring, signJws, verifyState } from "@flowgate/protocol/node";
import { roomKeys } from "@flowgate/redis-scripts";
import { Redis } from "ioredis";
import { check, createAndPublishRoom, createStack, retireRoom, sleep } from "./stack.ts";

// Ports: fronts 18xxx, controllers 19xxx (smoke 18080, browser 18081, safetynet 18142, drills 18180+).
const stack = createStack({ frontPort: 18090, controllerPort: 19110 });
const FRONT = stack.front;
const TARGET = "http://localhost:3000/book/final";
const rid = `e2e-inv-${Date.now().toString(36)}`;
const { env, pepper } = stack;

let step = 0;
const ok = (msg: string) => console.log(`  ✔ ${++step}. ${msg}`);

async function call<T>(method: string, path: string, body?: unknown) {
  const res = await fetch(FRONT + path, {
    method,
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const json = text && res.headers.get("content-type")?.includes("json") ? JSON.parse(text) : null;
  return { status: res.status, text, body: json as T, headers: res.headers };
}

/** `ih` exactly as the contract defines it (packages/protocol contract.ts `InviteClaims`). */
const inviteHash = (type: "code" | "token" | "userId", key: string) =>
  b64uEncode(
    createHmac("sha256", Buffer.from(pepper, "base64url"))
      .update(`inv:${rid}:${type}:${key}`)
      .digest(),
  );

async function enqueue(invite?: { code?: string; token?: string }) {
  const ch = await call<{ challenge: string }>("POST", `/v1/rooms/${rid}/challenge`, {});
  check(ch.status === 200, `challenge ${ch.status} ${ch.text}`);
  const c = JSON.parse(Buffer.from(ch.body.challenge.split(".")[1] ?? "", "base64url").toString());
  return call<EnqueueResponse & { code?: string }>("POST", `/v1/rooms/${rid}/enqueue`, {
    challenge: ch.body.challenge,
    solution: solvePow(c.nonce, c.diff),
    target: TARGET,
    idempotencyKey: crypto.randomUUID(),
    ...(invite ? { invite } : {}),
  });
}

const pool = makePool(env.DATABASE_URL as string);
const redis = new Redis(env.REDIS_URL as string);
const k = roomKeys(rid);

async function main() {
  console.log(`FlowGate e2e invite + concurrency cap — room ${rid}`);
  await migrate(pool);
  await createAndPublishRoom(pool, redis, {
    rid,
    t0: new Date(Date.now() + 9000),
    targetAllowlist: ["http://localhost:3000/book/"],
    tickMs: 500,
  });
  // publishRoom refuses an invite-only room without invite lists (they are created later in this
  // suite), so write the invite + cap variant as config version 2 and push that. Snapshots are
  // immutable per version and the Redis push is a compare-and-set on version (review H14), so
  // overwriting version 1 in place would (correctly) be ignored.
  await pool.query(
    `UPDATE room_config_version
        SET version = 2,
            snapshot = snapshot || '{"access":"invite","concurrencyCap":2,"version":2}'::jsonb
      WHERE room_id = $1 AND version = 1`,
    [rid],
  );
  await republishRoom(pool, redis, rid);
  ok("invite-only room (cap 2, fixed 20-min sessions) published; T0 in 9 s");

  await stack.start();
  ok("Front API and Flow Controller started");

  const info = await call<RoomInfo>("GET", `/v1/rooms/${rid}/info`);
  check(info.body.access === "invite" && info.body.notifyAvailable === false, info.text);
  ok("RoomInfo reports access = invite, notifyAvailable = false");

  const codes = ["PRE-0001", "PRE-0002", "PRE-0003"];
  const tokenKey = b64uEncode(crypto.getRandomValues(new Uint8Array(16)));
  await redis.sadd(
    k.invites,
    ...codes.map((c) => inviteHash("code", c.toUpperCase().replace(/[\s-]+/g, ""))),
    inviteHash("token", tokenKey),
  );
  ok("4 invite hashes (3 codes, 1 token) loaded into the room's invites set");

  const none = await enqueue();
  check(
    none.status === 403 && (none.body as { code?: string }).code === "INVITE_REQUIRED",
    none.text,
  );
  ok("enqueue without an invite → 403 INVITE_REQUIRED");

  const wrong = await enqueue({ code: "NOPE-9999" });
  check(
    wrong.status === 403 && (wrong.body as { code?: string }).code === "INVITE_INVALID",
    wrong.text,
  );
  ok("an unknown code → 403 INVITE_INVALID");

  const tickets: EnqueueResponse[] = [];
  const a = await enqueue({ code: "pre 0001" }); // typed sloppily: normalized
  check(a.status === 201, `code enqueue ${a.status} ${a.text}`);
  tickets.push(a.body);
  ok("a generated code (typed in lower case with a space) → 201");

  const again = await enqueue({ code: "PRE-0001" });
  check(
    again.status === 403 && (again.body as { code?: string }).code === "INVITE_INVALID",
    again.text,
  );
  ok("the same code from another visitor → 403 INVITE_INVALID (single use)");

  const ring = parseKeyring(env.FLOWGATE_KEYS_INVITE, "FLOWGATE_KEYS_INVITE");
  const now = Math.floor(Date.now() / 1000);
  const claims: InviteClaims = { rid, ih: inviteHash("token", tokenKey), iat: now, exp: now + 600 };
  const token = signJws(claims, {
    typ: JWS_TYP.invite,
    kid: ring.active.kid,
    privateKey: ring.active.privateKey,
  });
  const t1 = await enqueue({ token });
  check(t1.status === 201, `token enqueue ${t1.status} ${t1.text}`);
  tickets.push(t1.body);
  ok("a signed invite token → 201");
  const t2 = await enqueue({ token });
  check(t2.status === 403 && (t2.body as { code?: string }).code === "INVITE_INVALID", t2.text);
  ok("the same token again → 403 INVITE_INVALID");

  const c3 = await enqueue({ code: "PRE-0002" });
  check(c3.status === 201, `third enqueue ${c3.status} ${c3.text}`);
  tickets.push(c3.body);
  // The publish rebuild adds the INVITES_LOADED marker (review #118); count real invites only.
  const left = (await redis.smembers(k.invites)).filter((m) => m !== INVITES_LOADED);
  check(left.length === 1, `one unused invite left (got ${left.length})`);
  ok("third visitor admitted to the pre-queue; 1 unused invite remains");

  // Wait for T0 and for all three to be eligible (redeem answers NOT_YET_ELIGIBLE before that).
  const redeem = (t: EnqueueResponse) =>
    call<{ code?: string; admissionToken?: string }>("POST", `/v1/rooms/${rid}/redeem`, {
      ticket: t.ticket,
    });
  const [first, second, third] = tickets as [EnqueueResponse, EnqueueResponse, EnqueueResponse];
  let r1 = await redeem(first);
  for (let i = 0; i < 80 && r1.body.code === "NOT_YET_ELIGIBLE"; i++) {
    await sleep(500);
    r1 = await redeem(first);
  }
  check(r1.status === 200, `first redeem ${r1.status} ${r1.text}`);
  let r2 = await redeem(second);
  for (let i = 0; i < 40 && r2.body.code === "NOT_YET_ELIGIBLE"; i++) {
    await sleep(500);
    r2 = await redeem(second);
  }
  check(r2.status === 200, `second redeem ${r2.status} ${r2.text}`);
  ok("two visitors redeemed: the room is at its cap of 2 live sessions");

  let r3 = await redeem(third);
  for (let i = 0; i < 40 && r3.body.code === "NOT_YET_ELIGIBLE"; i++) {
    await sleep(500);
    r3 = await redeem(third);
  }
  check(r3.body.code === "RATE_LIMITED", `third redeem must be refused: ${r3.status} ${r3.text}`);
  const retry = Number(r3.headers.get("retry-after"));
  check(retry > 60, `Retry-After reflects the session length (${retry} s)`);
  check((await redis.zcard(k.active)) === 2, "active holds 2 sessions");
  ok(`third redeem refused: ${r3.status} RATE_LIMITED, Retry-After ${retry} s, bucket untouched`);

  // A repeat redeem of a live session is not blocked by the cap (token-lost fallback).
  check((await redeem(first)).status === 200, "repeat redeem of a live session works");
  ok("a repeat redeem of a live session still works while the room is full");

  // Simulate a session expiring: move one entry 21 minutes into the past.
  const oldest = (await redis.zrange(k.active, 0, 0))[0] as string;
  await redis.zadd(k.active, Date.now() - 21 * 60_000, oldest);
  const r3b = await redeem(third);
  check(r3b.status === 200, `third redeem after expiry ${r3b.status} ${r3b.text}`);
  check((await redis.zcard(k.active)) === 2, "expired entry swept, new session added");
  ok("after one session expires the third visitor is admitted");

  // State doc is still signed and valid (sanity that nothing else broke).
  const jwks = (await (await fetch(`${FRONT}/.well-known/flowgate-jwks.json`)).json()) as {
    keys: { kid: string }[];
  };
  const keys = new Map<string, KeyObject>(
    jwks.keys.map((j) => [j.kid, createPublicKey({ key: j as never, format: "jwk" })]),
  );
  const st = verifyState(await (await fetch(`${FRONT}/v1/rooms/${rid}/state`)).text(), {
    keys,
  }) as RoomStateDoc;
  check(st.phase === "queue", "room is in the queue phase");
  ok("signed state verifies; room phase is queue");

  console.log(`\nAll ${step} steps passed.`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(async () => {
    stack.stop();
    await retireRoom(pool, redis, rid);
    await pool.end().catch(() => {});
    redis.disconnect();
    setTimeout(() => process.exit(), 500).unref();
  });
