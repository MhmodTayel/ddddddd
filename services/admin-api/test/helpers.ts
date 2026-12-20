import { randomBytes } from "node:crypto";
import { newKeyringEntry } from "@flowgate/protocol/node";
import { deleteRoom } from "@flowgate/redis-scripts";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { Redis } from "ioredis";
import pg from "pg";
import { pino } from "pino";
import { buildApp } from "../src/app.ts";
import { type AdminConfig, loadConfig } from "../src/config.ts";

export const uid = (p: string) => `${p}-${randomBytes(4).toString("hex")}`;

export const TOKENS = {
  viewer: { id: "vera", roles: ["viewer"] },
  operator: { id: "omar", roles: ["operator"] },
  roomEditor: { id: "rana", roles: ["room_editor"] },
  layoutEditor: { id: "lena", roles: ["layout_editor"] },
  publisher: { id: "pablo", roles: ["layout_publisher"] },
  publisher2: { id: "paula", roles: ["layout_publisher"] },
  admin: { id: "adam", roles: ["admin"] },
} as const;
export type Who = keyof typeof TOKENS;

export function testConfig(over: Partial<NodeJS.ProcessEnv> = {}): AdminConfig {
  const devTokens = Object.fromEntries(Object.entries(TOKENS).map(([k, u]) => [`tok-${k}`, u]));
  return loadConfig({
    ADMIN_AUTH_MODE: "dev",
    ADMIN_DEV_TOKENS: JSON.stringify(devTokens),
    ADMIN_TENANT_ID: uid("ten"),
    ADMIN_ALLOWED_LINK_HOSTS: "tazkarti.com",
    ADMIN_CORS_ORIGINS: "http://localhost:5174",
    S3_BUCKET: "flowgate-assets-test",
    ASSETS_PUBLIC_BASE_URL: "http://localhost:8333/flowgate-assets-test",
    ADMIN_REPUBLISH_BASE_MS: "20",
    FLOWGATE_KEYS_SNAPSHOT: JSON.stringify([newKeyringEntry("snap-test")]),
    FLOWGATE_KEYS_INVITE: JSON.stringify([newKeyringEntry("inv-test")]),
    FLOWGATE_HASH_PEPPER: randomBytes(32).toString("base64url"),
    ADMIN_QUEUE_PAGE_ORIGIN: "https://queue.example.com",
    // "alt" is a second instance (logical db 1 of the same local Valkey) for pinning tests.
    FLOWGATE_REDIS_INSTANCES: JSON.stringify({
      default: { url: process.env.REDIS_URL ?? "redis://localhost:6379" },
      alt: { url: `${process.env.REDIS_URL ?? "redis://localhost:6379"}/1` },
    }),
    ...over,
  });
}

/**
 * Review #127: archives every room of the test's (unique) tenant and deletes its Redis keys, so a
 * suite does not leave `published` rooms for the local flow controllers to lead.
 */
async function retireTenantRooms(cfg: AdminConfig): Promise<void> {
  const pool = new pg.Pool({ connectionString: cfg.databaseUrl, max: 1 });
  const base = process.env.REDIS_URL ?? "redis://localhost:6379";
  const clients = [new Redis(base), new Redis(`${base}/1`)]; // default + "alt" instance
  try {
    const { rows } = await pool.query<{ id: string }>(
      "UPDATE room SET status = 'archived', updated_at = now() WHERE tenant_id = $1 AND status <> 'archived' RETURNING id",
      [cfg.tenantId],
    );
    for (const r of rows) for (const c of clients) await deleteRoom(c, r.id);
  } catch {
    // best effort: hygiene must never fail a suite
  } finally {
    for (const c of clients) c.disconnect();
    await pool.end().catch(() => undefined);
  }
}

export interface Api {
  app: NestFastifyApplication;
  cfg: AdminConfig;
  call: (
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    url: string,
    who: Who | null,
    body?: unknown,
    headers?: Record<string, string>,
    // biome-ignore lint/suspicious/noExplicitAny: test helper returns parsed JSON of any shape
  ) => Promise<{ status: number; body: any; headers: Record<string, unknown> }>;
}

export async function makeApi(over: Partial<NodeJS.ProcessEnv> = {}): Promise<Api> {
  const cfg = testConfig(over);
  const app = await buildApp(cfg, pino({ level: "silent" }));
  const close = app.close.bind(app);
  app.close = async () => {
    await retireTenantRooms(cfg);
    await close();
  };
  const call: Api["call"] = async (method, url, who, body, headers = {}) => {
    const res = await app.inject({
      method,
      url: `/admin/v1${url}`,
      headers: {
        ...(who ? { authorization: `Bearer tok-${who}` } : {}),
        ...headers,
      },
      ...(body === undefined ? {} : { payload: body as object }),
    });
    let parsed: unknown = null;
    try {
      parsed = res.body ? JSON.parse(res.body) : null;
    } catch {
      parsed = res.body;
    }
    return { status: res.statusCode, body: parsed, headers: res.headers };
  };
  return { app, cfg, call };
}

/** A complete valid room body (minimal: the rest takes defaults). */
export const roomBody = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  displayName: { en: "Cup final", ar: "نهائي الكأس" },
  outflowPerMin: 600,
  targetAllowlist: ["https://example.com/book/"],
  schedule: {
    prequeueStartAt: new Date(Date.now() + 3_000_000).toISOString(),
    startAt: new Date(Date.now() + 3_600_000).toISOString(),
    endAt: new Date(Date.now() + 7_200_000).toISOString(),
    timezone: "Africa/Cairo",
  },
  ...over,
});

export function multipart(
  parts: { name: string; value?: string; filename?: string; data?: Buffer; type?: string }[],
): { payload: Buffer; headers: Record<string, string> } {
  const boundary = `----fg${randomBytes(6).toString("hex")}`;
  const chunks: Buffer[] = [];
  for (const p of parts) {
    let head = `--${boundary}\r\nContent-Disposition: form-data; name="${p.name}"`;
    if (p.filename) head += `; filename="${p.filename}"`;
    head += "\r\n";
    if (p.type) head += `Content-Type: ${p.type}\r\n`;
    chunks.push(
      Buffer.from(`${head}\r\n`),
      p.data ?? Buffer.from(p.value ?? ""),
      Buffer.from("\r\n"),
    );
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    payload: Buffer.concat(chunks),
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
  };
}
