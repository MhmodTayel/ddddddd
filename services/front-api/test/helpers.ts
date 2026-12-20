import { randomBytes, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import {
  b64uEncode,
  type RoomConfigSnapshot,
  type RoomStateDoc,
  solvePow,
} from "@flowgate/protocol";
import { newKeyringEntry, signState } from "@flowgate/protocol/node";
import { type RedisInstances, RedisPool } from "@flowgate/redis-pool";
import {
  acquireLease,
  cancel,
  consume,
  createRoom,
  deleteRoom,
  enqueue,
  redeem,
  registerScripts,
  roomKeys,
  tick,
  ticketStatus,
} from "@flowgate/redis-scripts";
import type { FastifyInstance } from "fastify";
import type { Redis } from "ioredis";
import pg from "pg";
import { type AppDeps, buildApp } from "../src/app.ts";
import { FakeCaptchaVerifier } from "../src/captcha.ts";
import { type FrontConfig, loadConfig } from "../src/config.ts";
import type { IdentityVerifier } from "../src/identity.ts";
import { type InstanceDirectory, RedisRouter, StaticDirectory } from "../src/redisRouter.ts";

export const REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6379";
export const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://flowgate:flowgate@localhost:5432/flowgate";

/** A second logical Valkey DB that plays the role of another instance. */
export const SECOND_REDIS_URL = `${REDIS_URL.replace(/\/\d+$/, "")}/3`;

export const TARGET = "https://tazkarti.example/book/event-1?x=1";
export const IID = `it-${randomUUID().slice(0, 8)}`;
export const IK_SECRET = b64uEncode(randomBytes(32));

export function makeConfig(over: Record<string, string> = {}): FrontConfig {
  const ring = (kid: string) => JSON.stringify([newKeyringEntry(kid)]);
  return loadConfig({
    NODE_ENV: "test",
    FRONT_PUBLIC_BASE_URL: "http://front.test",
    FRONT_TRUST_PROXY: "true",
    FRONT_CORS_ORIGINS: "https://queue.example",
    DATABASE_URL,
    FLOWGATE_KEYS_TICKET: ring("tk-1"),
    FLOWGATE_KEYS_ADMISSION: ring("ak-1"),
    FLOWGATE_KEYS_STATE: ring("sk-1"),
    FLOWGATE_KEYS_CHALLENGE: ring("ck-1"),
    FLOWGATE_KEYS_SNAPSHOT: ring("nk-1"),
    FLOWGATE_KEYS_INVITE: ring("ik-inv-1"),
    FLOWGATE_ROOM_SECRET: b64uEncode(randomBytes(32)),
    FLOWGATE_HASH_PEPPER: b64uEncode(randomBytes(32)),
    FRONT_INTEGRATION_KEYS: JSON.stringify({
      [IID]: [{ kid: "ik1", secret: IK_SECRET, status: "active" }],
    }),
    ...over,
  });
}

export function roomConfig(
  rid: string,
  over: Partial<RoomConfigSnapshot> = {},
): RoomConfigSnapshot {
  return {
    v: 1,
    rid,
    version: 1,
    enabled: true,
    mode: "scheduled",
    title: { en: "Derby", ar: "ديربي" },
    venue: null,
    defaultLocale: "ar",
    prequeueStartAt: null,
    startAt: null,
    endAt: null,
    outflowPerMin: 600,
    tickMs: 1000,
    bucketBurstSec: 10,
    queueNumberValiditySec: 600,
    maxRedirects: 3,
    itemTtlSec: 3600,
    sessionValidityMin: 20,
    sessionMode: "f",
    singleUseAdmission: true,
    admissionTtlSec: 120,
    identityPolicy: "none",
    pow: { enabled: true, diff: 2 },
    captcha: { mode: "off", siteKey: null },
    targetAllowlist: ["https://tazkarti.example/book/"],
    afterRedirectUrl: null,
    usersAheadCap: null,
    pollAfterSec: 15,
    noShow: { enabled: false, alpha: 0.5, beta: 0.5 },
    layoutRef: null,
    message: null,
    showUsersAhead: true,
    safetyNet: null,
    accessRules: [],
    attestedPowDiff: null,
    access: "public",
    dynamicOutflow: null,
    concurrencyCap: null,
    notify: { enabled: false, leadSec: 0 },
    publishedAt: new Date().toISOString(),
    ...over,
  };
}

export interface Env {
  app: FastifyInstance;
  /** Connection to the "default" instance. */
  redis: Redis;
  /** Connection to the "second" instance (only opened on demand). */
  redis2: Redis;
  redisPool: RedisPool;
  router: RedisRouter;
  pool: pg.Pool;
  config: FrontConfig;
  clock: { now: number };
  commands: string[];
  close(): Promise<void>;
}

export async function setupEnv(
  opts: {
    config?: FrontConfig;
    identity?: IdentityVerifier | null;
    deps?: Partial<AppDeps>;
    directory?: InstanceDirectory;
    /** Extra named instances (e.g. an unreachable one). */
    extraInstances?: RedisInstances;
  } = {},
): Promise<Env> {
  const instances: RedisInstances = new Map([
    ["default", { name: "default", endpoint: { url: REDIS_URL } }],
    ["second", { name: "second", endpoint: { url: SECOND_REDIS_URL } }],
    ...(opts.extraInstances ?? []),
  ]);
  const redisPool = new RedisPool(instances, { onConnect: registerScripts });
  const redis = redisPool.get("default");
  const router = new RedisRouter(redisPool, opts.directory ?? new StaticDirectory());
  const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 4 });
  await migrate(pool);
  await warmScripts(redis);
  // Count every command sent on the app's Redis connection.
  const commands: string[] = [];
  const raw = redis as unknown as {
    sendCommand: (c: { name: string }, ...r: unknown[]) => unknown;
  };
  const orig = raw.sendCommand.bind(redis);
  raw.sendCommand = (c, ...rest) => {
    commands.push(c.name);
    return orig(c, ...rest);
  };
  const config = opts.config ?? makeConfig();
  const clock = { now: Date.now() };
  const app = await buildApp({
    router,
    pg: pool,
    config,
    clock: () => clock.now,
    captcha: new FakeCaptchaVerifier(),
    identity: opts.identity ?? null,
    logger: false,
    subscribeConfig: false,
    outboxIntervalMs: 50,
    ...opts.deps,
  });
  return {
    app,
    redis,
    get redis2() {
      return redisPool.get("second");
    },
    redisPool,
    router,
    pool,
    config,
    clock,
    commands,
    async close() {
      await app.close();
      await redisPool.quit();
      await pool.end();
    },
  };
}

async function migrate(pool: pg.Pool): Promise<void> {
  const dir = new URL("../../../packages/db/migrations/", import.meta.url);
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock(727274)");
    for (const f of readdirSync(dir)
      .filter((n) => n.endsWith(".sql"))
      .sort()) {
      await client.query(readFileSync(new URL(f, dir), "utf8"));
    }
  } finally {
    await client.query("SELECT pg_advisory_unlock(727274)").catch(() => {});
    client.release();
  }
}

/** Triggers the one-time EVALSHA→EVAL script load so command counting is exact. */
async function warmScripts(redis: Redis): Promise<void> {
  const rid = "warmup-none";
  await enqueue(redis, { rid, qid: "x", kRand: 1, tgt: "x", itemTtlMs: 1000 });
  await redeem(redis, { rid, qid: "x", validityMs: 1, maxRedirects: 1 });
  await cancel(redis, { rid, qid: "x", reason: "cancelled" });
  await consume(redis, { rid, jti: "x", ttlMs: 1000 });
  await ticketStatus(redis, { rid, qid: "x", validityMs: 1 });
}

export interface Seeded {
  rid: string;
  cid: string;
  epoch: number;
  reveal: string;
  cfg: RoomConfigSnapshot;
}

/** createRoom + lease + config + reveal key. */
export async function seedRoom(
  env: Env,
  over: Partial<RoomConfigSnapshot> = {},
  phase: "pre" | "queue" | "idle" | "dormant" = "pre",
  on: Redis = env.redis,
): Promise<Seeded> {
  const rid = `t-${randomUUID().slice(0, 12)}`;
  const k = roomKeys(rid);
  const reveal = b64uEncode(randomBytes(32));
  const cfg = roomConfig(rid, over);
  await createRoom(on, rid, { phase, bucket: { tokens: 100, cap: 100, ratePerMs: 0.01 } });
  const l = await acquireLease(on, { rid, controllerId: "ctl", epoch: 1, ttlMs: 120_000 });
  if (!l.ok) throw new Error("lease");
  await on.set(k.config, JSON.stringify(cfg));
  await on.set(k.reveal, reveal);
  return { rid, cid: "ctl", epoch: 1, reveal, cfg };
}

export async function ctlTick(
  env: Env,
  s: Seeded,
  o: { cmd?: "queue" | "pause" | "resume" | "post"; advanceN?: number } = {},
  on: Redis = env.redis,
) {
  const r = await tick(on, {
    rid: s.rid,
    controllerId: s.cid,
    epoch: s.epoch,
    advanceN: o.advanceN ?? 0,
    refillTokens: 0,
    bucketCap: 100,
    ratePerMs: 0.01,
    phaseCmd: o.cmd ?? "",
    maxLogEntries: 100,
  });
  if (!r.ok) throw new Error(`tick failed: ${r.code}`);
  return r;
}

/** Signs a RoomStateDoc with the state key and stores it as statejws (what the controller does). */
export async function publishState(
  env: Env,
  s: Seeded,
  over: Partial<RoomStateDoc> = {},
  on: Redis = env.redis,
) {
  const doc: RoomStateDoc = {
    v: 1,
    rid: s.rid,
    phase: "queue",
    startsAt: null,
    theta: 0,
    revealKey: s.reveal,
    cohortN: 0,
    admittedCohort: 0,
    admittedSeq: 0,
    rateTargetPerMin: 600,
    rateObservedPerMin: 0,
    usersAheadCap: null,
    pollAfterSec: 15,
    message: null,
    layoutRef: null,
    issuedAt: env.clock.now,
    ...over,
  };
  const jws = signState(doc, env.config.keyrings.state.active);
  await on.set(roomKeys(s.rid).stateJws, jws, "PX", 60_000);
  return { doc, jws };
}

export async function cleanupRoom(env: Env, rid: string, on: Redis = env.redis) {
  await deleteRoom(on, rid);
}

export const CF = (ip: string) => ({ "cf-connecting-ip": ip });

/** challenge → solve → enqueue. */
export async function doEnqueue(
  env: Env,
  rid: string,
  o: {
    ip?: string;
    target?: string;
    headers?: Record<string, string>;
    captchaToken?: string;
    idempotencyKey?: string;
    invite?: { code?: string; token?: string };
    notify?: boolean;
  } = {},
) {
  const headers = { ...CF(o.ip ?? "203.0.113.7"), ...o.headers };
  const ch = await env.app.inject({ method: "POST", url: `/v1/rooms/${rid}/challenge`, headers });
  if (ch.statusCode !== 200) throw new Error(`challenge ${ch.statusCode} ${ch.body}`);
  const { challenge } = ch.json<{ challenge: string }>();
  const claims = JSON.parse(Buffer.from(challenge.split(".")[1] as string, "base64url").toString());
  const solution = solvePow(claims.nonce, claims.diff);
  const idempotencyKey = o.idempotencyKey ?? randomUUID();
  const res = await env.app.inject({
    method: "POST",
    url: `/v1/rooms/${rid}/enqueue`,
    headers,
    payload: {
      challenge,
      solution,
      target: o.target ?? TARGET,
      idempotencyKey,
      ...(o.captchaToken ? { captchaToken: o.captchaToken } : {}),
      ...(o.invite ? { invite: o.invite } : {}),
      ...(o.notify !== undefined ? { notify: o.notify } : {}),
    },
  });
  return { res, challenge, solution, headers, idempotencyKey };
}
