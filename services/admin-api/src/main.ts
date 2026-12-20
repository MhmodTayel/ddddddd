import { buildApp } from "./app.ts";
import { loadConfig } from "./config.ts";

async function main(): Promise<void> {
  const cfg = loadConfig();
  const app = await buildApp(cfg);
  await app.listen({ port: cfg.port, host: "0.0.0.0" });
  console.log(`admin-api listening on :${cfg.port}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
