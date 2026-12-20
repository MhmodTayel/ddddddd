import { describe, expect, it } from "vitest";
import { IntegrationConfigStore } from "../src/integrationConfig.ts";

const rowFor = (version: number) => ({
  read_key_hash: "h",
  version,
  jws: `jws${version}`,
  queue_base_url: "https://q.example",
  rooms: ["r1"],
});

/** Fake pool: `rows` maps iid → row; `down` makes every query throw. */
function fakePool() {
  const state = { down: false, calls: 0, rows: new Map<string, ReturnType<typeof rowFor>>() };
  const pool = {
    query: async (_sql: string, params: unknown[]) => {
      state.calls++;
      if (state.down) throw new Error("connection refused");
      const r = state.rows.get(params[0] as string);
      return { rows: r ? [r] : [] };
    },
  };
  return {
    state,
    pool: pool as unknown as ConstructorParameters<typeof IntegrationConfigStore>[0],
  };
}

describe("IntegrationConfigStore", () => {
  it("serves the last good row while PostgreSQL is down, however long, and recovers", async () => {
    const { state, pool } = fakePool();
    state.rows.set("a", rowFor(1));
    const clock = { now: 0 };
    const stale: string[] = [];
    const warns: unknown[] = [];
    const store = new IntegrationConfigStore(pool, () => clock.now, {
      onStale: (iid) => stale.push(iid),
      log: { warn: (o) => warns.push(o) },
    });
    expect((await store.get("a"))?.version).toBe(1);
    state.down = true;
    for (let i = 0; i < 5; i++) {
      clock.now += 3_600_000; // an hour per step: the row never expires while PG is down
      expect((await store.get("a"))?.version).toBe(1);
    }
    expect(stale).toHaveLength(5);
    expect(warns.length).toBeGreaterThanOrEqual(1);
    expect(warns.length).toBeLessThan(5 + 1);
    state.down = false;
    state.rows.set("a", rowFor(2));
    clock.now += 6000;
    expect((await store.get("a"))?.version).toBe(2);
  });

  it("logs once per interval, retries PostgreSQL at most once per ttl", async () => {
    const { state, pool } = fakePool();
    state.rows.set("a", rowFor(1));
    const clock = { now: 0 };
    const warns: unknown[] = [];
    const store = new IntegrationConfigStore(pool, () => clock.now, {
      log: { warn: (o) => warns.push(o) },
      staleLogIntervalMs: 30_000,
    });
    await store.get("a");
    state.down = true;
    clock.now = 6000;
    await store.get("a");
    const calls = state.calls;
    clock.now = 7000;
    await store.get("a"); // inside the ttl: no query at all
    expect(state.calls).toBe(calls);
    clock.now = 12_000;
    await store.get("a");
    expect(warns).toHaveLength(1); // 6 s and 12 s are inside one 30 s log interval
    clock.now = 40_000;
    await store.get("a");
    expect(warns).toHaveLength(2);
  });

  it("a never-seen iid with PostgreSQL down is a 503 (fail closed)", async () => {
    const { state, pool } = fakePool();
    state.down = true;
    const store = new IntegrationConfigStore(pool, () => 0);
    await expect(store.get("never")).rejects.toMatchObject({ code: "UNAVAILABLE" });
  });

  it("negative-caches unknown iids for 30 s", async () => {
    const { state, pool } = fakePool();
    const clock = { now: 0 };
    const store = new IntegrationConfigStore(pool, () => clock.now);
    expect(await store.get("ghost")).toBeNull();
    clock.now = 29_000;
    expect(await store.get("ghost")).toBeNull();
    expect(state.calls).toBe(1);
    clock.now = 30_001;
    expect(await store.get("ghost")).toBeNull();
    expect(state.calls).toBe(2);
    // a newly created integration shows up once the negative entry expires
    state.rows.set("ghost", rowFor(1));
    clock.now = 61_000;
    expect((await store.get("ghost"))?.version).toBe(1);
  });

  it("is a bounded LRU: probing cannot evict real rows, and the least recently used goes first", async () => {
    const { state, pool } = fakePool();
    for (const iid of ["a", "b", "c"]) state.rows.set(iid, rowFor(1));
    const clock = { now: 0 };
    const store = new IntegrationConfigStore(pool, () => clock.now, {
      maxEntries: 2,
      maxNegativeEntries: 2,
    });
    await store.get("a");
    await store.get("b");
    for (let i = 0; i < 50; i++) await store.get(`probe${i}`);
    const before = state.calls;
    await store.get("a");
    await store.get("b");
    expect(state.calls).toBe(before); // still cached despite 50 unknown iids
    await store.get("a"); // refresh a → b is now least recently used
    await store.get("c"); // evicts b
    const afterC = state.calls;
    await store.get("a");
    expect(state.calls).toBe(afterC);
    await store.get("b");
    expect(state.calls).toBe(afterC + 1);
  });

  it("coalesces concurrent loads of one iid into a single query", async () => {
    const { state, pool } = fakePool();
    state.rows.set("a", rowFor(1));
    const store = new IntegrationConfigStore(pool, () => 0);
    await Promise.all([store.get("a"), store.get("a"), store.get("a")]);
    expect(state.calls).toBe(1);
  });
});
