import { describe, expect, it } from "vitest";
import { parseRedisInstances, RedisConfigError } from "../src/config.ts";

describe("parseRedisInstances", () => {
  it("falls back to REDIS_URL as the default instance", () => {
    const m = parseRedisInstances({ REDIS_URL: "redis://h:1" });
    expect(m.get("default")?.endpoint).toEqual({ url: "redis://h:1" });
  });

  it("parses sentinel instances and per-instance passwords", () => {
    const m = parseRedisInstances({
      FLOWGATE_REDIS_INSTANCES: JSON.stringify({
        default: { sentinels: [{ host: "s1", port: 26379 }], name: "room-a", db: 0 },
        "mega-1": { sentinels: [{ host: "s2", port: 26379 }], name: "mega-1", tls: true },
      }),
      FLOWGATE_REDIS_PASSWORD: "shared",
      FLOWGATE_REDIS_PASSWORD_MEGA_1: "own",
    });
    expect(m.get("default")).toMatchObject({
      password: "shared",
      endpoint: { name: "room-a", db: 0 },
    });
    expect(m.get("mega-1")).toMatchObject({ password: "own", endpoint: { tls: true } });
  });

  it("lists every problem at once", () => {
    try {
      parseRedisInstances({
        FLOWGATE_REDIS_INSTANCES: JSON.stringify({
          Bad_Name: { url: "redis://x" },
          other: { sentinels: [{ host: "s" }] },
          third: { url: "http://x" },
        }),
      });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(RedisConfigError);
      const p = (e as RedisConfigError).problems.join("\n");
      expect(p).toMatch(/Bad_Name/);
      expect(p).toMatch(/sentinels\[0\]/);
      expect(p).toMatch(/"name" is required/);
      expect(p).toMatch(/third: url/);
    }
  });

  it("requires a default instance and valid JSON", () => {
    expect(() =>
      parseRedisInstances({ FLOWGATE_REDIS_INSTANCES: '{"a":{"url":"redis://x"}}' }),
    ).toThrow(/"default" is required/);
    expect(() => parseRedisInstances({ FLOWGATE_REDIS_INSTANCES: "{" })).toThrow(/not valid JSON/);
  });
});
