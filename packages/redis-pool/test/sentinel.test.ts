/**
 * Sentinel failover test (spike 4 rehearsal, doc 60 §5). Needs the local HA topology:
 *
 *   pnpm infra:ha:up && FLOWGATE_TEST_SENTINEL=1 pnpm --filter @flowgate/redis-pool test sentinel
 *
 * Skipped unless FLOWGATE_TEST_SENTINEL=1 (it kills containers). Docker is used by the `docker kill`
 * scenario. Sentinel addresses and group name can be overridden with FLOWGATE_TEST_SENTINELS
 * ("host:port,…") and FLOWGATE_TEST_SENTINEL_NAME.
 *
 * Each scenario writes `SET k v` + `WAIT 1 1000` in a loop through a RedisPool with a Sentinel
 * endpoint, triggers the fault, and then checks: (1) the client recovers onto the new primary,
 * (2) time-to-recover, (3) every write acknowledged by WAIT 1 (i.e. replicated to a replica before
 * we counted it as acknowledged) is present on the new primary.
 */
import { execFileSync } from "node:child_process";
import Redis from "ioredis";
import { afterAll, describe, expect, it } from "vitest";
import { parseRedisInstances } from "../src/config.ts";
import { RedisPool } from "../src/pool.ts";

const enabled = process.env.FLOWGATE_TEST_SENTINEL === "1";
const GROUP = process.env.FLOWGATE_TEST_SENTINEL_NAME ?? "flowgate-ha";
const SENTINELS = (
  process.env.FLOWGATE_TEST_SENTINELS ?? "127.0.0.1:26390,127.0.0.1:26391,127.0.0.1:26392"
)
  .split(",")
  .map((s) => {
    const [host, port] = s.split(":");
    return { host: host as string, port: Number(port) };
  });
/** Container that runs the Valkey on a given port (see infra/docker-compose.ha.yml). */
const CONTAINER_BY_PORT: Record<number, string> = {
  6390: "flowgate-ha-primary",
  6391: "flowgate-ha-replica",
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" });

async function sentinelCall(...args: string[]): Promise<unknown> {
  let last: unknown;
  for (const s of SENTINELS) {
    const c = new Redis({ host: s.host, port: s.port, lazyConnect: true, maxRetriesPerRequest: 1 });
    try {
      await c.connect();
      return await c.call(args[0] as string, ...args.slice(1));
    } catch (e) {
      last = e;
    } finally {
      c.disconnect();
    }
  }
  throw last;
}

async function masterPort(): Promise<number> {
  const r = (await sentinelCall("SENTINEL", "get-master-addr-by-name", GROUP)) as string[];
  return Number(r[1]);
}

/** Waits until Sentinel agrees the primary is not `oldPort` and has ≥1 healthy replica. */
async function waitForTopology(opts: { notPort?: number; timeoutMs: number }): Promise<number> {
  const deadline = Date.now() + opts.timeoutMs;
  while (Date.now() < deadline) {
    try {
      const port = await masterPort();
      const info = (await sentinelCall("SENTINEL", "master", GROUP)) as string[];
      const m = Object.fromEntries(
        info.reduce<string[][]>((a, v, i) => (i % 2 ? a : [...a, [v, info[i + 1] as string]]), []),
      );
      const healthy = m.flags === "master" && Number(m["num-slaves"]) >= 1;
      if (port !== opts.notPort && healthy) {
        // The replica must be in sync before the next scenario starts.
        const c = new Redis({ port, lazyConnect: true, maxRetriesPerRequest: 1 });
        try {
          await c.connect();
          const w = await c.call("WAIT", "1", "500");
          if (Number(w) >= 1) return port;
        } catch {
          // keep polling
        } finally {
          c.disconnect();
        }
      }
    } catch {
      // keep polling
    }
    await sleep(250);
  }
  throw new Error("topology did not settle");
}

interface Run {
  acked: Map<string, string>;
  failures: number;
  triggerAt: number;
  firstFailAt: number | null;
  recoveredAt: number | null;
  lastOkBeforeFail: number | null;
  attempts: number;
  electedAfterMs?: number;
  errors: Record<string, number>;
  reachedNewAt: number | null;
}

async function scenario(
  label: string,
  fault: (oldPort: number) => Promise<void>,
  after?: (oldPort: number) => Promise<void>,
): Promise<Run & { newPort: number; oldPort: number }> {
  const oldPort = await waitForTopology({ timeoutMs: 30_000 });
  const pool = new RedisPool(
    parseRedisInstances({
      FLOWGATE_REDIS_INSTANCES: JSON.stringify({ default: { sentinels: SENTINELS, name: GROUP } }),
    }),
    { redisOptions: { retryStrategy: (n) => Math.min(100 * n, 500) } },
  );
  const redis = pool.get();
  redis.on("error", () => {}); // reconnect noise during the fault is expected
  const prefix = `sentinel-test:${label}:${Date.now()}:`;
  const run: Run = {
    acked: new Map(),
    failures: 0,
    triggerAt: 0,
    firstFailAt: null,
    recoveredAt: null,
    lastOkBeforeFail: null,
    attempts: 0,
    errors: {},
    reachedNewAt: null,
  };
  let stop = false;
  const writer = (async () => {
    let i = 0;
    let lastOk = Date.now();
    while (!stop) {
      const key = `${prefix}${i++}`;
      run.attempts++;
      try {
        const op = (async () => {
          await redis.set(key, String(i));
          const n = Number(await redis.call("WAIT", "1", "1000"));
          if (n < 1) throw new Error("not replicated");
        })();
        await Promise.race([
          op,
          sleep(3000).then(() => {
            throw new Error("client timeout");
          }),
        ]);
        run.acked.set(key, String(i));
        lastOk = Date.now();
        if (run.firstFailAt !== null && run.recoveredAt === null) run.recoveredAt = Date.now();
      } catch (e) {
        run.failures++;
        const m = String((e as Error).message).split(" ")[0] as string;
        run.errors[m] = (run.errors[m] ?? 0) + 1;
        // NOREPLICAS = the client reached the promoted primary, which refuses writes (fail closed)
        // until a replica has re-synced: client-side recovery is done, replication is catching up.
        if (m === "NOREPLICAS" && run.triggerAt && run.reachedNewAt === null)
          run.reachedNewAt = Date.now();
        if (run.triggerAt && run.firstFailAt === null) {
          run.firstFailAt = Date.now();
          run.lastOkBeforeFail = lastOk;
        }
        await sleep(20);
      }
      await sleep(5);
    }
  })();

  await sleep(1500); // steady state before the fault
  expect(run.acked.size).toBeGreaterThan(20);
  run.triggerAt = Date.now();
  await fault(oldPort);
  // Sentinel elects the new primary first; `after` (restart of a killed node) runs as soon as it has.
  let electedAt = 0;
  for (let i = 0; i < 400 && !electedAt; i++) {
    if ((await masterPort().catch(() => oldPort)) !== oldPort) electedAt = Date.now();
    else await sleep(100);
  }
  expect(electedAt, "Sentinel never elected a new primary").toBeGreaterThan(0);
  run.electedAfterMs = electedAt - run.triggerAt;
  await after?.(oldPort);
  const newPort = await waitForTopology({ notPort: oldPort, timeoutMs: 40_000 });
  for (let i = 0; i < 200 && run.recoveredAt === null; i++) await sleep(100);
  await sleep(1500); // keep writing on the new primary
  stop = true;
  await writer;

  const check = new Redis({ port: newPort, lazyConnect: true });
  await check.connect();
  const missing: string[] = [];
  for (const [k, v] of run.acked) if ((await check.get(k)) !== v) missing.push(k);
  check.disconnect();
  await pool.quit();

  const ttr = run.recoveredAt === null ? NaN : run.recoveredAt - run.triggerAt;
  const window =
    run.recoveredAt === null || run.lastOkBeforeFail === null
      ? NaN
      : run.recoveredAt - run.lastOkBeforeFail;
  console.log(
    `[sentinel:${label}] primary :${oldPort} → :${newPort} · new primary elected after ${run.electedAfterMs} ms · client on new primary after ${run.reachedNewAt === null ? "n/a" : run.reachedNewAt - run.triggerAt} ms (first NOREPLICAS) · time-to-recover ${ttr} ms (trigger → first acked write) · write outage ${window} ms (last ok → first ok) · attempts ${run.attempts}, failed ${run.failures}, acked(WAIT 1) ${run.acked.size}, lost ${missing.length} · errors ${JSON.stringify(run.errors)}`,
  );
  expect(missing, `acked writes lost: ${missing.slice(0, 5).join(",")}`).toEqual([]);
  expect(run.recoveredAt, "client never recovered").not.toBeNull();
  return { ...run, newPort, oldPort };
}

describe.skipIf(!enabled)("RedisPool over Sentinel (needs pnpm infra:ha:up)", () => {
  afterAll(async () => {
    // Leave the topology healthy for the next run.
    for (const name of Object.values(CONTAINER_BY_PORT)) {
      try {
        docker("start", name);
      } catch {
        // already running
      }
    }
    await waitForTopology({ timeoutMs: 40_000 }).catch(() => {});
  }, 60_000);

  it("recovers onto the new primary after SENTINEL FAILOVER, losing no WAIT-1 write", async () => {
    const r = await scenario("failover", async () => {
      await sentinelCall("SENTINEL", "FAILOVER", GROUP);
    });
    expect(r.newPort).not.toBe(r.oldPort);
    expect(r.recoveredAt! - r.triggerAt).toBeLessThan(30_000);
  }, 90_000);

  it("recovers after docker kill of the primary (replica promoted, old primary restarted)", async () => {
    const r = await scenario(
      "kill",
      async (oldPort) => {
        docker("kill", CONTAINER_BY_PORT[oldPort] as string);
      },
      async (oldPort) => {
        // With min-replicas-to-write 1 and a single replica the promoted primary refuses writes until
        // a replica is back (fail closed, by design): restart the killed node so it re-syncs.
        const name = CONTAINER_BY_PORT[oldPort] as string;
        if (!docker("ps", "--format", "{{.Names}}").split("\n").includes(name))
          docker("start", name);
      },
    );
    expect(r.newPort).not.toBe(r.oldPort);
    expect(r.recoveredAt! - r.triggerAt).toBeLessThan(40_000);
  }, 120_000);
});
