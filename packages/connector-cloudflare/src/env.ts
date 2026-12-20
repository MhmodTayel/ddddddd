import type { ConnectorMode, ConnectorOptions } from "@flowgate/connector-core";
import type { IntegrationConfigSnapshot } from "@flowgate/protocol";

/** Minimal structural types so the package needs neither `@cloudflare/workers-types` nor Node globals. */
export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}
export interface CacheLike {
  match(request: string): Promise<Response | undefined>;
  put(request: string, response: Response): Promise<void>;
}
export interface KVNamespaceLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

/**
 * Worker bindings. Plain variables (`vars`) and secrets are both strings. Secrets
 * (`FLOWGATE_CONFIG_READ_KEY`, `FLOWGATE_INTEGRATION_KEYS`, `FLOWGATE_PEPPER`) must be created
 * with `wrangler secret put` or Terraform `secret_text` bindings, never in `wrangler.toml`.
 */
export interface FlowGateEnv {
  /** Integration id, e.g. `tz-web`. Must equal `iid` in the signed snapshot. */
  FLOWGATE_INTEGRATION_ID: string;
  /** Front API base URL, e.g. `https://queue.tazkarti.com` (consume, cancel, try-pass, defaults below). */
  FLOWGATE_FRONT_API_URL: string;
  /** Bearer read key for `GET /v1/integrations/{iid}/config`. SECRET. */
  FLOWGATE_CONFIG_READ_KEY: string;
  /** Keyring JSON `[{"kid","secret"(base64url),"status":"active"|"next"|"retired"}]`. SECRET. */
  FLOWGATE_INTEGRATION_KEYS: string;
  /** Identity-hash pepper (same as the Front API). SECRET. */
  FLOWGATE_PEPPER: string;
  /** Default `{FRONT_API_URL}/.well-known/flowgate-jwks.json`. */
  FLOWGATE_JWKS_URL?: string;
  /** Default `{FRONT_API_URL}/v1/integrations/{iid}/config`. */
  FLOWGATE_CONFIG_URL?: string;
  /** JSON `[{"kid","x","fg_use":"admission"}]` pinned admission public keys (always trusted). `fg_use` (Review H13) is optional: without it on every key the set is legacy and accepted for all purposes, with a warning. */
  FLOWGATE_PINNED_JWKS?: string;
  /**
   * JSON `IntegrationConfigSnapshot` used until the first signed config is fetched. Without it
   * the Worker answers 503 (fail closed) until the first successful config fetch.
   */
  FLOWGATE_BOOTSTRAP_CONFIG?: string;
  /** `enforce` (default) or `shadow`. */
  FLOWGATE_CONNECTOR_MODE?: string;
  /** Config refresh interval, seconds (default 30). */
  FLOWGATE_CONFIG_REFRESH_SEC?: string;
  /** JWKS refresh interval, seconds (default 3600). */
  FLOWGATE_JWKS_REFRESH_SEC?: string;
  /** Front API timeout for consume/cancel, ms (default 800). */
  FLOWGATE_FRONT_API_TIMEOUT_MS?: string;
  /** Optional KV namespace: second last-known-good store (shared across colos). */
  FLOWGATE_KV?: KVNamespaceLike;
}

export interface ParsedEnv {
  options: Omit<ConnectorOptions, "fetch" | "crypto" | "logger" | "onEvent" | "onDecision">;
  hasBootstrap: boolean;
  mode: ConnectorMode;
  configRefreshMs: number;
  jwksRefreshMs: number;
  kv?: KVNamespaceLike;
}

const must = (env: Partial<FlowGateEnv>, name: keyof FlowGateEnv): string => {
  const v = env[name];
  if (typeof v !== "string" || v === "") throw new Error(`missing Worker binding ${name}`);
  return v;
};

function json<T>(name: string, raw: string): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new Error(`Worker binding ${name} is not valid JSON`);
  }
}

function posInt(name: string, raw: string | undefined, dflt: number): number {
  if (raw === undefined || raw === "") return dflt;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0)
    throw new Error(`Worker binding ${name} must be a positive integer`);
  return n;
}

/** Placeholder until the first signed config arrives (never matches any rule). */
const EMPTY_SNAPSHOT = (iid: string): IntegrationConfigSnapshot => ({
  v: 1,
  iid,
  version: 0,
  queueBaseUrl: "https://flowgate.invalid",
  rooms: {},
  rules: [],
  publishedAt: "1970-01-01T00:00:00Z",
});

/** `shadow` is the only value that relaxes failure handling; anything unparsable counts as enforce. */
export const isShadow = (env: Partial<FlowGateEnv>): boolean =>
  (env.FLOWGATE_CONNECTOR_MODE ?? "").trim().toLowerCase() === "shadow";

/** Throws on a missing or malformed binding (the Worker then fails closed). */
export function parseEnv(env: Partial<FlowGateEnv>): ParsedEnv {
  const iid = must(env, "FLOWGATE_INTEGRATION_ID");
  const front = must(env, "FLOWGATE_FRONT_API_URL").replace(/\/+$/, "");
  const keys = json<ConnectorOptions["integrationKeys"]>(
    "FLOWGATE_INTEGRATION_KEYS",
    must(env, "FLOWGATE_INTEGRATION_KEYS"),
  );
  if (!Array.isArray(keys) || !keys.some((k) => k?.status === "active")) {
    throw new Error('FLOWGATE_INTEGRATION_KEYS needs an entry with status "active"');
  }
  const bootstrap = env.FLOWGATE_BOOTSTRAP_CONFIG
    ? json<IntegrationConfigSnapshot>("FLOWGATE_BOOTSTRAP_CONFIG", env.FLOWGATE_BOOTSTRAP_CONFIG)
    : undefined;
  const pinned = env.FLOWGATE_PINNED_JWKS
    ? json<NonNullable<ConnectorOptions["pinnedJwks"]>>(
        "FLOWGATE_PINNED_JWKS",
        env.FLOWGATE_PINNED_JWKS,
      )
    : [];
  const mode: ConnectorMode = isShadow(env) ? "shadow" : "enforce";
  const modeRaw = (env.FLOWGATE_CONNECTOR_MODE ?? "").trim().toLowerCase();
  if (modeRaw !== "" && modeRaw !== "enforce" && modeRaw !== "shadow") {
    throw new Error(
      `FLOWGATE_CONNECTOR_MODE must be "enforce" or "shadow", got "${env.FLOWGATE_CONNECTOR_MODE}"`,
    );
  }
  return {
    options: {
      integrationId: iid,
      configUrl:
        env.FLOWGATE_CONFIG_URL ?? `${front}/v1/integrations/${encodeURIComponent(iid)}/config`,
      readKey: must(env, "FLOWGATE_CONFIG_READ_KEY"),
      jwksUrl: env.FLOWGATE_JWKS_URL ?? `${front}/.well-known/flowgate-jwks.json`,
      integrationKeys: keys,
      pepper: must(env, "FLOWGATE_PEPPER"),
      bootstrapConfig: bootstrap ?? EMPTY_SNAPSHOT(iid),
      frontApiBaseUrl: front,
      pinnedJwks: pinned,
      poll: false,
      mode,
      ...(env.FLOWGATE_FRONT_API_TIMEOUT_MS
        ? {
            frontApiTimeoutMs: posInt(
              "FLOWGATE_FRONT_API_TIMEOUT_MS",
              env.FLOWGATE_FRONT_API_TIMEOUT_MS,
              800,
            ),
          }
        : {}),
    },
    hasBootstrap: bootstrap !== undefined,
    mode,
    configRefreshMs:
      posInt("FLOWGATE_CONFIG_REFRESH_SEC", env.FLOWGATE_CONFIG_REFRESH_SEC, 30) * 1000,
    jwksRefreshMs: posInt("FLOWGATE_JWKS_REFRESH_SEC", env.FLOWGATE_JWKS_REFRESH_SEC, 3600) * 1000,
    ...(env.FLOWGATE_KV ? { kv: env.FLOWGATE_KV } : {}),
  };
}
