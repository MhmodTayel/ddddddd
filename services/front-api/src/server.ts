import { RedisPool, RoomDirectory } from "@flowgate/redis-pool";
import { registerScripts } from "@flowgate/redis-scripts";
import pg from "pg";
import { buildApp } from "./app.ts";
import { createAttestor } from "./attestation.ts";
import { DenyCaptchaVerifier, FakeCaptchaVerifier, TurnstileVerifier } from "./captcha.ts";
import { loadConfig } from "./config.ts";
import { JwksIdentityVerifier } from "./identity.ts";
import { startMetricsServer } from "./metricsServer.ts";
import { RedisRouter } from "./redisRouter.ts";

async function main() {
  const config = loadConfig(); // throws (fail fast) on invalid configuration
  const redisPool = new RedisPool(config.redisInstances, { onConnect: registerScripts });
  const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });
  const router = new RedisRouter(redisPool, new RoomDirectory(pool));

  const captcha = config.turnstileSecret
    ? new TurnstileVerifier(config.turnstileSecret)
    : config.dev
      ? new FakeCaptchaVerifier()
      : new DenyCaptchaVerifier();
  const identity = config.jwksUrl ? new JwksIdentityVerifier(config.jwksUrl) : null;

  const attestor = createAttestor(process.env, pool, (e) =>
    console.error("attestation error:", e instanceof Error ? e.message : e),
  );
  const app = await buildApp({ router, pg: pool, config, captcha, identity, attestor });
  const metricsServer = await startMetricsServer(app.metrics, config.metricsPort);
  const shutdown = async () => {
    metricsServer.close();
    await app.close();
    await redisPool.quit();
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
