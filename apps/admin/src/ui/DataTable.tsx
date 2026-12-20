import { Pagination, Table } from "@heroui/react";
import { type ReactNode, useMemo, useState } from "react";
import { t } from "../i18n/index.ts";
import { pageWindow, paginate, type Sort, sortRows } from "../lib/table.ts";

export interface Column<T> {
  id: string;
  label: ReactNode;
  render: (row: T) => ReactNode;
  /** Present = sortable. */
  sortValue?: (row: T) => string | number | null;
  isRowHeader?: boolean;
  className?: string;
}

/** HeroUI `Table` with client-side sorting and optional pagination (sorted, then paged). */
export function DataTable<T>({
  columns,
  rows,
  rowKey,
  label,
  empty,
  initialSort = null,
  pageSize,
  summary,
  onRowAction,
}: {
  columns: Column<T>[];
  rows: readonly T[];
  rowKey: (r: T) => string;
  label: string;
  empty: ReactNode;
  initialSort?: Sort | null;
  pageSize?: number;
  summary?: (from: number, to: number, total: number) => string;
  onRowAction?: (r: T) => void;
}) {
  const [sort, setSort] = useState<Sort | null>(initialSort);
  const [page, setPage] = useState(1);
  const byId = useMemo(() => new Map(columns.map((c) => [c.id, c])), [columns]);
  const sorted = useMemo(
    () => sortRows(rows, sort, (r, c) => byId.get(c)?.sortValue?.(r) ?? null),
    [rows, sort, byId],
  );
  const pg = pageSize ? paginate(sorted, page, pageSize) : null;
  const shown = pg ? pg.items : sorted;
  const byKey = useMemo(() => new Map(shown.map((r) => [rowKey(r), r])), [shown, rowKey]);

  return (
    <Table>
      <Table.ScrollContainer>
        <Table.Content
          aria-label={label}
          sortDescriptor={sort ? { column: sort.column, direction: sort.direction } : undefined}
          onSortChange={(d) => {
            setSort({ column: String(d.column), direction: d.direction });
            setPage(1);
          }}
          onRowAction={
            onRowAction
              ? (k) => {
                  const r = byKey.get(String(k));
                  if (r) onRowAction(r);
                }
              : undefined
          }
        >
          <Table.Header>
            {columns.map((c) => (
              <Table.Column
                key={c.id}
                id={c.id}
                allowsSorting={!!c.sortValue}
                isRowHeader={c.isRowHeader}
                className={c.className}
              >
                {({ sortDirection }) =>
                  c.sortValue ? (
                    <Table.SortableColumnHeader sortDirection={sortDirection}>
                      {c.label}
                    </Table.SortableColumnHeader>
                  ) : (
                    c.label
                  )
                }
              </Table.Column>
            ))}
          </Table.Header>
          <Table.Body
            renderEmptyState={() => (
              <div className="py-10 text-center text-sm text-muted">{empty}</div>
            )}
          >
            {shown.map((r) => (
              <Table.Row key={rowKey(r)} id={rowKey(r)}>
                {columns.map((c) => (
                  <Table.Cell key={c.id} className={c.className}>
                    {c.render(r)}
                  </Table.Cell>
                ))}
              </Table.Row>
            ))}
          </Table.Body>
        </Table.Content>
      </Table.ScrollContainer>
      {pg && pg.pages > 1 ? (
        <Table.Footer>
          <Pagination size="sm" className="w-full">
            {summary ? (
              <Pagination.Summary>{summary(pg.from, pg.to, pg.total)}</Pagination.Summary>
            ) : null}
            <Pagination.Content>
              <Pagination.Item>
                <Pagination.Previous
                  isDisabled={pg.page === 1}
                  onPress={() => setPage(pg.page - 1)}
                >
                  <Pagination.PreviousIcon />
                  <span>{t.common.previous}</span>
                </Pagination.Previous>
              </Pagination.Item>
              {pageWindow(pg.page, pg.pages).map((n, i) => (
                <Pagination.Item key={n ?? `e${i}`}>
                  {n === null ? (
                    <Pagination.Ellipsis />
                  ) : (
                    <Pagination.Link isActive={n === pg.page} onPress={() => setPage(n)}>
                      {n}
                    </Pagination.Link>
                  )}
                </Pagination.Item>
              ))}
              <Pagination.Item>
                <Pagination.Next
                  isDisabled={pg.page === pg.pages}
                  onPress={() => setPage(pg.page + 1)}
                >
                  <span>{t.common.next}</span>
                  <Pagination.NextIcon />
                </Pagination.Next>
              </Pagination.Item>
            </Pagination.Content>
          </Pagination>
        </Table.Footer>
      ) : null}
    </Table>
  );
}
