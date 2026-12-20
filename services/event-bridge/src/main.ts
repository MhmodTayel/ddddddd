import { RedisPool } from "@flowgate/redis-pool";
import { registerScripts } from "@flowgate/redis-scripts";
import pg from "pg";
import { pino } from "pino";
import { Broker } from "./broker.ts";
import { loadConfig } from "./config.ts";
import { Consumer } from "./consumer.ts";
import { startHttp } from "./http.ts";
import { Metrics } from "./metrics.ts";
import { OutboxRelay } from "./outbox.ts";
import { EventProcessor } from "./processor.ts";

async function main(): Promise<void> {
  const cfg = loadConfig();
  const log = pino({ name: "event-bridge", level: process.env.LOG_LEVEL ?? "info" });
  const metrics = new Metrics();
  const redisPool = new RedisPool(cfg.redisInstances, {
    onConnect: registerScripts,
    onError: (err, instance) => log.warn({ err, instance }, "redis error"),
  });
  const pool = new pg.Pool({ connectionString: cfg.databaseUrl, max: cfg.concurrency + 4 });
  pool.on("error", (err) => log.warn({ err }, "pg pool error"));
  const broker = new Broker(cfg.amqpUrl, log);

  const processor = new EventProcessor({
    pool,
    redisPool,
    secrets: { roomSecret: cfg.roomSecret, hashPepper: cfg.hashPepper },
  });
  const consumer = new Consumer(broker, processor, metrics, log, cfg);
  const relay = new OutboxRelay(pool, broker, metrics, log, {
    pollMs: cfg.outboxPollMs,
    batch: cfg.outboxBatch,
  });
  const http = await startHttp({ metrics, ready: () => consumer.ready }, cfg.port);
  relay.start();
  void consumer.start();
  log.info({ port: cfg.port, queue: cfg.queue }, "event-bridge started");

  const shutdown = async (sig: string) => {
    log.info({ sig }, "shutting down");
    http.close();
    await consumer.stop();
    await relay.stop();
    await broker.close();
    await redisPool.quit();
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
