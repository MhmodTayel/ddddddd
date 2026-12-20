import { migrate } from "../src/migrate.ts";
import { makePool } from "../src/pool.ts";

const pool = makePool();
try {
  const r = await migrate(pool);
  console.log(`applied: ${r.applied.join(", ") || "(none)"}; already applied: ${r.skipped.length}`);
} finally {
  await pool.end();
}
