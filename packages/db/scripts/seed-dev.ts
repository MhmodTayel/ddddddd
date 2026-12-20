import { newKeyringEntry, parseKeyring } from "@flowgate/protocol/node";
import { Redis } from "ioredis";
import { migrate } from "../src/migrate.ts";
import { makePool } from "../src/pool.ts";
import { seedDev } from "../src/seed.ts";

const pool = makePool();
const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379");
try {
  await migrate(pool);
  let json = process.env.FLOWGATE_KEYS_SNAPSHOT;
  if (!json) {
    console.warn("FLOWGATE_KEYS_SNAPSHOT not set: signing with an ephemeral dev key");
    json = JSON.stringify([newKeyringEntry("snap-dev")]);
  }
  const r = await seedDev(pool, redis, parseKeyring(json, "FLOWGATE_KEYS_SNAPSHOT"));
  console.log(JSON.stringify({ ...r, readKey: undefined }));
  if (r.readKey) console.log(`integration tz-web read key (shown once): ${r.readKey}`);
  else
    console.log("integration tz-web already existed: read key not shown (only its hash is stored)");
} finally {
  await pool.end();
  redis.disconnect();
}
