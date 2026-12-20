import { describe, expect, it } from "vitest";
import { pageWindow, paginate, sortRows } from "./table.ts";

describe("table helpers", () => {
  const rows = [
    { n: "b", v: 2 },
    { n: "a", v: null as number | null },
    { n: "c", v: 1 },
  ];
  const val = (r: (typeof rows)[number], c: string) => (c === "n" ? r.n : r.v);
  it("sorts both ways with nulls last", () => {
    expect(sortRows(rows, { column: "n", direction: "ascending" }, val).map((r) => r.n)).toEqual([
      "a",
      "b",
      "c",
    ]);
    expect(sortRows(rows, { column: "v", direction: "descending" }, val).map((r) => r.n)).toEqual([
      "b",
      "c",
      "a",
    ]);
    expect(sortRows(rows, null, val)).toEqual(rows);
  });
  it("paginates and clamps", () => {
    const p = paginate(
      Array.from({ length: 25 }, (_, i) => i),
      9,
      10,
    );
    expect(p).toMatchObject({ page: 3, pages: 3, from: 21, to: 25, total: 25 });
    expect(paginate([], 1, 10)).toMatchObject({ from: 0, to: 0, pages: 1 });
  });
  it("builds a page window with ellipses", () => {
    expect(pageWindow(1, 5)).toEqual([1, 2, 3, 4, 5]);
    expect(pageWindow(5, 12)).toEqual([1, null, 4, 5, 6, null, 12]);
  });
});
