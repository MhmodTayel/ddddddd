// Archives rooms and deletes their Valkey keys, like `retireRoom()` in packages/e2e/src/stack.ts, so
// the e2e script leaves no `published` rooms in the shared dev database (review #127).
//   pnpm --filter @flowgate/e2e exec tsx ../../apps/admin/scripts/retire-rooms.ts <roomId>...
// Ids must match TEST_ROOM_ID_PATTERNS (packages/db/src/devClean.ts); others are refused.
import { isTestRoomId } from "../../../packages/db/src/devClean.ts";
import Redis from "../../../packages/e2e/node_modules/ioredis/built/index.js";
import pg from "../../../packages/e2e/node_modules/pg/lib/index.js";
import { retireRoom } from "../../../packages/e2e/src/stack.ts";

const ids = process.argv.slice(2);
const bad = ids.filter((i) => !isTestRoomId(i));
if (bad.length > 0) {
  console.error(`refusing non-test room ids: ${bad.join(", ")}`);
  process.exit(2);
}
const pool = new pg.Pool({
  connectionString:
    process.env.DATABASE_URL ?? "postgres://flowgate:flowgate@localhost:5432/flowgate",
});
const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379");
for (const id of ids) await retireRoom(pool, redis, id);
console.log(`retired ${ids.length} room(s)`);
await pool.end();
redis.disconnect();
