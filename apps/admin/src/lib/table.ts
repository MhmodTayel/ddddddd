export type SortDir = "ascending" | "descending";
export interface Sort {
  column: string;
  direction: SortDir;
}

/** Stable sort by a key function; strings compare with `localeCompare`, nulls last. */
export function sortRows<T>(
  rows: readonly T[],
  sort: Sort | null,
  value: (row: T, column: string) => string | number | null,
): T[] {
  if (!sort) return [...rows];
  const dir = sort.direction === "ascending" ? 1 : -1;
  return rows
    .map((r, i) => ({ r, i }))
    .sort((a, b) => {
      const x = value(a.r, sort.column);
      const y = value(b.r, sort.column);
      if (x === y) return a.i - b.i;
      if (x === null) return 1;
      if (y === null) return -1;
      const c =
        typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y));
      return c === 0 ? a.i - b.i : c * dir;
    })
    .map((x) => x.r);
}

export function paginate<T>(rows: readonly T[], page: number, size: number) {
  const pages = Math.max(1, Math.ceil(rows.length / size));
  const p = Math.min(Math.max(1, page), pages);
  const from = (p - 1) * size;
  return {
    items: rows.slice(from, from + size),
    page: p,
    pages,
    from: rows.length ? from + 1 : 0,
    to: Math.min(rows.length, from + size),
    total: rows.length,
  };
}

/** Page numbers to show with `null` as an ellipsis. */
export function pageWindow(page: number, pages: number): (number | null)[] {
  if (pages <= 7) return Array.from({ length: pages }, (_, i) => i + 1);
  const set = new Set([1, pages, page - 1, page, page + 1]);
  const nums = [...set].filter((n) => n >= 1 && n <= pages).sort((a, b) => a - b);
  const out: (number | null)[] = [];
  let prev = 0;
  for (const n of nums) {
    if (n - prev > 1) out.push(null);
    out.push(n);
    prev = n;
  }
  return out;
}
