/**
 * Valkey instance configuration (ARCHITECT-OWNED; doc 30 §3, doc 60 §1, review #51/#58/#59).
 *
 * Every room is pinned to one named instance (`room.redis_instance`, default "default"). An instance
 * is either a direct URL (local dev) or a Sentinel-monitored primary (production). Passwords never
 * live in the JSON: they come from `FLOWGATE_REDIS_PASSWORD_<NAME>` (NAME upper-cased, `-` → `_`),
 * falling back to `FLOWGATE_REDIS_PASSWORD`.
 *
 * Env:
 *   FLOWGATE_REDIS_INSTANCES  JSON object, e.g.
 *     {"default":{"sentinels":[{"host":"valkey-a-sentinel","port":26379}],"name":"room-a"},
 *      "mega-1":{"sentinels":[{"host":"valkey-m1-sentinel","port":26379}],"name":"mega-1"}}
 *   REDIS_URL                 used only when FLOWGATE_REDIS_INSTANCES is unset → {"default":{url}}
 */

export interface SentinelAddress {
  host: string;
  port: number;
}

export type RedisEndpoint =
  | { url: string }
  | {
      sentinels: SentinelAddress[];
      /** Sentinel master group name. */
      name: string;
      db?: number;
      tls?: boolean;
    };

export interface RedisInstance {
  name: string;
  endpoint: RedisEndpoint;
  password?: string;
}

export type RedisInstances = ReadonlyMap<string, RedisInstance>;

export const DEFAULT_INSTANCE = "default";
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

export class RedisConfigError extends Error {
  constructor(public readonly problems: string[]) {
    super(`invalid Redis instance configuration: ${problems.join("; ")}`);
    this.name = "RedisConfigError";
  }
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function parseEndpoint(name: string, v: unknown, problems: string[]): RedisEndpoint | null {
  if (!isObj(v)) {
    problems.push(`${name}: must be an object`);
    return null;
  }
  if (typeof v.url === "string") {
    if (!/^rediss?:\/\//.test(v.url))
      problems.push(`${name}: url must start with redis:// or rediss://`);
    return { url: v.url };
  }
  const { sentinels, name: group, db, tls } = v;
  if (!Array.isArray(sentinels) || sentinels.length === 0) {
    problems.push(`${name}: needs "url" or a non-empty "sentinels" list`);
    return null;
  }
  const list: SentinelAddress[] = [];
  for (const [i, s] of sentinels.entries()) {
    if (!isObj(s) || typeof s.host !== "string" || !Number.isInteger(s.port)) {
      problems.push(`${name}: sentinels[${i}] needs host (string) and port (integer)`);
      continue;
    }
    list.push({ host: s.host, port: s.port as number });
  }
  if (typeof group !== "string" || group === "")
    problems.push(`${name}: sentinel "name" is required`);
  if (db !== undefined && !(Number.isInteger(db) && (db as number) >= 0))
    problems.push(`${name}: db must be a non-negative integer`);
  if (tls !== undefined && typeof tls !== "boolean") problems.push(`${name}: tls must be boolean`);
  return {
    sentinels: list,
    name: String(group),
    ...(db !== undefined ? { db: db as number } : {}),
    ...(tls !== undefined ? { tls: tls as boolean } : {}),
  };
}

const passwordEnv = (name: string) =>
  `FLOWGATE_REDIS_PASSWORD_${name.toUpperCase().replace(/-/g, "_")}`;

/** Parses the instance map from env. Throws `RedisConfigError` listing every problem. */
export function parseRedisInstances(env: NodeJS.ProcessEnv): RedisInstances {
  const problems: string[] = [];
  const out = new Map<string, RedisInstance>();
  const raw = env.FLOWGATE_REDIS_INSTANCES;
  let obj: Record<string, unknown>;
  if (raw === undefined || raw.trim() === "") {
    obj = { [DEFAULT_INSTANCE]: { url: env.REDIS_URL ?? "redis://localhost:6379" } };
  } else {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new RedisConfigError(["FLOWGATE_REDIS_INSTANCES is not valid JSON"]);
    }
    if (!isObj(parsed))
      throw new RedisConfigError(["FLOWGATE_REDIS_INSTANCES must be a JSON object"]);
    obj = parsed;
  }
  for (const [name, v] of Object.entries(obj)) {
    if (!NAME_RE.test(name)) problems.push(`${name}: instance names are lowercase [a-z0-9-]`);
    const endpoint = parseEndpoint(name, v, problems);
    if (!endpoint) continue;
    const password = env[passwordEnv(name)] ?? env.FLOWGATE_REDIS_PASSWORD;
    out.set(name, { name, endpoint, ...(password ? { password } : {}) });
  }
  if (!out.has(DEFAULT_INSTANCE) && problems.length === 0)
    problems.push(`an instance named "${DEFAULT_INSTANCE}" is required`);
  if (problems.length > 0) throw new RedisConfigError(problems);
  return out;
}
