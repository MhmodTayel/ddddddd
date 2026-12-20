import { readdirSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR } from "../src/index.ts";
import { migrate } from "../src/migrate.ts";
import { DATABASE_URL, uid } from "./helpers.ts";

const ALL_MIGRATIONS = readdirSync(MIGRATIONS_DIR)
  .filter((f) => f.endsWith(".sql"))
  .sort();

const dbName = uid("fg_mig").replace(/-/g, "_");
const admin = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
const urlFor = (db: string) => {
  const u = new URL(DATABASE_URL);
  u.pathname = `/${db}`;
  return u.toString();
};

beforeAll(async () => {
  await admin.query(`CREATE DATABASE ${dbName}`);
});
afterAll(async () => {
  await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  await admin.end();
});

describe("migrate", () => {
  it("two pools migrating a fresh database concurrently both succeed, applying each file once", async () => {
    const a = new pg.Pool({ connectionString: urlFor(dbName), max: 2 });
    const b = new pg.Pool({ connectionString: urlFor(dbName), max: 2 });
    try {
      const [ra, rb] = await Promise.all([migrate(a), migrate(b)]);
      const applied = [...ra.applied, ...rb.applied].sort();
      expect(applied).toEqual(ALL_MIGRATIONS);
      const { rows } = await a.query("SELECT name FROM schema_migrations ORDER BY name");
      expect(rows.map((r) => r.name)).toEqual(applied);
    } finally {
      await a.end();
      await b.end();
    }
  });

  it("running again applies nothing", async () => {
    const p = new pg.Pool({ connectionString: urlFor(dbName), max: 1 });
    try {
      const r = await migrate(p);
      expect(r.applied).toEqual([]);
      expect(r.skipped).toHaveLength(ALL_MIGRATIONS.length);
    } finally {
      await p.end();
    }
  });
});
