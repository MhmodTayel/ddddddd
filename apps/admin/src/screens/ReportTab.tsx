import type { DynamicOutflowConfig } from "@flowgate/protocol";
import { Button } from "@heroui/react";
import { useMemo, useState } from "react";
import { useAdmin, useNotify } from "../hooks/admin.tsx";
import { useAsync } from "../hooks/useAsync.ts";
import { t } from "../i18n/index.ts";
import { downloadText } from "../lib/csv.ts";
import { formatDateTime } from "../lib/datetime.ts";
import { buildReportChart, formatWait, reportIsEmpty } from "../lib/report.ts";
import { BackendHealthPanel } from "../ui/BackendHealthPanel.tsx";
import { ErrorState, LoadingBlock, nf } from "../ui/common.tsx";
import { ReportChart, ReportLegend } from "../ui/ReportChart.tsx";

/** Room tab: totals, waiting times, outflow/queue chart and the CSV export (`reports.read`). */
export function ReportTab({
  roomId,
  dynamicOutflow,
}: {
  roomId: string;
  dynamicOutflow: DynamicOutflowConfig | null;
}) {
  const { client, can } = useAdmin();
  const notify = useNotify();
  const allowed = can("reports.read");
  const report = useAsync(
    () => (allowed ? client.getReport(roomId) : Promise.reject(new Error("forbidden"))),
    [roomId, allowed],
  );
  const chart = useMemo(
    () => (report.data ? buildReportChart(report.data.minutes) : null),
    [report.data],
  );
  const [table, setTable] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!allowed) return <p className="text-sm text-muted">{t.report.noPermission}</p>;

  const download = async () => {
    setBusy(true);
    try {
      downloadText(`${roomId}-report.csv`, await client.getReportCsv(roomId));
    } catch (e) {
      notify.error(e, t.report.downloadFailed);
    } finally {
      setBusy(false);
    }
  };
  const U = t.report.units;
  const d = report.data;

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="text-sm text-muted">{t.report.subtitle}</p>
        <Button variant="outline" isPending={busy} isDisabled={!d} onPress={() => void download()}>
          {t.report.download}
        </Button>
      </div>
      {dynamicOutflow ? <BackendHealthPanel cfg={dynamicOutflow} roomId={roomId} /> : null}
      {report.error ? <ErrorState error={report.error} onRetry={report.reload} /> : null}
      {!d && !report.error ? <LoadingBlock /> : null}
      {d && chart ? (
        <>
          <section aria-label={t.report.cardsAria}>
            <dl className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
              {(
                [
                  ["enqueued", d.totals.enqueued],
                  ["redeemed", d.totals.redeemed],
                  ["cancelled", d.totals.cancelled],
                  ["completed", d.totals.completed],
                  ["rejected", d.totals.rejected],
                  ["peak", d.totals.peakQueueSize],
                ] as const
              ).map(([k, v]) => (
                <div key={k} className="rounded-xl border border-border p-3">
                  <dt className="text-xs text-muted">{t.report.cards[k]}</dt>
                  <dd className="mt-1 text-xl font-semibold tnum">{nf(v)}</dd>
                </div>
              ))}
            </dl>
          </section>
          <section aria-labelledby="wait-title">
            <h2 id="wait-title" className="mb-2 text-base font-semibold">
              {t.report.waitTitle}
            </h2>
            <dl className="grid grid-cols-3 gap-3">
              {(["p50", "p95", "max"] as const).map((k) => (
                <div key={k} className="rounded-xl border border-border p-3">
                  <dt className="text-xs text-muted">{t.report.wait[k]}</dt>
                  <dd className="mt-1 text-xl font-semibold tnum">{formatWait(d.waitSec[k], U)}</dd>
                </div>
              ))}
            </dl>
          </section>
          <section aria-labelledby="chart-title" className="flex flex-col gap-2">
            <h2 id="chart-title" className="text-base font-semibold">
              {t.report.chartTitle}
            </h2>
            {reportIsEmpty(d) || chart.points.length === 0 ? (
              <p className="rounded-xl border border-border p-6 text-center text-sm text-muted">
                {t.report.empty}
              </p>
            ) : (
              <>
                <ReportLegend />
                <ReportChart
                  data={chart}
                  label={t.report.chartLabel(d.minutes.length, nf(d.totals.peakQueueSize))}
                />
                <p className="text-xs text-muted">
                  {chart.bucket > 1 ? `${t.report.perPoint(chart.bucket)} · ` : ""}
                  {t.report.peakOutflow(nf(chart.maxOutflow))}
                  {d.from && d.to
                    ? ` · ${t.report.range(formatDateTime(d.from), formatDateTime(d.to))}`
                    : ""}
                </p>
                <div>
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-expanded={table}
                    onPress={() => setTable(!table)}
                  >
                    {table ? t.report.hideTable : t.report.showTable}
                  </Button>
                </div>
                {table ? (
                  <div className="max-h-80 overflow-auto rounded-xl border border-border">
                    <table className="w-full text-sm">
                      <caption className="sr-only">{t.report.tableCaption}</caption>
                      <thead className="sticky top-0 bg-surface text-xs text-muted">
                        <tr>
                          <th scope="col" className="p-2 text-start font-medium">
                            {t.report.colTime}
                          </th>
                          <th scope="col" className="p-2 text-end font-medium">
                            {t.report.colTarget}
                          </th>
                          <th scope="col" className="p-2 text-end font-medium">
                            {t.report.colEffective}
                          </th>
                          <th scope="col" className="p-2 text-end font-medium">
                            {t.report.colQueue}
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {chart.points.map((p) => (
                          <tr key={p.at} className="border-t border-border">
                            <th scope="row" className="p-2 text-start font-normal tnum">
                              <bdi dir="ltr">{formatDateTime(p.at)}</bdi>
                            </th>
                            <td className="p-2 text-end tnum">{nf(p.target)}</td>
                            <td className="p-2 text-end tnum">{nf(p.effective)}</td>
                            <td className="p-2 text-end tnum">{nf(p.queueSize)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : null}
              </>
            )}
          </section>
        </>
      ) : null}
    </div>
  );
}
