import { b64uDecode } from "@flowgate/protocol";
import { type ConnectorSecret, type Keyring, parseKeyring } from "@flowgate/protocol/node";
import { parseRedisInstances, type RedisInstances } from "@flowgate/redis-pool";

export interface FrontConfig {
  port: number;
  publicBaseUrl: string;
  /** Cloudflare in front: the client IP comes from `cf-connecting-ip`. */
  trustProxy: boolean;
  corsOrigins: string[];
  /** Valkey instances by name (`FLOWGATE_REDIS_INSTANCES`; `REDIS_URL` falls back to one "default"). */
  redisInstances: RedisInstances;
  /** Port of the separate Prometheus listener (never exposed through the ingress). */
  metricsPort: number;
  databaseUrl: string;
  keyrings: {
    ticket: Keyring;
    admission: Keyring;
    state: Keyring;
    challenge: Keyring;
    snapshot: Keyring;
  };
  /** Invite (presale) token keyring, verify-only here (admin-api signs). Null = invite tokens are refused. */
  inviteKeyring: Keyring | null;
  /** Per-pod cap on concurrent data-plane Redis script calls per instance (`FRONT_REDIS_MAX_INFLIGHT`). */
  redisMaxInflight: number;
  /** HMAC secret for deterministic qids. */
  roomSecret: Uint8Array;
  /** Pepper for idh / iph hashing. */
  hashPepper: Uint8Array;
  integrationKeys: Map<string, ConnectorSecret[]>;
  jwksUrl: string | null;
  /** Required `iss` of the Tazkarti bearer JWT (`TAZKARTI_JWT_ISSUER`); required in production with a JWKS URL. */
  jwtIssuer: string | null;
  /** Required `aud` (string or array member) of the bearer JWT (`TAZKARTI_JWT_AUDIENCE`). */
  jwtAudience: string | null;
  turnstileSecret: string | null;
  /** Behaviour when the Turnstile verifier errors or times out (`FRONT_CAPTCHA_FAIL_POLICY`). */
  captchaFailPolicy: "closed" | "open";
  /** Turnstile siteverify timeout in ms (`FRONT_CAPTCHA_TIMEOUT_MS`). */
  captchaTimeoutMs: number;
  /** Lower-case request header carrying the client ASN from the edge (`FRONT_ASN_HEADER`), or null. */
  asnHeader: string | null;
  /** Dev mode allows `http://localhost` targets and the fake CAPTCHA verifier. */
  dev: boolean;
}

type Env = Record<string, string | undefined>;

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

function keyring(env: Env, name: string, errors: string[]): Keyring {
  try {
    return parseKeyring(env[name], name);
  } catch (e) {
    errors.push((e as Error).message);
    return undefined as never;
  }
}

function parseIntegrationKeys(raw: string | undefined, errors: string[]) {
  const out = new Map<string, ConnectorSecret[]>();
  if (!raw) return out;
  try {
    const obj = JSON.parse(raw) as Record<string, ConnectorSecret[]>;
    for (const [iid, list] of Object.entries(obj)) {
      if (!Array.isArray(list)) throw new Error(`${iid} must be an array`);
      for (const s of list) {
        if (typeof s.kid !== "string" || typeof s.secret !== "string") {
          throw new Error(`${iid}: each entry needs kid and secret`);
        }
        b64uDecode(s.secret);
      }
      out.set(iid, list);
    }
  } catch (e) {
    errors.push(`FRONT_INTEGRATION_KEYS: ${(e as Error).message}`);
  }
  return out;
}

/** One JWKS namespace serves all purposes, so a kid may appear in only one keyring (finding #36). */
function rejectSharedKids(rings: Record<string, Keyring | null>, errors: string[]): void {
  const owner = new Map<string, string>();
  for (const [purpose, ring] of Object.entries(rings)) {
    for (const kid of ring?.verify.keys() ?? []) {
      const first = owner.get(kid);
      if (first) errors.push(`kid "${kid}" appears in both ${first} and ${purpose} keyrings`);
      else owner.set(kid, purpose);
    }
  }
}

const bool = (v: string | undefined) => v === "true" || v === "1";

/** Parses the environment. Throws one error listing every problem (fail fast). */
export function loadConfig(env: Env = process.env): FrontConfig {
  const errors: string[] = [];
  const port = Number(env.FRONT_PORT ?? "8080");
  if (!Number.isInteger(port) || port < 1 || port > 65535) errors.push("FRONT_PORT is invalid");
  const publicBaseUrl = (env.FRONT_PUBLIC_BASE_URL ?? `http://localhost:${port}`).replace(
    /\/+$/,
    "",
  );
  try {
    new URL(publicBaseUrl);
  } catch {
    errors.push("FRONT_PUBLIC_BASE_URL is not a URL");
  }
  const cfg: FrontConfig = {
    port,
    publicBaseUrl,
    trustProxy: bool(env.FRONT_TRUST_PROXY),
    corsOrigins: (env.FRONT_CORS_ORIGINS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    redisInstances: new Map(),
    metricsPort: Number(env.FRONT_METRICS_PORT ?? "9101"),
    databaseUrl: env.DATABASE_URL ?? "",
    keyrings: {
      ticket: keyring(env, "FLOWGATE_KEYS_TICKET", errors),
      admission: keyring(env, "FLOWGATE_KEYS_ADMISSION", errors),
      state: keyring(env, "FLOWGATE_KEYS_STATE", errors),
      challenge: keyring(env, "FLOWGATE_KEYS_CHALLENGE", errors),
      snapshot: keyring(env, "FLOWGATE_KEYS_SNAPSHOT", errors),
    },
    inviteKeyring: env.FLOWGATE_KEYS_INVITE ? keyring(env, "FLOWGATE_KEYS_INVITE", errors) : null,
    redisMaxInflight: Number(env.FRONT_REDIS_MAX_INFLIGHT ?? "2000"),
    roomSecret: secret32(env, "FLOWGATE_ROOM_SECRET", errors),
    hashPepper: secret32(env, "FLOWGATE_HASH_PEPPER", errors),
    integrationKeys: parseIntegrationKeys(env.FRONT_INTEGRATION_KEYS, errors),
    jwksUrl: env.TAZKARTI_JWKS_URL || null,
    jwtIssuer: env.TAZKARTI_JWT_ISSUER?.trim() || null,
    jwtAudience: env.TAZKARTI_JWT_AUDIENCE?.trim() || null,
    turnstileSecret: env.FRONT_TURNSTILE_SECRET || null,
    captchaFailPolicy: env.FRONT_CAPTCHA_FAIL_POLICY === "open" ? "open" : "closed",
    captchaTimeoutMs: Number(env.FRONT_CAPTCHA_TIMEOUT_MS ?? "3000"),
    asnHeader: env.FRONT_ASN_HEADER?.trim().toLowerCase() || null,
    dev: env.NODE_ENV !== "production",
  };
  if (!Number.isInteger(cfg.metricsPort) || cfg.metricsPort < 1 || cfg.metricsPort > 65535)
    errors.push("FRONT_METRICS_PORT is invalid");
  if (cfg.metricsPort === port) errors.push("FRONT_METRICS_PORT must differ from FRONT_PORT");
  try {
    cfg.redisInstances = parseRedisInstances(env as NodeJS.ProcessEnv);
  } catch (e) {
    errors.push((e as Error).message);
  }
  if (!cfg.databaseUrl) errors.push("DATABASE_URL is not set");
  if (cfg.jwksUrl) {
    try {
      new URL(cfg.jwksUrl);
    } catch {
      errors.push("TAZKARTI_JWKS_URL is not a URL");
    }
  }
  if (cfg.jwksUrl && !cfg.dev) {
    if (!cfg.jwtIssuer)
      errors.push("TAZKARTI_JWT_ISSUER is required when TAZKARTI_JWKS_URL is set in production");
    if (!cfg.jwtAudience)
      errors.push("TAZKARTI_JWT_AUDIENCE is required when TAZKARTI_JWKS_URL is set in production");
  }
  if (env.FRONT_CAPTCHA_FAIL_POLICY && !["closed", "open"].includes(env.FRONT_CAPTCHA_FAIL_POLICY))
    errors.push("FRONT_CAPTCHA_FAIL_POLICY must be closed | open");
  if (
    !Number.isInteger(cfg.captchaTimeoutMs) ||
    cfg.captchaTimeoutMs < 200 ||
    cfg.captchaTimeoutMs > 30000
  )
    errors.push("FRONT_CAPTCHA_TIMEOUT_MS must be an integer in 200..30000");
  if (cfg.asnHeader && !/^[a-z0-9-]+$/.test(cfg.asnHeader))
    errors.push("FRONT_ASN_HEADER must be a header name");
  if (!Number.isInteger(cfg.redisMaxInflight) || cfg.redisMaxInflight < 1)
    errors.push("FRONT_REDIS_MAX_INFLIGHT must be a positive integer");
  rejectSharedKids({ ...cfg.keyrings, invite: cfg.inviteKeyring }, errors);
  if (errors.length > 0)
    throw new Error(`Invalid front-api configuration:\n - ${errors.join("\n - ")}`);
  return cfg;
}
