import type { AbuseReport } from "@flowgate/protocol";
import { Button } from "@heroui/react";
import { useMemo, useState } from "react";
import { useAdmin } from "../hooks/admin.tsx";
import { useAsync } from "../hooks/useAsync.ts";
import { t } from "../i18n/index.ts";
import {
  ABUSE_RANGES,
  ABUSE_REASONS,
  type AbuseHours,
  abuseRange,
  bucketMinutes,
  buildAbuseChart,
} from "../lib/abuse.ts";
import { formatDateTime } from "../lib/datetime.ts";
import { ErrorState, LoadingBlock, nf } from "../ui/common.tsx";
import { DataTable } from "../ui/DataTable.tsx";
import { REASON_COLOR, StackedBars } from "../ui/StackedBars.tsx";

type Prefix = AbuseReport["topPrefixes"][number];

/** Room tab: abuse events per reason (`GET /rooms/:id/abuse`), chart + totals + table fallback. */
export function AbuseTab({ roomId }: { roomId: string }) {
  const { client, can } = useAdmin();
  const [hours, setHours] = useState<AbuseHours>(1);
  const [table, setTable] = useState(false);
  const allowed = can("rules.read");
  const report = useAsync(
    () => (allowed ? client.getAbuse(roomId, abuseRange(hours, Date.now())) : Promise.reject()),
    [roomId, hours, allowed],
  );
  const chart = useMemo(
    () => (report.data ? buildAbuseChart(report.data, hours) : null),
    [report.data, hours],
  );
  if (!allowed) return <p className="text-sm text-muted">{t.abuse.noPermission}</p>;

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <p className="text-sm text-muted">{t.abuse.subtitle}</p>
        <fieldset className="m-0 flex gap-1 border-0 p-0">
          <legend className="sr-only">{t.abuse.range}</legend>
          {ABUSE_RANGES.map((h) => (
            <Button
              key={h}
              size="sm"
              variant={h === hours ? "primary" : "outline"}
              aria-pressed={h === hours}
              onPress={() => setHours(h)}
            >
              {t.abuse.ranges[h]}
            </Button>
          ))}
        </fieldset>
      </div>
      {report.error ? <ErrorState error={report.error} onRetry={report.reload} /> : null}
      {!chart && !report.error ? <LoadingBlock /> : null}
      {chart && report.data ? (
        <>
          <section aria-label={t.abuse.totals}>
            <ul className="mb-4 flex flex-wrap gap-x-6 gap-y-2">
              {ABUSE_REASONS.map((r) => (
                <li key={r} className="flex items-center gap-2 text-sm">
                  <span
                    className="size-2.5 rounded-sm"
                    style={{ background: REASON_COLOR[r] }}
                    aria-hidden
                  />
                  <span className="text-muted">{t.abuse.reasons[r]}</span>
                  <span className="font-semibold tnum">{nf(chart.totals[r])}</span>
                </li>
              ))}
              <li className="flex items-center gap-2 text-sm">
                <span className="text-muted">{t.abuse.total}</span>
                <span className="font-semibold tnum">{nf(chart.grand)}</span>
              </li>
            </ul>
            {chart.grand === 0 ? (
              <p className="rounded-xl border border-border p-6 text-center text-sm text-muted">
                {t.abuse.empty}
              </p>
            ) : (
              <>
                <StackedBars
                  data={chart}
                  label={t.abuse.chartLabel(t.abuse.ranges[hours] ?? "", nf(chart.grand))}
                />
                <p className="mt-1 text-xs text-muted">
                  {t.abuse.perBucket(bucketMinutes(hours))} · {t.abuse.peak(nf(chart.peak))}
                </p>
              </>
            )}
            <Button
              size="sm"
              variant="ghost"
              className="mt-2"
              aria-expanded={table}
              onPress={() => setTable(!table)}
            >
              {table ? t.abuse.hideTable : t.abuse.showTable}
            </Button>
            {table ? (
              <div className="mt-2 max-h-80 overflow-auto rounded-xl border border-border">
                <table className="w-full text-sm">
                  <caption className="sr-only">{t.abuse.tableCaption}</caption>
                  <thead className="sticky top-0 bg-surface text-xs text-muted">
                    <tr>
                      <th scope="col" className="p-2 text-start font-medium">
                        {t.abuse.colTime}
                      </th>
                      {ABUSE_REASONS.map((r) => (
                        <th key={r} scope="col" className="p-2 text-end font-medium">
                          {t.abuse.reasons[r]}
                        </th>
                      ))}
                      <th scope="col" className="p-2 text-end font-medium">
                        {t.abuse.total}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {chart.buckets.map((b) => (
                      <tr key={b.start} className="border-t border-border">
                        <th scope="row" className="p-2 text-start font-normal tnum">
                          <bdi dir="ltr">{formatDateTime(b.start)}</bdi>
                        </th>
                        {ABUSE_REASONS.map((r) => (
                          <td key={r} className="p-2 text-end tnum">
                            {nf(b.counts[r])}
                          </td>
                        ))}
                        <td className="p-2 text-end font-medium tnum">{nf(b.total)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
          </section>
          <section>
            <h2 className="text-base font-semibold">{t.abuse.topPrefixes}</h2>
            <p className="mb-3 text-xs text-muted">{t.abuse.topPrefixesNote}</p>
            <DataTable<Prefix>
              label={t.abuse.topPrefixes}
              rows={report.data.topPrefixes}
              rowKey={(r) => r.iph}
              empty={t.abuse.empty}
              initialSort={{ column: "total", direction: "descending" }}
              columns={[
                {
                  id: "iph",
                  label: t.abuse.colPrefix,
                  isRowHeader: true,
                  render: (r) => (
                    <code className="text-xs" dir="ltr">
                      {r.iph}
                    </code>
                  ),
                },
                {
                  id: "country",
                  label: t.abuse.colCountry,
                  sortValue: (r) => r.country ?? "",
                  render: (r) => <bdi dir="ltr">{r.country ?? t.common.none}</bdi>,
                },
                {
                  id: "total",
                  label: t.abuse.colTotal,
                  sortValue: (r) => r.total,
                  render: (r) => <span className="tnum">{nf(r.total)}</span>,
                },
                {
                  id: "reasons",
                  label: t.abuse.colReasons,
                  render: (r) => (
                    <span className="text-xs">
                      {ABUSE_REASONS.filter((k) => r.byReason[k])
                        .map((k) => `${t.abuse.reasons[k]} ${nf(r.byReason[k] ?? 0)}`)
                        .join(" · ")}
                    </span>
                  ),
                },
              ]}
            />
          </section>
        </>
      ) : null}
    </div>
  );
}
