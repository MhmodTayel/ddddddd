/**
 * FlowGate safety-net e2e (local stack). Real Front API + Flow Controller + the real connector
 * (`FlowGateConnector`) against a `mode = safety_net` room:
 *   dormant → visitors pass via try-pass (rt=safetynet) → a traffic spike activates the queue →
 *   new visitors are queued (and can take a FIFO place) → traffic drops → the room returns to dormant.
 * Also: a try-pass outage fails open with a short rt=timeout session (timeoutPolicy "open").
 * The safety-net "minute" is shortened to 3 s through CONTROLLER_SAFETYNET_MINUTE_MS.
 */
import { FlowGateConnector } from "@flowgate/connector-core";
import { makePool, migrate, publishRoom } from "@flowgate/db";
import {
  cookieName,
  type EnqueueResponse,
  FIFO_BASE,
  type IntegrationConfigSnapshot,
  type SafetyNetConfig,
  solvePow,
  type TicketClaims,
} from "@flowgate/protocol";
import { roomKeys } from "@flowgate/redis-scripts";
import { Redis } from "ioredis";
import {
  check,
  createAndPublishRoom,
  createStack,
  publishIntegrationFor,
  retireRoom,
  sleep,
} from "./stack.ts";

const MINUTE_MS = 3000;
const NET: SafetyNetConfig = {
  activatePerMin: 8,
  deactivatePerMin: 2,
  deactivateAfterMin: 1,
  timeoutPolicy: "open",
  timeoutSessionMin: 3,
  tryPassTimeoutMs: 800,
};

const stack = createStack({
  frontPort: 18142,
  controllerPort: 19142,
  env: { CONTROLLER_SAFETYNET_MINUTE_MS: String(MINUTE_MS) },
});
const FRONT = stack.front;
const rid = `sn-${Date.now().toString(36)}`;
const IID = `e2e-${rid}`; // a private integration: the shared `tz-web` row has another read key
const TARGET = "http://localhost:3000/safetynet/final";
const { env, pepper, integrationKeys } = stack;
// The Front API only knows connector keys for the integrations listed here.
env.FRONT_INTEGRATION_KEYS = JSON.stringify({ [IID]: integrationKeys });
const pool = makePool(env.DATABASE_URL as string);
const redis = new Redis(env.REDIS_URL as string);

let step = 0;
const ok = (msg: string) => console.log(`  ✔ ${++step}. ${msg}`);
const phase = () => redis.hget(roomKeys(rid).state, "phase");
async function waitPhase(want: string, timeoutMs: number): Promise<number> {
  const t = Date.now();
  while ((await phase()) !== want) {
    check(Date.now() - t < timeoutMs, `room did not reach "${want}" (still "${await phase()}")`);
    await sleep(150);
  }
  return Date.now() - t;
}

const connectorOptions = (frontApiBaseUrl: string) => ({
  integrationId: IID,
  configUrl: `${FRONT}/v1/integrations/${IID}/config`,
  readKey: "e2e-read-key",
  jwksUrl: `${FRONT}/.well-known/flowgate-jwks.json`,
  integrationKeys,
  pepper,
  bootstrapConfig: {
    v: 1,
    iid: IID,
    version: 0,
    queueBaseUrl: "http://localhost:5173",
    publishedAt: new Date().toISOString(),
    rooms: {},
    rules: [],
  } satisfies IntegrationConfigSnapshot,
  frontApiBaseUrl,
  poll: false,
  logger: {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  },
});

let n = 0;
/** A visitor without a session (new client IP each time). */
const visit = (c: FlowGateConnector, cookie?: string) =>
  c.handle(() => ({
    method: "GET",
    url: TARGET,
    headers: { accept: "text/html", "user-agent": "e2e-visitor" },
    cookies: cookie ? { [cookieName(rid)]: cookie } : {},
    ip: `198.51.${(n >> 8) & 255}.${++n & 255}`,
    isNavigation: true,
  }));

async function metrics(): Promise<string> {
  return await (await fetch(`http://localhost:${stack.env.CONTROLLER_PORT}/metrics`)).text();
}

async function main() {
  console.log(`FlowGate safety-net e2e — room ${rid}`);
  await migrate(pool);
  await createAndPublishRoom(pool, redis, {
    rid,
    t0: new Date(Date.now() + 3_600_000),
    targetAllowlist: ["http://localhost:3000/safetynet/"],
    outflowPerMin: 600,
    tickMs: 250,
  });
  // A safety-net room has no schedule; it starts dormant.
  await pool.query(
    "UPDATE room SET mode = 'safety_net', safety_net = $2, prequeue_start_at = NULL, start_at = NULL WHERE id = $1",
    [rid, JSON.stringify(NET)],
  );
  await publishRoom(pool, redis, rid, "e2e");
  await publishIntegrationFor(pool, stack, rid, "http://localhost:5173", "/safetynet/", IID);
  ok(
    `safety-net room published (activate ≥ ${NET.activatePerMin}/window, "minute" = ${MINUTE_MS} ms)`,
  );

  await stack.start();
  await waitPhase("dormant", 15_000);
  ok("Flow Controller created the room in phase dormant");

  const connector = new FlowGateConnector(connectorOptions(FRONT));
  await connector.start();
  ok("connector loaded the signed integration config from the Front API");

  // 1) dormant: visitors pass through try-pass
  const first = await visit(connector);
  check(
    first.kind === "continue" && first.setCookies.length === 1,
    `dormant pass ${JSON.stringify(first)}`,
  );
  const cookieStr = first.setCookies[0] as string;
  check(cookieStr.includes(".safetynet."), `cookie rt=safetynet: ${cookieStr}`);
  const cookie = (cookieStr.split(";")[0] as string).split("=")[1] as string;
  ok("dormant room: visitor without a session passes via try-pass (session cookie rt=safetynet)");
  const reuse = await visit(connector, cookie);
  check(reuse.kind === "continue" && reuse.setCookies.length === 0, "session reuse");
  ok("the session cookie is reused: no second try-pass, no new cookie");

  // 2) spike: many visitors in a short time activates the queue
  let passed = 1;
  for (let i = 0; i < 14; i++) {
    const o = await visit(connector);
    if (o.kind === "continue") passed++;
  }
  check(passed === 15, `all visitors pass while dormant (${passed}/15)`);
  const tAct = await waitPhase("queue", 10_000);
  ok(
    `traffic spike: 15 try-pass calls → room activated by the controller (${tAct} ms after the spike)`,
  );

  // 3) active: visitors are queued
  const queued = await visit(connector);
  check(
    queued.kind === "respond" &&
      queued.status === 302 &&
      String(queued.headers.location).includes(`/r/${rid}`),
    `active → queue ${JSON.stringify(queued)}`,
  );
  ok("active room: a new visitor is redirected to the queue page");
  const stillIn = await visit(connector, cookie);
  check(stillIn.kind === "continue", "existing session still passes");
  ok("visitors that already hold a session keep passing");

  // A queued visitor can take a FIFO place (keys start at 2^52 immediately).
  const ch = (await (
    await fetch(`${FRONT}/v1/rooms/${rid}/challenge`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    })
  ).json()) as { challenge: string };
  const cl = JSON.parse(Buffer.from(ch.challenge.split(".")[1] ?? "", "base64url").toString());
  const enq = await fetch(`${FRONT}/v1/rooms/${rid}/enqueue`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      challenge: ch.challenge,
      solution: solvePow(cl.nonce, cl.diff),
      target: TARGET,
      idempotencyKey: crypto.randomUUID(),
    }),
  });
  const enqText = await enq.text();
  check(enq.status === 201, `enqueue ${enq.status} ${enqText}`);
  const eb = JSON.parse(enqText) as EnqueueResponse;
  const k =
    (JSON.parse(Buffer.from(eb.ticket.split(".")[1] ?? "", "base64url").toString()) as TicketClaims)
      .k ?? 0;
  check(eb.phase === "q" && k > FIFO_BASE, `FIFO key (${k - FIFO_BASE})`);
  ok(`queued visitor joined the FIFO queue (place ${k - FIFO_BASE}, key ≥ 2^52)`);

  // 4) traffic drops: queue empties, inflow stays low → dormant again
  const tDeact = await waitPhase("dormant", 30_000);
  ok(
    `traffic dropped: queue empty and inflow low for 1 "minute" → room dormant again (${tDeact} ms)`,
  );
  const again = await visit(connector);
  check(again.kind === "continue" && again.setCookies.length === 1, "dormant again → pass");
  ok("dormant again: new visitors pass via try-pass");

  const m = await metrics();
  check(
    m.includes(`flowgate_safetynet_transitions_total{rid="${rid}",to="active"} 1`),
    "metric active",
  );
  check(
    m.includes(`flowgate_safetynet_transitions_total{rid="${rid}",to="dormant"} 1`),
    "metric dormant",
  );
  check(m.includes(`flowgate_safetynet_active{rid="${rid}"} 0`), "gauge dormant");
  ok("controller metrics: flowgate_safetynet_active 0, transitions active=1 dormant=1");

  // 5) try-pass outage on a dormant room: fail open with a short rt=timeout session
  const broken = new FlowGateConnector(connectorOptions("http://localhost:1"));
  await broken.start();
  // Same signed config as above (served by the real Front API); only try-pass is unreachable.
  const outage = await visit(broken);
  check(
    outage.kind === "continue" &&
      String(outage.setCookies[0]).includes(".timeout.") &&
      String(outage.setCookies[0]).includes("Max-Age=180"),
    `try-pass outage → open: ${JSON.stringify(outage)}`,
  );
  ok(
    "try-pass unreachable on a dormant room: connector fails open with a 3-minute rt=timeout session",
  );

  connector.stop();
  broken.stop();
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
