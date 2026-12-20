/**
 * FlowGate end-to-end smoke test (local stack). Starts the real Front API and Flow Controller,
 * publishes a room whose T0 is a few seconds away, then drives visitors through the whole flow:
 * challenge → PoW → enqueue (pre) → T0 → eligible → redeem → connector → session cookie,
 * plus a FIFO visitor after T0 and single-use enforcement.
 */
import { createPublicKey, type KeyObject } from "node:crypto";
import { decide, FetchFrontApi } from "@flowgate/connector-core";
import { makePool, migrate } from "@flowgate/db";
import {
  type EnqueueResponse,
  FIFO_BASE,
  type IntegrationConfigSnapshot,
  type RoomStateDoc,
  solvePow,
  type TicketClaims,
  type TicketStatusResponse,
} from "@flowgate/protocol";
import { decryptKey, verifyAdmission, verifyState } from "@flowgate/protocol/node";
import { Redis } from "ioredis";
import {
  check,
  createAndPublishRoom,
  createStack,
  publishIntegrationFor,
  retireRoom,
  sleep,
} from "./stack.ts";

const stack = createStack({ frontPort: 18080, controllerPort: 19100 });
const FRONT = stack.front;
const TARGET = "http://localhost:3000/book/final";
const rid = `e2e-${Date.now().toString(36)}`;
const { env, pepper, integrationKeys } = stack;

let step = 0;
const ok = (msg: string) => console.log(`  ✔ ${++step}. ${msg}`);
async function json<T>(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const res = await fetch(FRONT + path, {
    method,
    headers: { ...(body ? { "content-type": "application/json" } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return {
    status: res.status,
    text,
    body: (text && res.headers.get("content-type")?.includes("json")
      ? JSON.parse(text)
      : null) as T,
  };
}
const claimsOf = (jws: string) =>
  JSON.parse(Buffer.from(jws.split(".")[1] ?? "", "base64url").toString()) as TicketClaims;

async function join(): Promise<EnqueueResponse> {
  const ch = await json<{ challenge: string }>("POST", `/v1/rooms/${rid}/challenge`, {});
  check(ch.status === 200, `challenge ${ch.status} ${ch.text}`);
  const c = JSON.parse(Buffer.from(ch.body.challenge.split(".")[1] ?? "", "base64url").toString());
  const solution = solvePow(c.nonce, c.diff);
  const r = await json<EnqueueResponse>("POST", `/v1/rooms/${rid}/enqueue`, {
    challenge: ch.body.challenge,
    solution,
    target: TARGET,
    idempotencyKey: crypto.randomUUID(),
  });
  check(r.status === 201, `enqueue ${r.status} ${r.text}`);
  return r.body;
}

const pool = makePool(env.DATABASE_URL as string);
const redis = new Redis(env.REDIS_URL as string);

async function main() {
  console.log(`FlowGate e2e smoke — room ${rid}`);
  await migrate(pool);
  const t0 = new Date(Date.now() + 8000);
  await createAndPublishRoom(pool, redis, {
    rid,
    t0,
    targetAllowlist: ["http://localhost:3000/book/"],
  });
  await publishIntegrationFor(pool, stack, rid, "http://localhost:5173", "/book/");
  ok("room created in PostgreSQL and published to Valkey (T0 in 8 s, 600/min, tick 500 ms)");

  await stack.start();
  ok("Front API and Flow Controller started");

  const jwks = (await (await fetch(`${FRONT}/.well-known/flowgate-jwks.json`)).json()) as {
    keys: { kid: string }[];
  };
  const keys = new Map<string, KeyObject>(
    jwks.keys.map((k) => [k.kid, createPublicKey({ key: k as never, format: "jwk" })]),
  );
  const getState = async (): Promise<RoomStateDoc | null> => {
    const r = await fetch(`${FRONT}/v1/rooms/${rid}/state`);
    return r.ok ? verifyState(await r.text(), { keys }) : null;
  };

  const a = await join();
  const aClaims = claimsOf(a.ticket);
  check(
    a.phase === "pre" && aClaims.ke && aClaims.k === undefined,
    "pre-queue ticket has only an encrypted key",
  );
  ok(`visitor A joined the pre-queue (qid ${a.qid.slice(0, 6)}…, sort key hidden until T0)`);
  const pre = await getState();
  check(pre && pre.revealKey === null, "no reveal key before T0");
  ok(`signed state verified: phase ${pre.phase}, reveal key not published`);

  let s: RoomStateDoc | null = null;
  for (let i = 0; i < 80; i++) {
    s = await getState();
    if (s?.phase === "queue" && s.revealKey) break;
    await sleep(250);
  }
  check(s?.phase === "queue" && s.revealKey, "T0 happened");
  ok(
    `T0 reached at Redis time ${new Date(s.issuedAt).toISOString()}: cohortN=${s.cohortN}, reveal key published`,
  );
  const kA = decryptKey(aClaims.ke, s.revealKey);
  check(kA < FIFO_BASE, "cohort key");

  const b = await join();
  const kB = claimsOf(b.ticket).k ?? 0;
  check(
    b.phase === "q" && kB === FIFO_BASE + 1,
    `FIFO ticket k = 2^52 + 1 (got ${kB - FIFO_BASE})`,
  );
  ok("visitor B joined after T0 and got FIFO place #1, behind the whole cohort");

  for (let i = 0; i < 40 && (s?.theta ?? 0) < kA; i++) {
    await sleep(250);
    s = await getState();
  }
  check(s && s.theta >= kA, "A became eligible");
  ok(
    `visitor A eligible (θ ≥ k), observed rate ${s.rateObservedPerMin}/min, target ${s.rateTargetPerMin}/min`,
  );

  const st = await json<TicketStatusResponse>(
    "GET",
    `/v1/rooms/${rid}/tickets/${a.qid}`,
    undefined,
    { "x-flowgate-ticket": a.ticket },
  );
  check(st.status === 200 && st.body.eligible && st.body.eligibleUntil, `ticket status ${st.text}`);
  ok(
    `ticket status: eligible until ${new Date(st.body.eligibleUntil).toISOString()} (server time)`,
  );

  const rd = await json<{ redirectUrl: string; admissionToken: string }>(
    "POST",
    `/v1/rooms/${rid}/redeem`,
    { ticket: a.ticket },
  );
  check(rd.status === 200, `redeem ${rd.status} ${rd.text}`);
  const adm = verifyAdmission(rd.body.admissionToken, { keys });
  check(adm.qid === a.qid && rd.body.redirectUrl.startsWith(TARGET), "admission token");
  ok(`redeemed: admission token verified (rt=${adm.rt}, expires in ${adm.exp - adm.iat}s)`);

  const snapshot: IntegrationConfigSnapshot = {
    v: 1,
    iid: "tz-web",
    version: 1,
    queueBaseUrl: "http://localhost:5173",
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
  };
  const admissionKeys = new Map([...keys].filter(([kid]) => kid.startsWith("adm")));
  const ctx = () => ({
    snapshot,
    admissionKeys,
    integrationKeys,
    pepper,
    nowSec: Math.floor(Date.now() / 1000),
    frontApi: new FetchFrontApi({ baseUrl: FRONT, iid: "tz-web", keys: () => integrationKeys }),
  });
  const nav = (url: string, cookies: Record<string, string> = {}) => ({
    method: "GET",
    url,
    headers: { accept: "text/html" },
    cookies,
    isNavigation: true,
  });

  const first = await decide(nav(TARGET), ctx());
  check(first.type === "redirect" && first.location.includes(`/r/${rid}`), "no session → queue");
  ok(`connector: visitor without a session is sent to the queue (${first.location.split("?")[0]})`);
  const back = await decide(nav(rd.body.redirectUrl), ctx());
  check(
    back.type === "redirect" && back.location === TARGET && back.setCookies.length === 1,
    `token → cookie ${JSON.stringify(back)}`,
  );
  ok(
    "connector: admission token verified + consumed once, session cookie set, token stripped from the URL",
  );
  const [name, value] = (back.setCookies[0] ?? "").split(";")[0]?.split("=") ?? [];
  const pass = await decide(nav(TARGET, { [name ?? ""]: value ?? "" }), ctx());
  check(pass.type === "pass", "cookie passes");
  ok("connector: the session cookie passes on the next request");
  const replay = await decide(nav(rd.body.redirectUrl), ctx());
  check(
    replay.type === "redirect" && replay.location.includes(`/r/${rid}`),
    "replayed token rejected",
  );
  ok("connector: replaying the same admission token on another device is rejected (single use)");

  const rb = await json<{ admissionToken: string }>("POST", `/v1/rooms/${rid}/redeem`, {
    ticket: b.ticket,
  });
  check(rb.status === 200 || rb.status === 425, `B redeem ${rb.status} ${rb.text}`);
  ok(
    rb.status === 200
      ? "visitor B (FIFO #1) admitted after the cohort, in order (600/min clears 1 cohort place fast)"
      : "visitor B (FIFO #1) not yet eligible: 425",
  );

  await sleep(1500);
  const cp = await pool.query(
    "SELECT theta, phase FROM room_checkpoint_latest WHERE room_id = $1",
    [rid],
  );
  const oc = await pool.query(
    "SELECT status FROM queue_item_outcome WHERE room_id = $1 AND qid = $2",
    [rid, a.qid],
  );
  check(cp.rowCount === 1 && oc.rowCount === 1, "checkpoint and outbox rows");
  ok(
    `PostgreSQL: checkpoint θ=${cp.rows[0].theta} (${cp.rows[0].phase}); outcome '${oc.rows[0].status}' recorded`,
  );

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
