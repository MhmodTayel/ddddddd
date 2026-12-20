/**
 * Shared helpers for the e2e scripts (`smoke.ts`, `browser.ts`): spawns the real Front API and Flow
 * Controller against the local stack (`pnpm infra:up`) with freshly generated keys, and offers small
 * helpers for publishing rooms and integrations.
 */

import { type ChildProcess, execSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  getIntegration,
  insertIntegrationIfAbsent,
  insertRoomIfAbsent,
  publishIntegration,
  publishRoom,
  setIntegrationRules,
  upsertTenant,
} from "@flowgate/db";
import { b64uEncode, type IntegrationRule } from "@flowgate/protocol";
import { type ConnectorSecret, newKeyringEntry, parseKeyring } from "@flowgate/protocol/node";
import { deleteRoom } from "@flowgate/redis-scripts";
import type { Redis } from "ioredis";
import type { Pool } from "pg";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const secret = () => b64uEncode(crypto.getRandomValues(new Uint8Array(32)));
const ring = (p: string) => JSON.stringify([newKeyringEntry(`${p}-1`)]);

export function check(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`FAILED: ${msg}`);
}

export interface StackOptions {
  frontPort: number;
  controllerPort: number;
  /** Origins allowed by the Front API's CORS (the queue page). */
  corsOrigins?: string[];
  /** Extra environment for both services (e.g. `FLOWGATE_REDIS_INSTANCES` for the HA drills). */
  extraEnv?: NodeJS.ProcessEnv;
  /** Number of Flow Controller processes (default 1); ports are `controllerPort + i`. Leases decide who leads. */
  controllers?: number;
  /** Extra environment variables for the spawned services (e.g. a shorter safety-net minute). */
  env?: Record<string, string>;
}

export interface Stack {
  front: string;
  env: NodeJS.ProcessEnv;
  pepper: string;
  integrationKeys: ConnectorSecret[];
  start(): Promise<void>;
  stop(): void;
  /** Controller i (0-based): its health URL, and a way to kill it. */
  controllers: { id: string; healthUrl: string; kill(signal?: NodeJS.Signals): void }[];
}

export function createStack(o: StackOptions): Stack {
  const pepper = secret();
  const integrationKeys: ConnectorSecret[] = [{ kid: "ik-1", secret: secret(), status: "active" }];
  const front = `http://localhost:${o.frontPort}`;
  const env: NodeJS.ProcessEnv = {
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
    FLOWGATE_KEYS_INVITE: ring("inv"),
    FLOWGATE_ROOM_SECRET: secret(),
    FLOWGATE_HASH_PEPPER: pepper,
    // Stable across runs: rooms left in PostgreSQL by earlier runs keep decrypting their reveal keys.
    FLOWGATE_KEK: b64uEncode(createHash("sha256").update("flowgate-e2e-kek").digest()),
    FLOWGATE_KEK_ID: "kek-e2e",
    FRONT_PORT: String(o.frontPort),
    // 20xxx range: fronts use 18xxx and controllers 19xxx, so +1000 collided (safetynet).
    FRONT_METRICS_PORT: String(o.frontPort + 2000),
    FRONT_CORS_ORIGINS: (o.corsOrigins ?? []).join(","),
    FRONT_INTEGRATION_KEYS: JSON.stringify({ "tz-web": integrationKeys }),
    CONTROLLER_ID: "e2e-controller",
    CONTROLLER_PORT: String(o.controllerPort),
    CONTROLLER_LEASE_TTL_MS: "3000",
    ...o.extraEnv,
    ...o.env,
  };
  const procs: ChildProcess[] = [];
  // Never leave services running if the script is killed or crashes.
  // Processes run in their own group: `tsx` forks the real node process, so a SIGKILL drill must hit the group.
  const killGroup = (p: ChildProcess, signal: NodeJS.Signals) => {
    try {
      if (p.pid) process.kill(-p.pid, signal);
    } catch {
      // already gone
    }
  };
  process.on("exit", () => {
    for (const p of procs) killGroup(p, "SIGTERM");
  });
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => process.exit(130));
  const spawnTsx = (dir: string, entry: string, extra: NodeJS.ProcessEnv = {}) => {
    const p = spawn(resolve(ROOT, "node_modules/.bin/tsx"), [entry], {
      cwd: resolve(ROOT, dir),
      env: { ...env, ...extra },
      stdio: ["ignore", "inherit", "inherit"],
      detached: true,
    });
    procs.push(p);
    return p;
  };
  const n = o.controllers ?? 1;
  const controllers: Stack["controllers"] = [];
  const startController = (i: number) => {
    const id = n === 1 ? "e2e-controller" : `e2e-controller-${i + 1}`;
    const port = o.controllerPort + i;
    const p = spawnTsx("services/flow-controller", "src/main.ts", {
      CONTROLLER_ID: id,
      CONTROLLER_PORT: String(port),
    });
    controllers.push({
      id,
      healthUrl: `http://localhost:${port}/healthz`,
      kill: (signal = "SIGKILL") => {
        killGroup(p, signal);
      },
    });
  };
  return {
    front,
    env,
    pepper,
    integrationKeys,
    controllers,
    async start() {
      for (let i = 0; i < n; i++) startController(i);
      spawnTsx("services/front-api", "src/server.ts");
      for (let i = 0; ; i++) {
        const r = await fetch(`${front}/readyz`).catch(() => null);
        if (r?.ok) break;
        check(i < 60, "front-api did not become ready");
        await sleep(250);
      }
    },
    stop() {
      for (const p of procs) killGroup(p, "SIGTERM");
    },
  };
}

export interface E2eRoom {
  rid: string;
  t0: Date;
  /** Origin and path prefix visitors are sent to after the queue. */
  targetAllowlist: string[];
  displayNameEn?: string;
  displayNameAr?: string;
  powDiff?: number;
  tickMs?: number;
  outflowPerMin?: number;
  pollAfterSec?: number;
  burstSec?: number;
  /** Wave 7: does the room use the visitor's login? Default "none". */
  identityPolicy?: "none" | "optional" | "required";
}

/** Creates the tenant and a room in PostgreSQL and publishes it to Valkey. */
export async function createAndPublishRoom(pool: Pool, redis: Redis, r: E2eRoom): Promise<void> {
  await upsertTenant(pool, "tazkarti", "Tazkarti");
  await insertRoomIfAbsent(pool, {
    id: r.rid,
    tenantId: "tazkarti",
    displayNameEn: r.displayNameEn ?? "E2E final",
    displayNameAr: r.displayNameAr ?? "نهائي تجريبي",
    prequeueStartAt: new Date(Date.now() - 60_000),
    startAt: r.t0,
    outflowPerMin: r.outflowPerMin ?? 600,
    targetUrlAllowlist: r.targetAllowlist,
    pollAfterSec: r.pollAfterSec,
    createdBy: "e2e",
  });
  await pool.query(
    "UPDATE room SET pow_diff = $2, tick_ms = $3, bucket_burst_sec = $4, captcha_mode = 'off', identity_policy = $5 WHERE id = $1",
    [r.rid, r.powDiff ?? 4, r.tickMs ?? 500, r.burstSec ?? 10, r.identityPolicy ?? "none"],
  );
  await publishRoom(pool, redis, r.rid, "e2e");
}

/**
 * Archives a room and deletes its Valkey keys (review #127): the e2e scripts and tests call it on
 * exit so the shared dev database does not accumulate `published` rooms.
 */
export async function retireRoom(pool: Pool, redis: Redis, rid: string): Promise<void> {
  try {
    await pool.query("UPDATE room SET status = 'archived', updated_at = now() WHERE id = $1", [
      rid,
    ]);
    await deleteRoom(redis, rid);
  } catch {
    // best effort: hygiene must never mask the real result
  }
}

/**
 * Registers integration `tz-web` with a queue rule for `rid` and publishes its snapshot, so the
 * Front API accepts that integration's consume and cancel calls for the room (finding #37).
 */
export async function publishIntegrationFor(
  pool: Pool,
  stack: Stack,
  rid: string,
  queueBaseUrl: string,
  pathPrefix: string,
  /** Integration id; scripts that need their own read key use a private one (the Front API must know its HMAC keys). */
  iid = "tz-web",
): Promise<void> {
  await upsertTenant(pool, "tazkarti", "Tazkarti");
  await insertIntegrationIfAbsent(pool, {
    id: iid,
    tenantId: "tazkarti",
    name: "Tazkarti web",
    hmacKid: "ik-1",
    readKeyHash: createHash("sha256").update("e2e-read-key").digest("hex"),
    rules: [],
    queueBaseUrl,
    cookieDomain: null,
  });
  const rule: IntegrationRule = {
    name: "book",
    triggers: [
      {
        logic: "and",
        parts: [
          {
            validator: "path",
            operator: "starts-with",
            values: [pathPrefix],
            negate: false,
            ignoreCase: false,
          },
        ],
      },
    ],
    action: { type: "queue", rid },
  };
  const existing = await getIntegration(pool, iid);
  await setIntegrationRules(pool, iid, [...(existing?.rules ?? []), rule]);
  await pool.query("UPDATE integration SET queue_base_url = $2 WHERE id = $1", [iid, queueBaseUrl]);
  await publishIntegration(
    pool,
    iid,
    "e2e",
    parseKeyring(stack.env.FLOWGATE_KEYS_SNAPSHOT, "FLOWGATE_KEYS_SNAPSHOT"),
  );
}

/**
 * Builds the queue page against the stack's Front API and serves it with `vite preview` on `port`
 * (with the `/config.json` production nginx writes). Returns a stopper that kills the whole process group.
 */
export async function serveQueuePage(stack: Stack, port: number): Promise<{ stop(): void }> {
  execSync("pnpm --filter @flowgate/queue-page build", {
    cwd: ROOT,
    stdio: ["ignore", "ignore", "inherit"],
    env: { ...process.env, VITE_FRONT_API_URL: stack.front },
  });
  writeFileSync(
    resolve(ROOT, "apps/queue-page/dist/config.json"),
    JSON.stringify({ frontApiUrl: stack.front }),
  );
  const proc = spawn("pnpm", ["exec", "vite", "preview", "--port", String(port), "--strictPort"], {
    cwd: resolve(ROOT, "apps/queue-page"),
    stdio: "ignore",
    detached: true,
  });
  const stop = () => {
    // `pnpm exec` forks vite: kill the whole process group.
    try {
      if (proc.pid) process.kill(-proc.pid, "SIGTERM");
    } catch {
      // already gone
    }
  };
  process.on("exit", stop);
  for (let i = 0; ; i++) {
    const r = await fetch(`http://localhost:${port}`).catch(() => null);
    if (r?.ok) return { stop };
    check(i < 100, "vite preview did not start");
    await sleep(200);
  }
}
