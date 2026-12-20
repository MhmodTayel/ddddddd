/**
 * Game-day drill: SIGKILL the leading Flow Controller of two (doc 80 phase 1; spike 3 rehearsal).
 *
 *   pnpm infra:up && pnpm --filter @flowgate/e2e drill:controller
 *
 * Two controllers run against the local stack (`REDIS_URL`, or `FLOWGATE_REDIS_INSTANCES` if set).
 * Traffic (enqueue / state / redeem) runs throughout. The leader is killed with SIGKILL (no lease
 * release); the survivor must take over once the lease expires. Invariants: θ never decreases, no
 * qid admitted twice, tickets that were eligible before the kill still redeem, the data plane keeps
 * answering (the Front API does not depend on the controller), and the state stall is bounded by
 * lease TTL + a margin.
 */
import { makePool, migrate } from "@flowgate/db";
import { Redis } from "ioredis";
import {
  firstAfter,
  heldStillRedeem,
  holdEligible,
  joinCandidates,
  noDoubleAdmission,
  printReport,
  TARGET,
  Traffic,
  thetaMonotone,
  type Verdict,
} from "./drill-lib.ts";
import {
  check,
  createAndPublishRoom,
  createStack,
  publishIntegrationFor,
  retireRoom,
  sleep,
} from "./stack.ts";

const LEASE_TTL_MS = Number(process.env.DRILL_LEASE_TTL_MS ?? 3000);
const STALL_BUDGET_MS = LEASE_TTL_MS + 5000;
const rid = `drill-ctl-${Date.now().toString(36)}`;
const stack = createStack({
  frontPort: 18180,
  controllerPort: 19200,
  controllers: 2,
  extraEnv: { CONTROLLER_LEASE_TTL_MS: String(LEASE_TTL_MS) },
});
const pool = makePool(stack.env.DATABASE_URL as string);
const redis = new Redis(stack.env.REDIS_URL as string);

async function leaders(): Promise<{ id: string; led: string[]; up: boolean }[]> {
  return Promise.all(
    stack.controllers.map(async (c) => {
      try {
        const r = await fetch(c.healthUrl, { signal: AbortSignal.timeout(1000) });
        const j = (await r.json()) as { id: string; led: string[] };
        return { id: j.id, led: j.led, up: true };
      } catch {
        return { id: c.id, led: [], up: false };
      }
    }),
  );
}

async function main(): Promise<boolean> {
  console.log(`Controller-kill drill — room ${rid}, 2 controllers, lease TTL ${LEASE_TTL_MS} ms`);
  await migrate(pool);
  await createAndPublishRoom(pool, redis, {
    rid,
    t0: new Date(Date.now() + 6000),
    targetAllowlist: [TARGET.replace(/final$/, "")],
    tickMs: 500,
    outflowPerMin: 600,
  });
  await publishIntegrationFor(pool, stack, rid, "http://localhost:5173", "/book/");
  await stack.start();
  const t = new Traffic(stack.front, rid);
  await t.loadKeys();
  const candidates = await joinCandidates(t, 6);
  t.start(6);

  for (let i = 0; i < 80; i++) {
    const last = t.states.at(-1);
    if (last?.phase === "queue") break;
    check(i < 79, "T0 not reached");
    await sleep(250);
  }
  await sleep(5000);
  await holdEligible(t, candidates);
  console.log(`held ${t.held.length} eligible tickets (unredeemed) across the kill`);
  check(t.held.length >= 3, "could not hold enough eligible tickets before the fault");

  let leader: { id: string } | undefined;
  for (let i = 0; i < 40 && !leader; i++) {
    const ls = await leaders();
    leader = ls.find((l) => l.led.includes(rid));
    if (!leader) await sleep(250);
  }
  check(leader, "no controller leads the room");
  await sleep(3000);
  const victim = stack.controllers.find((c) => c.id === leader?.id);
  check(victim, "leader not found");
  const thetaAtFault = t.states.at(-1)?.theta ?? 0;
  const lastIssuedBefore = t.states.at(-1)?.issuedAt ?? 0;
  const faultAt = Date.now();
  victim.kill("SIGKILL");
  console.log(`killed leader ${leader.id} (SIGKILL) at θ=${thetaAtFault}`);

  await sleep(LEASE_TTL_MS + 9000);
  const after = await leaders();
  const survivor = after.find((l) => l.up && l.led.includes(rid));
  await t.stop();

  // State stall: longest gap between consecutive distinct state documents (server clock).
  const issued = [...new Set(t.states.map((s) => s.issuedAt))].sort((a, b) => a - b);
  let stall = 0;
  for (let i = 1; i < issued.length; i++)
    stall = Math.max(stall, (issued[i] as number) - (issued[i - 1] as number));
  const resumed = t.states.find((s) => s.t > faultAt && s.issuedAt > lastIssuedBefore + 1000);
  const finalTheta = t.states.at(-1)?.theta ?? 0;
  const dataPlaneFails = t.samples.filter(
    (s) => (s.op === "enqueue" || s.op === "redeem") && (s.status >= 500 || s.status === 0),
  );

  await sleep(3000); // let the outbox flush
  const rows = await pool.query<{ qid: string; n: string }>(
    "SELECT qid, count(*) AS n FROM queue_item_outcome WHERE room_id = $1 AND status = 'redeemed' GROUP BY qid",
    [rid],
  );
  const verdicts: Verdict[] = [
    thetaMonotone(t.states),
    {
      name: "survivor took over the room",
      pass: !!survivor && survivor.id !== leader.id,
      detail: survivor ? `now led by ${survivor.id}` : "nobody leads",
    },
    {
      name: `state stall ≤ lease TTL + 5 s (${STALL_BUDGET_MS} ms)`,
      pass: stall <= STALL_BUDGET_MS && !!resumed,
      detail: `longest gap between state documents ${stall} ms; first fresh document ${
        resumed ? `${resumed.t - faultAt} ms after the kill (client clock)` : "never"
      }`,
    },
    {
      name: "θ advances again after takeover",
      pass: finalTheta > thetaAtFault,
      detail: `θ at kill ${thetaAtFault} → final ${finalTheta}`,
    },
    {
      name: "data plane unaffected (no 5xx/timeouts on enqueue/redeem)",
      pass: dataPlaneFails.length === 0,
      detail: `${t.samples.filter((s) => s.op === "enqueue").length} enqueues, ${
        t.samples.filter((s) => s.op === "redeem").length
      } redeems, ${dataPlaneFails.length} failures; first enqueue 201 after kill ${
        firstAfter(t.samples, faultAt, (s) => s.op === "enqueue" && s.status === 201)
          ? "immediately"
          : "NEVER"
      }`,
    },
    await heldStillRedeem(t),
    noDoubleAdmission(
      rows.rows.map((r) => ({ qid: r.qid, n: Number(r.n) })),
      t.redeemedQids,
    ),
  ];
  return printReport("Controller-kill drill", verdicts);
}

main()
  .then((ok) => {
    process.exitCode = ok ? 0 : 1;
  })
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
