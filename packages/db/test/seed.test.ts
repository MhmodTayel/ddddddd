import { newKeyringEntry, parseKeyring } from "@flowgate/protocol/node";
import { afterAll, describe, expect, it } from "vitest";
import { migrate } from "../src/migrate.ts";
import { seedDev } from "../src/seed.ts";
import { newPool, newRedis } from "./helpers.ts";

const pool = newPool();
const redis = newRedis();
afterAll(async () => {
  await pool.end();
  redis.disconnect();
});

describe("seedDev", () => {
  it("is idempotent and shows the read key once", async () => {
    await migrate(pool);
    const kr = parseKeyring(JSON.stringify([newKeyringEntry("s")]), "T");
    const first = await seedDev(pool, redis, kr);
    const second = await seedDev(pool, redis, kr);
    expect(second.roomCreated).toBe(false);
    expect(second.integrationCreated).toBe(false);
    expect(second.readKey).toBeNull();
    expect(second.roomPublishedVersion).toBeNull();
    expect(second.integrationPublishedVersion).toBeNull();
    if (first.integrationCreated) expect(first.readKey).toMatch(/\S{20,}/);
    const { rows } = await pool.query("SELECT version FROM room WHERE id='demo-final'");
    expect(rows[0].version).toBe(1);
  });
});
