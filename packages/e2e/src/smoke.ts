/**
 * FlowGate end-to-end smoke test (local stack). Starts the real Front API and Flow Controller,
 * publishes a room whose T0 is a few seconds away, then drives visitors through the whole flow:
 * challenge → PoW → enqueue (pre) → T0 → eligible → redeem → connector → session cookie,
 * plus a FIFO visitor after T0 and single-use enforcement.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { createPublicKey, type KeyObject } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { decide, FetchFrontApi } from "@flowgate/connector-core";
import { insertRoomIfAbsent, makePool, migrate, publishRoom, upsertTenant } from "@flowgate/db";
import {
  b64uEncode,
  type EnqueueResponse,
  FIFO_BASE,
  type IntegrationConfigSnapshot,
  type RoomStateDoc,
  solvePow,
  type TicketClaims,
  type TicketStatusResponse,
} from "@flowgate/protocol";
import {
  type ConnectorSecret,
  decryptKey,
  newKeyringEntry,
  verifyAdmission,
  verifyState,
} from "@flowgate/protocol/node";
import { Redis } from "ioredis";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const FRONT = "http://localhost:18080";
const TARGET = "http://localhost:3000/book/final";
const rid = `e2e-${Date.now().toString(36)}`;
const secret = () => b64uEncode(crypto.getRandomValues(new Uint8Array(32)));
const ring = (p: string) => JSON.stringify([newKeyringEntry(`${p}-1`)]);
const integrationKeys: ConnectorSecret[] = [{ kid: "ik-1", secret: secret(), status: "active" }];
const pepper = secret();

const env = {
  ...process.env,
  NODE_ENV: "development",
  LOG_LEVEL: "warn",
  REDIS_URL: "redis://localhost:6379",
  DATABASE_URL: "postgres://flowgate:flowgate@localhost:5432/flowgate",
  FLOWGATE_KEYS_TICKET: ring("tk"),
  FLOWGATE_KEYS_ADMISSION: ring("adm"),
  FLOWGATE_KEYS_STATE: ring("st"),
  FLOWGATE_KEYS_CHALLENGE: ring("ch"),
  FLOWGATE_KEYS_SNAPSHOT: ring("snap"),
  FLOWGATE_ROOM_SECRET: secret(),
  FLOWGATE_HASH_PEPPER: pepper,
  FRONT_PORT: "18080",
  FRONT_INTEGRATION_KEYS: JSON.stringify({ "tz-web": integrationKeys }),
  CONTROLLER_ID: "e2e-controller",
  CONTROLLER_PORT: "19100",
  CONTROLLER_LEASE_TTL_MS: "3000",
};

const procs: ChildProcess[] = [];
function start(dir: string, entry: string): void {
  const p = spawn(resolve(ROOT, "node_modules/.bin/tsx"), [entry], {
    cwd: resolve(ROOT, dir),
    env,
    stdio: ["ignore", "inherit", "inherit"],
  });
  procs.push(p);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let step = 0;
const ok = (msg: string) => console.log(`  ✔ ${++step}. ${msg}`);
function check(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`FAILED: ${msg}`);
}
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

const pool = makePool(env.DATABASE_URL);
const redis = new Redis(env.REDIS_URL);

async function main() {
  console.log(`FlowGate e2e smoke — room ${rid}`);
  await migrate(pool);
  await upsertTenant(pool, "tazkarti", "Tazkarti");
  const t0 = new Date(Date.now() + 8000);
  await insertRoomIfAbsent(pool, {
    id: rid,
    tenantId: "tazkarti",
    displayNameEn: "E2E final",
    displayNameAr: "نهائي تجريبي",
    prequeueStartAt: new Date(Date.now() - 60_000),
    startAt: t0,
    outflowPerMin: 600,
    targetUrlAllowlist: ["http://localhost:3000/book/"],
    createdBy: "e2e",
  });
  await pool.query(
    "UPDATE room SET pow_diff = 4, tick_ms = 500, captcha_mode = 'off' WHERE id = $1",
    [rid],
  );
  await publishRoom(pool, redis, rid, "e2e");
  ok("room created in PostgreSQL and published to Valkey (T0 in 8 s, 600/min, tick 500 ms)");

  start("services/flow-controller", "src/main.ts");
  start("services/front-api", "src/server.ts");
  for (let i = 0; ; i++) {
    const r = await fetch(`${FRONT}/readyz`).catch(() => null);
    if (r?.ok) break;
    check(i < 60, "front-api did not become ready");
    await sleep(250);
  }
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
    for (const p of procs) p.kill("SIGTERM");
    await pool.end().catch(() => {});
    redis.disconnect();
    setTimeout(() => process.exit(), 500).unref();
  });
