import { describe, expect, it } from "vitest";
import {
  COALESCE_MS,
  canRedo,
  canUndo,
  createHistory,
  HISTORY_LIMIT,
  push,
  redo,
  replacePresent,
  undo,
} from "./history.ts";

describe("history", () => {
  it("undoes and redoes discrete steps", () => {
    let h = createHistory("a");
    h = push(h, "b", 1000, { discrete: true });
    h = push(h, "c", 1001, { discrete: true });
    expect(h.past).toEqual(["a", "b"]);
    h = undo(h);
    expect(h.present).toBe("b");
    expect(canRedo(h)).toBe(true);
    h = undo(h);
    expect(h.present).toBe("a");
    expect(canUndo(h)).toBe(false);
    expect(undo(h)).toBe(h);
    h = redo(redo(h));
    expect(h.present).toBe("c");
    expect(redo(h)).toBe(h);
  });
  it("a new edit clears the redo stack", () => {
    let h = push(createHistory("a"), "b", 1, { discrete: true });
    h = undo(h);
    h = push(h, "x", 2, { discrete: true });
    expect(h.future).toEqual([]);
  });
  it("coalesces a burst of edits (typing) into one step, but not the first edit", () => {
    let h = createHistory("");
    h = push(h, "h", 1000);
    h = push(h, "he", 1100);
    h = push(h, "hel", 1200);
    expect(h.past).toEqual([""]);
    h = push(h, "hell", 1200 + COALESCE_MS + 1);
    expect(h.past).toEqual(["", "hel"]);
    expect(undo(h).present).toBe("hel");
  });
  it("discrete edits never merge into a burst", () => {
    let h = push(createHistory("a"), "b", 1000);
    h = push(h, "c", 1001, { discrete: true });
    expect(h.past).toEqual(["a", "b"]);
  });
  it("ignores no-op pushes and replacePresent records nothing", () => {
    const h = createHistory({ n: 1 });
    expect(push(h, { n: 1 }, 5)).toBe(h);
    const r = replacePresent(push(h, { n: 2 }, 5), { n: 3 });
    expect(r.past).toEqual([{ n: 1 }]);
    expect(r.present).toEqual({ n: 3 });
  });
  it("caps the history length", () => {
    let h = createHistory(0);
    for (let i = 1; i <= HISTORY_LIMIT + 20; i++) h = push(h, i, i, { discrete: true });
    expect(h.past).toHaveLength(HISTORY_LIMIT);
  });
});
