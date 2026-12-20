import { afterAll, describe, expect, it } from "vitest";
import { parseRedisInstances } from "../src/config.ts";
import { connectionOptions, RedisPool, UnknownRedisInstanceError } from "../src/pool.ts";

const url = process.env.REDIS_URL ?? "redis://localhost:6379";

describe("RedisPool", () => {
  const seen: string[] = [];
  const pool = new RedisPool(
    parseRedisInstances({
      FLOWGATE_REDIS_INSTANCES: JSON.stringify({ default: { url }, second: { url } }),
    }),
    { onConnect: (_r, name) => seen.push(name) },
  );
  afterAll(() => pool.quit());

  it("opens one connection per instance, lazily, and runs onConnect once", async () => {
    expect(pool.open().size).toBe(0);
    const a = pool.get();
    expect(pool.get("default")).toBe(a);
    expect(await a.ping()).toBe("PONG");
    expect(await pool.get("second").ping()).toBe("PONG");
    expect(seen).toEqual(["default", "second"]);
  });

  it("rejects unknown instances", () => {
    expect(() => pool.get("nope")).toThrow(UnknownRedisInstanceError);
  });

  it("builds sentinel options that follow the primary", () => {
    const o = connectionOptions({
      name: "x",
      endpoint: { sentinels: [{ host: "s", port: 26379 }], name: "grp", tls: true },
      password: "p",
    });
    expect(o).toMatchObject({ name: "grp", role: "master", password: "p", sentinelPassword: "p" });
    expect(o.enableTLSForSentinelMode).toBe(true);
    expect(
      o.reconnectOnError?.(new Error("READONLY You can't write against a read only replica.")),
    ).toBe(true);
  });
});
