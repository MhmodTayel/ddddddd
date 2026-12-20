import { registerScripts } from "@flowgate/redis-scripts";
import { Redis } from "ioredis";
import pg from "pg";
import { buildApp } from "./app.ts";
import { DenyCaptchaVerifier, FakeCaptchaVerifier, TurnstileVerifier } from "./captcha.ts";
import { loadConfig } from "./config.ts";
import { JwksIdentityVerifier } from "./identity.ts";

async function main() {
  const config = loadConfig(); // throws (fail fast) on invalid configuration
  const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: 2 });
  registerScripts(redis);
  const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });

  const captcha = config.turnstileSecret
    ? new TurnstileVerifier(config.turnstileSecret)
    : config.dev
      ? new FakeCaptchaVerifier()
      : new DenyCaptchaVerifier();
  const identity = config.jwksUrl ? new JwksIdentityVerifier(config.jwksUrl) : null;

  const app = await buildApp({ redis, pg: pool, config, captcha, identity });
  const shutdown = async () => {
    await app.close();
    redis.disconnect();
    await pool.end();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
  await app.listen({ port: config.port, host: "0.0.0.0" });
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
