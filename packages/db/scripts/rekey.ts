import { loadKekRing } from "../src/kek.ts";
import { makePool } from "../src/pool.ts";
import { rekeyRoomSecrets } from "../src/rekey.ts";

// Usage: pnpm --filter @flowgate/db rekey [--dry-run]
// Env: DATABASE_URL, FLOWGATE_KEKS (or FLOWGATE_KEK + FLOWGATE_KEK_ID). The ring must hold every KEK
// still in use plus the new active one.
const dryRun = process.argv.includes("--dry-run");
const ring = loadKekRing(process.env);
const pool = makePool();
try {
  const c = await rekeyRoomSecrets(pool, ring, { dryRun });
  console.log(
    `${dryRun ? "[dry-run] " : ""}active=${ring.active.id} total=${c.total} already-current=${c.current} ` +
      `${dryRun ? "would-rekey" : "rekeyed"}=${c.rekeyed} failed=${c.failed}`,
  );
  for (const f of c.failures) console.error(`FAILED ${f.roomId}: ${f.reason}`);
  if (c.failed > 0) process.exitCode = 1;
} finally {
  await pool.end();
}
