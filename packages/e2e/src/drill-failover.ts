/**
 * Game-day drill: Valkey primary failure under traffic (doc 80 phase 1; spikes 3 and 4 rehearsal).
 *
 *   pnpm infra:up && pnpm infra:ha:up && pnpm --filter @flowgate/e2e drill:redis
 *   DRILL_FAULT=failover pnpm --filter @flowgate/e2e drill:redis      # graceful SENTINEL FAILOVER instead
 *
 * Starts the real Front API and Flow Controller with `FLOWGATE_REDIS_INSTANCES` pointing at the
 * local Sentinel topology (infra/docker-compose.ha.yml: 6390/6391, Sentinels 26390-26392), creates a
 * room, drives enqueue / state / redeem traffic, then `docker kill`s the primary (or asks Sentinel to
 * fail over). The killed node is restarted as soon as Sentinel has elected the replica, because with
 * `min-replicas-to-write 1` and a single replica the new primary refuses writes until a replica is
 * back (fail closed, by design; production runs ≥ 2 replicas).
 *
 * Invariants: θ never decreases; no qid admitted twice; tickets eligible before the fault still
 * redeem; the room fails closed (503) only during the gap; recovery time within budget
 * (`DRILL_RECOVERY_BUDGET_MS`, default 45000).
 *
 * The services only follow a failover once they are wired to `@flowgate/redis-pool`; until then the
 * drill prints a notice and the recovery invariants are expected to FAIL (that is the finding).
 */
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { makePool, migrate } from "@flowgate/db";
import { parseRedisInstances, RedisPool } from "@flowgate/redis-pool";
import { Redis } from "ioredis";
import {
  failClosedOnlyInGap,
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
  ROOT,
  sleep,
} from "./stack.ts";

const GROUP = "flowgate-ha";
const SENTINELS = [26390, 26391, 26392].map((port) => ({ host: "127.0.0.1", port }));
const INSTANCES = JSON.stringify({ default: { sentinels: SENTINELS, name: GROUP } });
const CONTAINER: Record<number, string> = {
  6390: "flowgate-ha-primary",
  6391: "flowgate-ha-replica",
};
const FAULT = process.env.DRILL_FAULT === "failover" ? "failover" : "kill";
const BUDGET_MS = Number(process.env.DRILL_RECOVERY_BUDGET_MS ?? 45_000);
const docker = (...a: string[]) => execFileSync("docker", a, { encoding: "utf8" });

async function sentinelCall(...args: string[]): Promise<unknown> {
  for (const s of SENTINELS) {
    const c = new Redis({ ...s, lazyConnect: true, maxRetriesPerRequest: 1 });
    c.on("error", () => {});
    try {
      await c.connect();
      return await c.call(args[0] as string, ...args.slice(1));
    } catch {
      // try the next Sentinel
    } finally {
      c.disconnect();
    }
  }
  throw new Error("no Sentinel reachable: run `pnpm infra:ha:up`");
}
const masterPort = async () =>
  Number(((await sentinelCall("SENTINEL", "get-master-addr-by-name", GROUP)) as string[])[1]);

const servicesAreSentinelAware = ["services/front-api/src", "services/flow-controller/src"].every(
  (d) =>
    readdirSync(resolve(ROOT, d)).some(
      (f) => f.endsWith(".ts") && readFileSync(resolve(ROOT, d, f), "utf8").includes("redis-pool"),
    ),
);

async function main(): Promise<boolean> {
  const oldPort = await masterPort();
  const rid = `drill-redis-${Date.now().toString(36)}`;
  console.log(
    `Redis ${FAULT} drill — room ${rid}, primary :${oldPort}, recovery budget ${BUDGET_MS} ms`,
  );
  if (!servicesAreSentinelAware) {
    console.log(
      "NOTICE: front-api / flow-controller do not use @flowgate/redis-pool yet (they read REDIS_URL only).\n" +
        "        They are pinned to the current primary, so recovery invariants are EXPECTED to fail until that lands.",
    );
  }
  const stack = createStack({
    frontPort: 18280,
    controllerPort: 19300,
    extraEnv: {
      FLOWGATE_REDIS_INSTANCES: INSTANCES,
      REDIS_URL: `redis://127.0.0.1:${oldPort}`,
      REDIS_WAIT_REPLICAS: "1",
    },
  });
  const pg = makePool(stack.env.DATABASE_URL as string);
  const redisPool = new RedisPool(parseRedisInstances({ FLOWGATE_REDIS_INSTANCES: INSTANCES }));
  const redis = redisPool.get();
  redis.on("error", () => {});
  try {
    await migrate(pg);
    await createAndPublishRoom(pg, redis, {
      rid,
      t0: new Date(Date.now() + 6000),
      targetAllowlist: [TARGET.replace(/final$/, "")],
      tickMs: 500,
      outflowPerMin: 600,
    });
    await publishIntegrationFor(pg, stack, rid, "http://localhost:5173", "/book/");
    await stack.start();
    const t = new Traffic(stack.front, rid);
    await t.loadKeys();
    const candidates = await joinCandidates(t, 6);
    t.start(6);
    for (let i = 0; i < 80 && t.states.at(-1)?.phase !== "queue"; i++) await sleep(250);
    check(t.states.at(-1)?.phase === "queue", "T0 not reached");
    await sleep(5000);
    await holdEligible(t, candidates);
    console.log(`held ${t.held.length} eligible tickets (unredeemed) across the fault`);
    check(t.held.length >= 3, "could not hold enough eligible tickets before the fault");
    await redis.call("WAIT", "1", "1000"); // everything so far is on the replica
    await sleep(2000);

    const thetaAtFault = t.states.at(-1)?.theta ?? 0;
    const faultAt = Date.now();
    if (FAULT === "kill") docker("kill", CONTAINER[oldPort] as string);
    else await sentinelCall("SENTINEL", "FAILOVER", GROUP);
    console.log(`fault injected at primary :${oldPort} (θ=${thetaAtFault})`);

    let newPort = oldPort;
    let electedMs = NaN;
    for (let i = 0; i < 300 && newPort === oldPort; i++) {
      await sleep(100);
      newPort = await masterPort().catch(() => oldPort);
    }
    electedMs = Date.now() - faultAt;
    if (FAULT === "kill") docker("start", CONTAINER[oldPort] as string);
    console.log(
      `Sentinel promoted :${newPort} after ${electedMs} ms${FAULT === "kill" ? "; killed node restarted" : ""}`,
    );

    // Recovery = first enqueue 201 after the first failure (successes in the instants before the
    // clients notice the dead primary do not count).
    let recovered: { t: number } | null = null;
    for (let i = 0; i < BUDGET_MS / 250 + 40 && !recovered; i++) {
      await sleep(250);
      const firstFail = firstAfter(
        t.samples,
        faultAt,
        (s) => s.op === "enqueue" && s.status !== 201 && s.status !== 200,
      );
      if (firstFail)
        recovered = firstAfter(
          t.samples,
          firstFail.t,
          (s) => s.op === "enqueue" && s.status === 201,
        );
    }
    const recoveredAt = recovered?.t ?? null;
    await sleep(8000);
    await t.stop();
    await sleep(3000);

    const readyz = t.samples.filter((s) => s.op === "readyz");
    const lastReady = readyz.at(-1)?.status;
    const sawNotReady = readyz.some((s) => s.t > faultAt && s.status !== 200);
    const rows = await pg.query<{ qid: string; n: string }>(
      "SELECT qid, count(*) AS n FROM queue_item_outcome WHERE room_id = $1 AND status = 'redeemed' GROUP BY qid",
      [rid],
    );
    const finalTheta = t.states.at(-1)?.theta ?? 0;
    const recoveryMs = recoveredAt === null ? null : recoveredAt - faultAt;
    const verdicts: Verdict[] = [
      thetaMonotone(t.states),
      failClosedOnlyInGap(t.samples, faultAt, recoveredAt),
      {
        name: `recovers within ${BUDGET_MS} ms`,
        pass: recoveryMs !== null && recoveryMs <= BUDGET_MS,
        detail:
          recoveryMs === null
            ? `no enqueue succeeded after the fault (primary :${oldPort} → :${newPort}, elected after ${electedMs} ms)`
            : `first enqueue 201 ${recoveryMs} ms after the fault (primary :${oldPort} → :${newPort}, elected after ${electedMs} ms)`,
      },
      {
        // Review #82: readiness must NOT follow one Valkey instance, or a single failure would pull
        // every pod (and every room on healthy instances) out of service. The room fails closed per request.
        name: "/readyz stays 200 (pods stay in service; the room fails closed per request)",
        pass: !sawNotReady && lastReady === 200,
        detail: `saw non-200: ${sawNotReady}; last status ${lastReady}`,
      },
      {
        name: "θ advances again after recovery",
        pass: finalTheta > thetaAtFault,
        detail: `θ at fault ${thetaAtFault} → final ${finalTheta}`,
      },
      await heldStillRedeem(t),
      noDoubleAdmission(
        rows.rows.map((r) => ({ qid: r.qid, n: Number(r.n) })),
        t.redeemedQids,
      ),
    ];
    return printReport(`Redis ${FAULT} drill`, verdicts);
  } finally {
    stack.stop();
    if (FAULT === "kill") {
      for (const name of Object.values(CONTAINER)) {
        try {
          docker("start", name);
        } catch {
          // running
        }
      }
    }
    // review #127: archive the drill room (Valkey keys are left: the primary may still be recovering)
    await pg
      .query("UPDATE room SET status = 'archived', updated_at = now() WHERE id = $1", [rid])
      .catch(() => {});
    await redisPool.quit().catch(() => {});
    await pg.end().catch(() => {});
  }
}

main()
  .then((ok) => {
    process.exitCode = ok ? 0 : 1;
  })
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => setTimeout(() => process.exit(), 500).unref());
