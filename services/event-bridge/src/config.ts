import { b64uDecode } from "@flowgate/protocol";
import { parseRedisInstances, type RedisInstances } from "@flowgate/redis-pool";

export const TAZKARTI_EXCHANGE = "tazkarti";
export const FLOWGATE_EXCHANGE = "flowgate";
export const DLX_EXCHANGE = "flowgate.dlx";
export const DEFAULT_QUEUE = "flowgate.event-bridge";
export const DEAD_QUEUE = "flowgate.event-bridge.dead";
/** After this many redeliveries the broker dead-letters the message (quorum `x-delivery-limit`). */
export const DELIVERY_LIMIT = 5;

export interface BridgeConfig {
  amqpUrl: string;
  databaseUrl: string;
  redisInstances: RedisInstances;
  /** Same secret as the Front API: deterministic qid = HMAC(roomSecret, rid ‖ idh). */
  roomSecret: Uint8Array;
  /** Same pepper as the Front API: idh = HMAC(pepper, userId)[0..16]. */
  hashPepper: Uint8Array;
  port: number;
  queue: string;
  prefetch: number;
  /** Messages processed at the same time (each holds one PostgreSQL connection). */
  concurrency: number;
  outboxPollMs: number;
  outboxBatch: number;
}

type Env = NodeJS.ProcessEnv;

const int = (v: string | undefined, d: number, min = 0): number => {
  if (v === undefined || v === "") return d;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min) throw new Error(`invalid integer: ${v}`);
  return n;
};

function secret32(env: Env, name: string, errors: string[]): Uint8Array {
  try {
    const v = env[name];
    if (!v) throw new Error("not set");
    const b = b64uDecode(v);
    if (b.length !== 32) throw new Error("must be 32 bytes (base64url)");
    return b;
  } catch (e) {
    errors.push(`${name}: ${(e as Error).message}`);
    return new Uint8Array(32);
  }
}

/** Fail-fast: the bridge must not start with a wrong secret (it would complete the wrong qids). */
export function loadConfig(env: Env = process.env): BridgeConfig {
  const errors: string[] = [];
  const roomSecret = secret32(env, "FLOWGATE_ROOM_SECRET", errors);
  const hashPepper = secret32(env, "FLOWGATE_HASH_PEPPER", errors);
  if (errors.length > 0) {
    throw new Error(`Invalid event-bridge configuration:\n - ${errors.join("\n - ")}`);
  }
  return {
    amqpUrl: env.AMQP_URL ?? "amqp://localhost:5672",
    databaseUrl: env.DATABASE_URL ?? "postgres://flowgate:flowgate@localhost:5432/flowgate",
    redisInstances: parseRedisInstances(env),
    roomSecret,
    hashPepper,
    port: int(env.EVENT_BRIDGE_PORT, 9102),
    queue: env.EVENT_BRIDGE_QUEUE ?? DEFAULT_QUEUE,
    prefetch: int(env.EVENT_BRIDGE_PREFETCH, 50, 1),
    concurrency: int(env.EVENT_BRIDGE_CONCURRENCY, 8, 1),
    outboxPollMs: int(env.EVENT_BRIDGE_OUTBOX_POLL_MS, 500, 50),
    outboxBatch: int(env.EVENT_BRIDGE_OUTBOX_BATCH, 500, 1),
  };
}
