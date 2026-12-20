import { randomBytes, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { ringOf } from "@flowgate/db";
import type {
  DynamicOutflowConfig,
  NotifyConfig,
  RoomConfigSnapshot,
  SafetyNetConfig,
} from "@flowgate/protocol";
import { newKeyringEntry, parseKeyring } from "@flowgate/protocol/node";
import { RedisPool } from "@flowgate/redis-pool";
import { deleteRoom, registerScripts, roomKeys } from "@flowgate/redis-scripts";
import type { Redis } from "ioredis";
import pg from "pg";
import { pino } from "pino";
import { Controller } from "../src/controller.ts";

export const REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6379";
export const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://flowgate:flowgate@localhost:5432/flowgate";

export const keyring = parseKeyring(JSON.stringify([newKeyringEntry("st-test")]), "TEST");
export const testKek = { key: new Uint8Array(randomBytes(32)), id: "kek-test" };
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const newRid = () => `fc-${randomUUID().slice(0, 12)}`;

/** Logical DB 3 of the same Valkey plays the role of a second instance. */
export const SECOND_REDIS_URL = `${REDIS_URL.replace(/\/\d+$/, "")}/3`;

export function makeRedisPool(): RedisPool {
  return new RedisPool(
    new Map([
      ["default", { name: "default", endpoint: { url: REDIS_URL } }],
      ["second", { name: "second", endpoint: { url: SECOND_REDIS_URL } }],
    ]),
    { onConnect: registerScripts },
  );
}

export async function connectPg(): Promise<pg.Pool> {
  const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 8 });
  const dir = new URL("../../../packages/db/migrations/", import.meta.url);
  for (const f of readdirSync(dir)
    .filter((n) => n.endsWith(".sql"))
    .sort())
    await pool.query(readFileSync(new URL(f, dir), "utf8"));
  await pool.query(
    "INSERT INTO tenant (id, name) VALUES ('t-fc', 'flow-controller tests') ON CONFLICT DO NOTHING",
  );
  return pool;
}

export interface SeedOptions {
  rid?: string;
  /** Valkey instance the room is pinned to (`room.redis_instance`). */
  instance?: string;
  outflowPerMin?: number;
  tickMs?: number;
  startInMs?: number | null;
  validitySec?: number;
  /** Makes it a `safety_net` room (starts dormant, no schedule). */
  safetyNet?: SafetyNetConfig;
  dynamicOutflow?: DynamicOutflowConfig;
  notify?: NotifyConfig;
  /** `room.tazkarti_event_id` (wave 6). */
  tazkartiEventId?: string;
}

/** Inserts a published room in PostgreSQL and its config snapshot in Redis. */
/** Every room seeded by this process, with the Redis client it was seeded on (review #127). */
const seeded = new Map<string, Redis>();

export async function seedRoom(redis: Redis, pool: pg.Pool, o: SeedOptions = {}) {
  const rid = o.rid ?? newRid();
  seeded.set(rid, redis);
  const tickMs = o.tickMs ?? 250;
  const outflowPerMin = o.outflowPerMin ?? 600;
  await pool.query(
    `INSERT INTO room (id, tenant_id, display_name_en, display_name_ar, status, outflow_per_min, tick_ms, created_by, redis_instance)
     VALUES ($1,'t-fc','Test','اختبار','published',$2,$3,'test',$4)`,
    [rid, outflowPerMin, tickMs, o.instance ?? "default"],
  );
  if (o.tazkartiEventId) {
    await pool.query("UPDATE room SET tazkarti_event_id = $2 WHERE id = $1", [
      rid,
      o.tazkartiEventId,
    ]);
  }
  const cfg: RoomConfigSnapshot = {
    v: 1,
    rid,
    version: 1,
    enabled: true,
    mode: o.safetyNet ? "safety_net" : "scheduled",
    title: { en: "Test", ar: "اختبار" },
    venue: null,
    defaultLocale: "ar",
    prequeueStartAt: o.safetyNet ? null : new Date(Date.now() - 1000).toISOString(),
    startAt: o.startInMs == null ? null : new Date(Date.now() + o.startInMs).toISOString(),
    endAt: null,
    outflowPerMin,
    tickMs,
    bucketBurstSec: 10,
    queueNumberValiditySec: o.validitySec ?? 60,
    maxRedirects: 3,
    itemTtlSec: 3600,
    sessionValidityMin: 20,
    sessionMode: "f",
    singleUseAdmission: true,
    admissionTtlSec: 60,
    identityPolicy: "none",
    pow: { enabled: false, diff: 0 },
    captcha: { mode: "off", siteKey: null },
    targetAllowlist: ["https://tazkarti.example/"],
    afterRedirectUrl: null,
    showUsersAhead: true,
    usersAheadCap: null,
    pollAfterSec: 5,
    noShow: { enabled: true, alpha: 0.5, beta: 0.5 },
    layoutRef: null,
    message: { en: "hello", ar: "مرحبا" },
    safetyNet: o.safetyNet ?? null,
    accessRules: [],
    attestedPowDiff: null,
    access: "public",
    dynamicOutflow: o.dynamicOutflow ?? null,
    concurrencyCap: null,
    notify: o.notify ?? { enabled: false, leadSec: 0 },
    publishedAt: new Date().toISOString(),
  };
  await redis.set(roomKeys(rid).config, JSON.stringify(cfg));
  return { rid, cfg };
}

/** Cleans up every room this process seeded, even ones a test forgot to register (review #127). */
export async function cleanupSeeded(redis: Redis, pool: pg.Pool) {
  for (const rid of [...seeded.keys()]) await cleanupRoom(redis, pool, rid);
}

export async function cleanupRoom(redis: Redis, pool: pg.Pool, rid: string) {
  const own = seeded.get(rid);
  seeded.delete(rid);
  if (own && own !== redis) await deleteRoom(own, rid).catch(() => undefined);
  await deleteRoom(redis, rid);
  await pool.query("DELETE FROM room_checkpoint WHERE room_id=$1", [rid]);
  await pool.query("DELETE FROM room_checkpoint_latest WHERE room_id=$1", [rid]);
  await pool.query("DELETE FROM room_secret WHERE room_id=$1", [rid]);
  await pool.query("DELETE FROM room_stats_minute WHERE room_id=$1", [rid]);
  await pool.query("DELETE FROM queue_item_archive WHERE room_id=$1", [rid]);
  await pool.query("DELETE FROM queue_item_outcome WHERE room_id=$1", [rid]);
  await pool.query("DELETE FROM event_outbox WHERE payload->'data'->>'roomId' = $1", [rid]);
  await pool.query("DELETE FROM room_config_version WHERE room_id=$1", [rid]);
  await pool.query("DELETE FROM room WHERE id=$1", [rid]);
}

export function makeController(
  redisPool: RedisPool,
  pool: pg.Pool,
  controllerId: string,
  over: Partial<ConstructorParameters<typeof Controller>[0]> = {},
): Controller {
  return new Controller({
    controllerId,
    redisPool,
    pool,
    log: pino({ level: process.env.TEST_LOG ?? "silent" }),
    stateKeyring: keyring,
    kek: ringOf(testKek),
    leaseTtlMs: 1000,
    waitReplicas: 0,
    restoreSeqMargin: 1000,
    discoveryIntervalMs: 5000,
    configRefreshMs: 5000,
    checkpointIntervalMs: 200,
    ...over,
  });
}

export async function waitFor<T>(
  f: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  timeoutMs = 8000,
  everyMs = 50,
): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw new Error("waitFor timed out");
    await sleep(everyMs);
  }
}
