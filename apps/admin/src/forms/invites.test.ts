import { describe, expect, it } from "vitest";
import { listActions, validateCount, validateInviteList, validateKeys } from "./invites.ts";

describe("validateInviteList", () => {
  it("accepts the three types with a trimmed name", () => {
    for (const t of ["code", "token", "userId"]) expect(validateInviteList(t, " VIP ")).toEqual([]);
  });
  it("rejects an unknown type, an empty name and a name over 80 characters", () => {
    expect(validateInviteList("sms", "x")[0]?.path).toBe("type");
    expect(validateInviteList("code", "  ")[0]?.path).toBe("name");
    expect(validateInviteList("code", "x".repeat(81))[0]?.path).toBe("name");
    expect(validateInviteList("code", "x".repeat(80))).toEqual([]);
  });
});

describe("validateCount", () => {
  it("allows 1..50,000", () => {
    expect(validateCount(1)).toEqual([]);
    expect(validateCount(50_000)).toEqual([]);
  });
  it("rejects zero, over the max, fractions and null", () => {
    for (const n of [0, 50_001, 1.5, -3, null]) expect(validateCount(n)).toHaveLength(1);
    expect(validateCount(0, "generate")[0]?.path).toBe("generate");
  });
});

describe("validateKeys", () => {
  it("needs at least one key and at most 50,000", () => {
    expect(validateKeys([])[0]?.code).toBe("required");
    expect(validateKeys(Array.from({ length: 50_001 }, (_, i) => `k${i}`))[0]?.code).toBe("range");
    expect(validateKeys(["a"])).toEqual([]);
  });
  it("rejects over-long keys and control characters", () => {
    expect(validateKeys(["x".repeat(65)])[0]?.code).toBe("pattern");
    expect(validateKeys(["ok", "bad\u0007"])[0]?.code).toBe("pattern");
    expect(validateKeys(["x".repeat(64)])).toEqual([]);
  });
});

describe("listActions", () => {
  it("codes generate or import, user ids import, tokens issue", () => {
    expect(listActions("code")).toEqual({ generate: true, import: true, issue: false });
    expect(listActions("userId")).toEqual({ generate: false, import: true, issue: false });
    expect(listActions("token")).toEqual({ generate: false, import: false, issue: true });
  });
});
