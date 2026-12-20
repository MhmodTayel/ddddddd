import type { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { DirectoryUnavailableError, RoomDirectory } from "../src/directory.ts";

function fakePool(rowsRef: {
  rows: { id: string; redis_instance: string | null }[];
  fail?: boolean;
  calls: number;
}) {
  return {
    query: async () => {
      rowsRef.calls++;
      if (rowsRef.fail) throw new Error("pg down");
      return { rows: rowsRef.rows };
    },
  } as unknown as Pool;
}

describe("RoomDirectory", () => {
  it("maps rooms, defaulting null to 'default'", async () => {
    const ref = {
      rows: [
        { id: "a", redis_instance: "mega-1" },
        { id: "b", redis_instance: null },
      ],
      calls: 0,
    };
    const d = new RoomDirectory(fakePool(ref));
    expect(await d.instanceFor("a")).toBe("mega-1");
    expect(await d.instanceFor("b")).toBe("default");
  });

  it("refreshes on a miss at most once per cooldown", async () => {
    let t = 0;
    const ref = { rows: [{ id: "a", redis_instance: "default" }], calls: 0 };
    const d = new RoomDirectory(fakePool(ref), {
      now: () => t,
      missCooldownMs: 1000,
      ttlMs: 60_000,
    });
    await d.instanceFor("a");
    t = 2000;
    expect(await d.instanceFor("x")).toBeNull();
    expect(await d.instanceFor("y")).toBeNull();
    expect(ref.calls).toBe(2);
    ref.rows.push({ id: "z", redis_instance: "default" });
    t = 4000;
    expect(await d.instanceFor("z")).toBe("default");
  });

  it("fails closed with no map and keeps the last map when PostgreSQL goes down", async () => {
    let t = 0;
    const ref = { rows: [{ id: "a", redis_instance: "default" }], calls: 0, fail: true };
    const d = new RoomDirectory(fakePool(ref), { now: () => t, ttlMs: 10 });
    await expect(d.instanceFor("a")).rejects.toBeInstanceOf(DirectoryUnavailableError);
    ref.fail = false;
    expect(await d.instanceFor("a")).toBe("default");
    ref.fail = true;
    t = 100;
    expect(await d.instanceFor("a")).toBe("default");
  });
});
