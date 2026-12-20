import { describe, expect, it } from "vitest";
import { extractRepublish, republishes } from "./republish.ts";

describe("extractRepublish", () => {
  it("reads the header", () => {
    expect(
      extractRepublish('{"republishedRoomIds":["a"],"failedRoomIds":["b"]}', { id: "1" }),
    ).toEqual({ republishedRoomIds: ["a"], failedRoomIds: ["b"] });
  });
  it("reads the body, top level or nested", () => {
    expect(extractRepublish(null, { failedRoomIds: ["x"] })?.failedRoomIds).toEqual(["x"]);
    expect(
      extractRepublish(null, { id: "1", republish: { failedRoomIds: ["y"] } })?.failedRoomIds,
    ).toEqual(["y"]);
    expect(
      extractRepublish(null, { republishResult: { republishedRoomIds: ["r"], failedRoomIds: [] } }),
    ).toEqual({ republishedRoomIds: ["r"], failedRoomIds: [] });
  });
  it("merges header and body without duplicates", () => {
    const r = extractRepublish('{"failedRoomIds":["a","b"]}', { failedRoomIds: ["b", "c"] });
    expect(r?.failedRoomIds).toEqual(["a", "b", "c"]);
  });
  it("ignores malformed input and non-string ids", () => {
    expect(extractRepublish("{nope", null)).toBeNull();
    expect(extractRepublish("[1]", "text")).toBeNull();
    expect(extractRepublish(null, { id: "1" })).toBeNull();
    expect(extractRepublish('{"failedRoomIds":["ok",1,null,""]}', null)?.failedRoomIds).toEqual([
      "ok",
    ]);
    expect(extractRepublish('{"failedRoomIds":"a"}', null)?.failedRoomIds).toEqual([]);
  });
  it("only rule and integration mutations republish", () => {
    expect(republishes("POST", "/access-rules")).toBe(true);
    expect(republishes("DELETE", "/access-rules/3")).toBe(true);
    expect(republishes("POST", "/integrations/x/publish")).toBe(true);
    expect(republishes("GET", "/access-rules")).toBe(false);
    expect(republishes("POST", "/rooms/r/publish")).toBe(false);
  });
});
