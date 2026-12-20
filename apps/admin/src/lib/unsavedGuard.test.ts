import { describe, expect, it } from "vitest";
import { onHashChange } from "./unsavedGuard.ts";

describe("unsaved navigation guard", () => {
  const start = { current: "#/layouts/a", pending: null };
  it("lets a clean editor navigate", () => {
    const r = onHashChange(start, "#/rooms", false);
    expect(r.revertTo).toBeNull();
    expect(r.state).toEqual({ current: "#/rooms", pending: null });
  });
  it("holds back a dirty editor and remembers the target", () => {
    const r = onHashChange(start, "#/rooms", true);
    expect(r.revertTo).toBe("#/layouts/a");
    expect(r.state).toEqual({ current: "#/layouts/a", pending: "#/rooms" });
  });
  it("ignores the echo of the revert itself", () => {
    const held = onHashChange(start, "#/rooms", true).state;
    const r = onHashChange(held, "#/layouts/a", true);
    expect(r.revertTo).toBeNull();
    expect(r.state).toBe(held);
  });
});
