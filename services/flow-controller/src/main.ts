import { registerScripts } from "@flowgate/redis-scripts";
import { Redis } from "ioredis";
import pg from "pg";
import { pino } from "pino";
import { loadConfig } from "./config.ts";
import { Controller } from "./controller.ts";
import { startHttp } from "./http.ts";

async function main(): Promise<void> {
  const cfg = loadConfig();
  const log = pino({ name: "flow-controller", level: process.env.LOG_LEVEL ?? "info" });
  const redis = new Redis(cfg.redisUrl, { maxRetriesPerRequest: 2 });
  registerScripts(redis);
  const pool = new pg.Pool({ connectionString: cfg.databaseUrl, max: 5 });
  pool.on("error", (err) => log.warn({ err }, "pg pool error"));

  const controller = new Controller({ ...cfg, redis, pool, log });
  const http = await startHttp(controller, cfg.port);
  await controller.start();
  log.info({ id: cfg.controllerId, port: cfg.port }, "flow-controller started");

  const shutdown = async (sig: string) => {
    log.info({ sig }, "shutting down; leases will expire");
    http.close();
    await controller.stop();
    redis.disconnect();
    await pool.end().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
