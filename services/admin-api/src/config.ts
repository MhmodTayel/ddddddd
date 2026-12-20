import type { AdminRole, AdminUser } from "@flowgate/protocol";
import { type Keyring, parseKeyring } from "@flowgate/protocol/node";
import { parseRedisInstances, type RedisInstances } from "@flowgate/redis-pool";

export const ADMIN_ROLES: readonly AdminRole[] = [
  "viewer",
  "operator",
  "room_editor",
  "layout_editor",
  "layout_publisher",
  "admin",
];

export interface AdminConfig {
  port: number;
  nodeEnv: string;
  authMode: "dev" | "oidc";
  devTokens: Record<string, AdminUser>;
  oidc: { issuer: string; audience: string; rolesClaim: string };
  corsOrigins: string[];
  databaseUrl: string;
  /** The "default" instance URL (REDIS_URL); kept for tests and tooling. Rooms use `redisInstances`. */
  redisUrl: string;
  /** Named Valkey instances rooms are pinned to (FLOWGATE_REDIS_INSTANCES). */
  redisInstances: RedisInstances;
  /** Fastify `trustProxy`: take the client IP (audit rows) from X-Forwarded-For. */
  trustProxy: boolean;
  /** Signs integration config snapshots (FLOWGATE_KEYS_SNAPSHOT); null = publishing disabled. */
  snapshotKeyring: Keyring | null;
  s3: {
    endpoint: string;
    region: string;
    bucket: string;
    accessKeyId: string;
    secretAccessKey: string;
  };
  assetsBaseUrl: string;
  allowedLinkHosts: string[];
  tenantId: string;
  /** Base delay of the background Redis push retry (doubles each attempt). */
  republishBaseMs: number;
  republishMaxAttempts: number;
}

const list = (v: string | undefined): string[] =>
  (v ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

export const filterRoles = (v: unknown): AdminRole[] =>
  Array.isArray(v) ? ADMIN_ROLES.filter((r) => v.includes(r)) : [];

function parseDevTokens(raw: string | undefined): Record<string, AdminUser> {
  if (!raw) return {};
  const parsed = JSON.parse(raw) as Record<
    string,
    { id: string; name?: string; email?: string | null; roles: unknown }
  >;
  const out: Record<string, AdminUser> = {};
  for (const [token, u] of Object.entries(parsed)) {
    out[token] = {
      id: u.id,
      name: u.name ?? u.id,
      email: u.email ?? null,
      roles: filterRoles(u.roles),
    };
  }
  return out;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AdminConfig {
  const nodeEnv = env.NODE_ENV ?? "development";
  const authMode = (env.ADMIN_AUTH_MODE ?? "dev") as "dev" | "oidc";
  if (authMode !== "dev" && authMode !== "oidc") throw new Error("ADMIN_AUTH_MODE: dev | oidc");
  if (authMode === "dev" && nodeEnv === "production")
    throw new Error("ADMIN_AUTH_MODE=dev is refused when NODE_ENV=production");
  if (authMode === "oidc" && !env.ADMIN_OIDC_ISSUER)
    throw new Error("ADMIN_OIDC_ISSUER is required for ADMIN_AUTH_MODE=oidc");
  const assetsBaseUrl = (
    env.ASSETS_PUBLIC_BASE_URL ?? "http://localhost:8333/flowgate-assets"
  ).replace(/\/$/, "");
  if (nodeEnv === "production" && !env.FLOWGATE_KEYS_SNAPSHOT)
    throw new Error("FLOWGATE_KEYS_SNAPSHOT is required when NODE_ENV=production");
  return {
    port: Number(env.ADMIN_PORT ?? 8090),
    nodeEnv,
    authMode,
    devTokens: authMode === "dev" ? parseDevTokens(env.ADMIN_DEV_TOKENS) : {},
    oidc: {
      issuer: (env.ADMIN_OIDC_ISSUER ?? "").replace(/\/$/, ""),
      audience: env.ADMIN_OIDC_AUDIENCE ?? "flowgate-admin",
      rolesClaim: env.ADMIN_OIDC_ROLES_CLAIM ?? "roles",
    },
    corsOrigins: list(env.ADMIN_CORS_ORIGINS),
    databaseUrl: env.DATABASE_URL ?? "postgres://flowgate:flowgate@localhost:5432/flowgate",
    redisUrl: env.REDIS_URL ?? "redis://localhost:6379",
    redisInstances: parseRedisInstances(env),
    trustProxy: (env.ADMIN_TRUST_PROXY ?? "true") !== "false",
    snapshotKeyring: env.FLOWGATE_KEYS_SNAPSHOT
      ? parseKeyring(env.FLOWGATE_KEYS_SNAPSHOT, "FLOWGATE_KEYS_SNAPSHOT")
      : null,
    s3: {
      endpoint: env.S3_ENDPOINT ?? "http://localhost:8333",
      region: env.S3_REGION ?? "us-east-1",
      bucket: env.S3_BUCKET ?? "flowgate-assets",
      accessKeyId: env.S3_ACCESS_KEY_ID ?? "dev",
      secretAccessKey: env.S3_SECRET_ACCESS_KEY ?? "dev",
    },
    assetsBaseUrl,
    allowedLinkHosts: list(env.ADMIN_ALLOWED_LINK_HOSTS),
    tenantId: env.ADMIN_TENANT_ID ?? "tazkarti",
    republishBaseMs: Number(env.ADMIN_REPUBLISH_BASE_MS ?? 1000),
    republishMaxAttempts: Number(env.ADMIN_REPUBLISH_MAX_ATTEMPTS ?? 8),
  };
}
