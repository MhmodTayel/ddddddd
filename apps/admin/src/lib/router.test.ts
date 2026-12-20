import { describe, expect, it } from "vitest";
import { currentPath, matchRoute, toHash } from "./router.ts";

describe("router", () => {
  it("parses and builds hashes", () => {
    expect(currentPath("#/rooms/a%20b/live")).toEqual(["rooms", "a b", "live"]);
    expect(currentPath("")).toEqual([]);
    expect(toHash("rooms", "a b")).toBe("#/rooms/a%20b");
  });
  it("matches routes", () => {
    expect(matchRoute([])).toEqual({ name: "rooms" });
    expect(matchRoute(["rooms", "new"])).toEqual({ name: "room-new" });
    expect(matchRoute(["rooms", "x", "live"])).toEqual({ name: "room", id: "x", view: "live" });
    expect(matchRoute(["rooms", "x"])).toEqual({ name: "room", id: "x", view: "edit" });
    expect(matchRoute(["layouts", "l1"])).toEqual({ name: "layout", id: "l1" });
    expect(matchRoute(["integrations"])).toEqual({ name: "integrations" });
    expect(matchRoute(["integrations", "web"])).toEqual({ name: "integration", id: "web" });
    expect(matchRoute(["access-rules"])).toEqual({ name: "access-rules" });
    expect(matchRoute(["nope"])).toEqual({ name: "not-found" });
  });
});
