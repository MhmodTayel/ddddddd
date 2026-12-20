import { type KekRing, loadKekRing } from "@flowgate/db";
import { b64uDecode } from "@flowgate/protocol";
import { type Keyring, parseKeyring } from "@flowgate/protocol/node";
import { parseRedisInstances, type RedisInstances } from "@flowgate/redis-pool";
import type { Kek } from "./roomSecrets.ts";

export interface ControllerConfig {
  controllerId: string;
  /** Valkey instances by name (`FLOWGATE_REDIS_INSTANCES`; `REDIS_URL` falls back to "default"). */
  redisInstances: RedisInstances;
  databaseUrl: string;
  port: number;
  leaseTtlMs: number;
  /** `REDIS_WAIT_REPLICAS`: applied to each instance a room runs on. */
  waitReplicas: number;
  stateKeyring: Keyring;
  /** KEK keyring for room secrets in PostgreSQL (`FLOWGATE_KEKS`, or legacy `FLOWGATE_KEK` + `FLOWGATE_KEK_ID`). */
  kek: KekRing;
  /** Queue page origin or template (`CONTROLLER_QUEUE_PAGE_URL`); `resumeUrl` = `<origin>/r/<rid>`, or the template with `{rid}` replaced. */
  queuePageUrl?: string;
  /** How long a room stays in `post` before its items are archived to PostgreSQL (default 10 min). */
  archiveAfterMs?: number;
  /** `backend_health` cache lifetime (≤ 5000, the default; only tests shrink it). */
  healthTtlMs?: number;
  /** Length of a stats "minute" (60000; only tests shrink it). */
  statsMinuteMs?: number;
  restoreSeqMargin: number;
  discoveryIntervalMs: number;
  configRefreshMs: number;
  checkpointIntervalMs: number;
  /**
   * Length of a safety-net "minute" in ms (`CONTROLLER_SAFETYNET_MINUTE_MS`, default 60000): the inflow
   * window and the unit of `deactivateAfterMin`. Only tests/e2e shrink it.
   */
  safetyNetMinuteMs?: number;
}

const int = (v: string | undefined, d: number): number => {
  if (v === undefined || v === "") return d;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new Error(`invalid integer: ${v}`);
  return n;
};

/** Fail-fast KEK parsing: the controller must not start without the key that protects reveal keys. */
export function loadKek(env: NodeJS.ProcessEnv): Kek {
  const errors: string[] = [];
  let key: Uint8Array = new Uint8Array(32);
  try {
    if (!env.FLOWGATE_KEK) throw new Error("not set");
    key = b64uDecode(env.FLOWGATE_KEK);
    if (key.length !== 32) throw new Error("must be 32 bytes (base64url)");
  } catch (e) {
    errors.push(`FLOWGATE_KEK: ${(e as Error).message}`);
  }
  const id = env.FLOWGATE_KEK_ID ?? "";
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(id)) {
    errors.push("FLOWGATE_KEK_ID: not set or invalid (1-64 chars of A-Za-z0-9_.-)");
  }
  if (errors.length > 0) {
    throw new Error(`Invalid flow-controller configuration:\n - ${errors.join("\n - ")}`);
  }
  return { key, id };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ControllerConfig {
  return {
    controllerId: env.CONTROLLER_ID ?? `controller-${process.pid}`,
    redisInstances: parseRedisInstances(env),
    databaseUrl: env.DATABASE_URL ?? "postgres://flowgate:flowgate@localhost:5432/flowgate",
    port: int(env.CONTROLLER_PORT, 9100),
    leaseTtlMs: int(env.CONTROLLER_LEASE_TTL_MS, 3000),
    waitReplicas: int(env.REDIS_WAIT_REPLICAS, 0),
    stateKeyring: parseKeyring(env.FLOWGATE_KEYS_STATE, "FLOWGATE_KEYS_STATE"),
    kek: loadKekRing(env),
    queuePageUrl: env.CONTROLLER_QUEUE_PAGE_URL ?? "http://localhost:5173",
    archiveAfterMs: int(env.CONTROLLER_ARCHIVE_AFTER_MS, 600_000),
    restoreSeqMargin: int(env.CONTROLLER_RESTORE_SEQ_MARGIN, 100_000),
    discoveryIntervalMs: 5000,
    configRefreshMs: 5000,
    checkpointIntervalMs: 1000,
    safetyNetMinuteMs: int(env.CONTROLLER_SAFETYNET_MINUTE_MS, 60_000),
  };
}
