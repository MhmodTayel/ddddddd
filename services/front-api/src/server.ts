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

  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  const captcha = config.turnstileSecret
    ? new TurnstileVerifier(config.turnstileSecret, fetch, undefined, {
        failPolicy: config.captchaFailPolicy,
        timeoutMs: config.captchaTimeoutMs,
        onFailOpen: () => app?.metrics.captchaFailOpen.inc(),
      })
    : config.dev
      ? new FakeCaptchaVerifier()
      : new DenyCaptchaVerifier();
  if (config.jwksUrl && config.dev && (!config.jwtIssuer || !config.jwtAudience))
    console.warn(
      "WARNING: TAZKARTI_JWT_ISSUER / TAZKARTI_JWT_AUDIENCE not set: bearer JWT iss/aud are NOT checked (required in production)",
    );
  const identity = config.jwksUrl
    ? new JwksIdentityVerifier(config.jwksUrl, Date.now, fetch, {
        issuer: config.jwtIssuer,
        audience: config.jwtAudience,
      })
    : null;

  const attestor = createAttestor(process.env, pool, (e) =>
    console.error("attestation error:", e instanceof Error ? e.message : e),
  );
  const builtApp = await buildApp({ router, pg: pool, config, captcha, identity, attestor });
  app = builtApp;
  const metricsServer = await startMetricsServer(builtApp.metrics, config.metricsPort);
  const shutdown = async () => {
    metricsServer.close();
    await builtApp.close();
    await redisPool.quit();
    await pool.end();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
  await builtApp.listen({ port: config.port, host: "0.0.0.0" });
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
