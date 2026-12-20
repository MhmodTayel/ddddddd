import { type Keyring, parseKeyring } from "@flowgate/protocol/node";

export interface ControllerConfig {
  controllerId: string;
  redisUrl: string;
  databaseUrl: string;
  port: number;
  leaseTtlMs: number;
  waitReplicas: number;
  stateKeyring: Keyring;
  restoreSeqMargin: number;
  discoveryIntervalMs: number;
  configRefreshMs: number;
  checkpointIntervalMs: number;
}

const int = (v: string | undefined, d: number): number => {
  if (v === undefined || v === "") return d;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new Error(`invalid integer: ${v}`);
  return n;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ControllerConfig {
  return {
    controllerId: env.CONTROLLER_ID ?? `controller-${process.pid}`,
    redisUrl: env.REDIS_URL ?? "redis://localhost:6379",
    databaseUrl: env.DATABASE_URL ?? "postgres://flowgate:flowgate@localhost:5432/flowgate",
    port: int(env.CONTROLLER_PORT, 9100),
    leaseTtlMs: int(env.CONTROLLER_LEASE_TTL_MS, 3000),
    waitReplicas: int(env.REDIS_WAIT_REPLICAS, 0),
    stateKeyring: parseKeyring(env.FLOWGATE_KEYS_STATE, "FLOWGATE_KEYS_STATE"),
    restoreSeqMargin: int(env.CONTROLLER_RESTORE_SEQ_MARGIN, 100_000),
    discoveryIntervalMs: 5000,
    configRefreshMs: 5000,
    checkpointIntervalMs: 1000,
  };
}
