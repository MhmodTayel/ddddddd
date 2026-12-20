import { describe, expect, it } from "vitest";
import { clearPersisted, loadPersisted, savePersisted } from "./storage.ts";

function memory() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
}
const NOW = 1_800_000_000_000;
const claims = {
  rid: "r1",
  qid: "q",
  tgt: "https://t",
  iat: 1,
  exp: NOW / 1000 + 100,
  ph: "pre" as const,
};
const value = { ticket: { jws: "a.b.c", claims }, initialAhead: 10, eligibleAtMs: null };

describe("ticket persistence", () => {
  it("round-trips a ticket", () => {
    const s = memory();
    savePersisted("r1", value, s);
    expect(loadPersisted("r1", NOW, s)).toEqual(value);
  });
  it("returns null for another room, garbage, or nothing", () => {
    const s = memory();
    expect(loadPersisted("r1", NOW, s)).toBeNull();
    s.setItem("flowgate:ticket:r1", "{nope");
    expect(loadPersisted("r1", NOW, s)).toBeNull();
    savePersisted("r2", value, s);
    s.setItem("flowgate:ticket:r2", JSON.stringify(value));
    expect(loadPersisted("r2", NOW, s)).toBeNull();
  });
  it("drops tickets expired for more than an hour", () => {
    const s = memory();
    savePersisted("r1", value, s);
    expect(loadPersisted("r1", NOW + 100_000 + 3_700_000, s)).toBeNull();
    expect(s.getItem("flowgate:ticket:r1")).toBeNull();
  });
  it("clears", () => {
    const s = memory();
    savePersisted("r1", value, s);
    clearPersisted("r1", s);
    expect(loadPersisted("r1", NOW, s)).toBeNull();
  });
  it("works without storage", () => {
    expect(loadPersisted("r1", NOW, undefined)).toBeNull();
  });
});
