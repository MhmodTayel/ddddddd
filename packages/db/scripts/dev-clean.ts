/**
 * `pnpm dev:clean [--dry-run] [--min-age-min N]`: archives `published` test rooms (known test id
 * prefixes) in the local dev database and deletes their Redis keys. Refuses non-local URLs.
 */
import { Redis } from "ioredis";
import { cleanDevRooms, isLocalUrl } from "../src/devClean.ts";
import { makePool } from "../src/pool.ts";

const DEFAULT_DB = "postgres://flowgate:flowgate@localhost:5432/flowgate";
const dbUrl = process.env.DATABASE_URL ?? DEFAULT_DB;
const redisUrl = process.env.REDIS_URL ?? "redis://localhost:6379";
if (!isLocalUrl(dbUrl) || !isLocalUrl(redisUrl)) {
  console.error("dev:clean refuses to run: DATABASE_URL and REDIS_URL must point at localhost");
  process.exit(1);
}
const args = process.argv.slice(2).filter((a) => a !== "--");
const dryRun = args.includes("--dry-run");
const i = args.indexOf("--min-age-min");
const minAgeMin = i >= 0 ? Number(args[i + 1]) : 10;
if (!Number.isInteger(minAgeMin) || minAgeMin < 0) {
  console.error("--min-age-min needs a non-negative integer");
  process.exit(1);
}

const pool = makePool(dbUrl, 2);
const redis = new Redis(redisUrl);
try {
  const r = await cleanDevRooms(pool, redis, { minAgeMin, dryRun });
  console.log(
    `${dryRun ? "would archive" : "archived"} ${r.archived.length} published test room(s) not updated for ${minAgeMin} min`,
  );
  if (dryRun) for (const id of r.archived) console.log(`  ${id}`);
} finally {
  await pool.end();
  redis.disconnect();
}
