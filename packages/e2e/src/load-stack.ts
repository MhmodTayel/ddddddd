/**
 * Starts the Front API + Flow Controller on the local stack with a load-test room (PoW difficulty 0,
 * so a k6 script can submit the solution "0" without hashing; T0 in the past, FIFO phase, a high
 * outflow) and keeps them running until Ctrl-C. Used by infra/load (see infra/load/README.md).
 *
 *   pnpm infra:up && pnpm --filter @flowgate/e2e load:stack
 *
 * Env: LOAD_RID (default load-<ts>), LOAD_OUTFLOW_PER_MIN (default 120000), FRONT_PORT (default 18380).
 * Prints `FRONT_URL=… RID=…` on a line of its own once the room is live.
 */
import { makePool, migrate } from "@flowgate/db";
import { Redis } from "ioredis";
import { TARGET } from "./drill-lib.ts";
import { createAndPublishRoom, createStack, publishIntegrationFor, sleep } from "./stack.ts";

const port = Number(process.env.FRONT_PORT ?? 18380);
const rid = process.env.LOAD_RID ?? `load-${Date.now().toString(36)}`;
const stack = createStack({
  frontPort: port,
  controllerPort: port + 10,
  extraEnv: {
    LOG_LEVEL: "error",
    ...(process.env.LOAD_EXTRA_ENV ? JSON.parse(process.env.LOAD_EXTRA_ENV) : {}),
  },
});
const pg = makePool(stack.env.DATABASE_URL as string);
const redis = new Redis(stack.env.REDIS_URL as string);
await migrate(pg);
await createAndPublishRoom(pg, redis, {
  rid,
  t0: new Date(Date.now() - 30_000),
  targetAllowlist: [TARGET.replace(/final$/, "")],
  powDiff: 0,
  tickMs: 500,
  outflowPerMin: Number(process.env.LOAD_OUTFLOW_PER_MIN ?? 120_000),
  burstSec: 10,
  pollAfterSec: 2,
});
await publishIntegrationFor(pg, stack, rid, "http://localhost:5173", "/book/");
await stack.start();
console.log(`FRONT_URL=${stack.front} RID=${rid}`);
await pg.end();
redis.disconnect();
for (;;) await sleep(60_000);
