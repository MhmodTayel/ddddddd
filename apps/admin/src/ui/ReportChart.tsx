import { useState } from "react";
import { t } from "../i18n/index.ts";
import { niceMax } from "../lib/abuse.ts";
import { formatTime } from "../lib/datetime.ts";
import { linePath, type ReportChartData } from "../lib/report.ts";
import { nf } from "./common.tsx";

const W = 800;
const PAD = { l: 56, r: 8, t: 8 };
const H1 = 170; // outflow panel
const GAP = 26;
const H2 = 90; // queue panel
const AXIS = 22;
const H = PAD.t + H1 + GAP + H2 + AXIS;
const PLOT_W = W - PAD.l - PAD.r;
const Y2 = PAD.t + H1 + GAP;

/**
 * Effective vs target outflow (top, target dashed and drawn as steps) and queue size (bottom) on
 * one shared time axis. `role="img"` with a summary; the parent offers the same numbers as a
 * table. The time axis stays left-to-right in RTL, so the whole chart sits in `dir="ltr"`.
 */
export function ReportChart({ data, label }: { data: ReportChartData; label: string }) {
  const [hover, setHover] = useState<number | null>(null);
  const n = data.points.length;
  const outMax = niceMax(data.maxOutflow);
  const qMax = niceMax(data.maxQueue);
  const x = (i: number) => PAD.l + (n <= 1 ? PLOT_W / 2 : (i / (n - 1)) * PLOT_W);
  const eff = linePath(
    data.points.map((p) => p.effective),
    PLOT_W,
    H1,
    outMax,
  );
  const target = linePath(
    data.points.map((p) => p.target),
    PLOT_W,
    H1,
    outMax,
    true,
  );
  const queue = linePath(
    data.points.map((p) => p.queueSize),
    PLOT_W,
    H2,
    qMax,
  );
  const outTicks = [0, 0.5, 1].map((f) => Math.round(outMax * f));
  const qTicks = [0, 1].map((f) => Math.round(qMax * f));
  const xTicks = n > 1 ? [0, 0.25, 0.5, 0.75, 1].map((f) => Math.round((n - 1) * f)) : [0];
  const hp = hover === null ? null : data.points[hover];

  const onMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const px = ((e.clientX - r.left) / r.width) * W - PAD.l;
    setHover(n <= 1 ? 0 : Math.max(0, Math.min(n - 1, Math.round((px / PLOT_W) * (n - 1)))));
  };

  return (
    <div className="relative" dir="ltr">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label={label}
        className="block h-auto w-full"
        onPointerMove={onMove}
        onPointerLeave={() => setHover(null)}
      >
        {outTicks.map((v) => {
          const y = PAD.t + H1 - (v / outMax) * H1;
          return (
            <g key={`o${v}`}>
              <line
                x1={PAD.l}
                x2={W - PAD.r}
                y1={y}
                y2={y}
                stroke="var(--border)"
                opacity={v === 0 ? 1 : 0.6}
              />
              <text
                x={PAD.l - 6}
                y={y + 4}
                textAnchor="end"
                fontSize={11}
                fill="var(--muted)"
                className="tnum"
              >
                {nf(v)}
              </text>
            </g>
          );
        })}
        {qTicks.map((v) => {
          const y = Y2 + H2 - (v / qMax) * H2;
          return (
            <g key={`q${v}`}>
              <line
                x1={PAD.l}
                x2={W - PAD.r}
                y1={y}
                y2={y}
                stroke="var(--border)"
                opacity={v === 0 ? 1 : 0.6}
              />
              <text
                x={PAD.l - 6}
                y={y + 4}
                textAnchor="end"
                fontSize={11}
                fill="var(--muted)"
                className="tnum"
              >
                {nf(v)}
              </text>
            </g>
          );
        })}
        <text x={PAD.l} y={PAD.t + 10} fontSize={10} fill="var(--muted)" dy={-2} />
        <g transform={`translate(${PAD.l} ${PAD.t})`}>
          {target ? (
            <path
              d={target}
              fill="none"
              stroke="var(--rep-target)"
              strokeWidth={2}
              strokeDasharray="6 4"
              vectorEffect="non-scaling-stroke"
            />
          ) : null}
          {eff ? (
            <path
              d={eff}
              fill="none"
              stroke="var(--rep-eff)"
              strokeWidth={2}
              vectorEffect="non-scaling-stroke"
            />
          ) : null}
        </g>
        <g transform={`translate(${PAD.l} ${Y2})`}>
          {queue ? (
            <>
              <path
                d={`${queue}L${n <= 1 ? PLOT_W / 2 : PLOT_W} ${H2}L${n <= 1 ? PLOT_W / 2 : 0} ${H2}Z`}
                fill="var(--rep-queue)"
                opacity={0.18}
              />
              <path
                d={queue}
                fill="none"
                stroke="var(--rep-queue)"
                strokeWidth={2}
                vectorEffect="non-scaling-stroke"
              />
            </>
          ) : null}
        </g>
        <text
          x={4}
          y={PAD.t + H1 / 2}
          fontSize={10}
          fill="var(--muted)"
          transform={`rotate(-90 10 ${PAD.t + H1 / 2})`}
          textAnchor="middle"
        >
          {t.report.outflowAxis}
        </text>
        <text
          x={4}
          y={Y2 + H2 / 2}
          fontSize={10}
          fill="var(--muted)"
          transform={`rotate(-90 10 ${Y2 + H2 / 2})`}
          textAnchor="middle"
        >
          {t.report.queueAxis}
        </text>
        {xTicks.map((i, k) => (
          <text
            key={i}
            x={x(i)}
            y={H - 6}
            fontSize={11}
            fill="var(--muted)"
            textAnchor={k === 0 ? "start" : k === xTicks.length - 1 && n > 1 ? "end" : "middle"}
            className="tnum"
          >
            {formatTime(data.points[i]?.at ?? "")}
          </text>
        ))}
        {hp && hover !== null ? (
          <line
            x1={x(hover)}
            x2={x(hover)}
            y1={PAD.t}
            y2={Y2 + H2}
            stroke="var(--foreground)"
            opacity={0.35}
            strokeDasharray="2 3"
          />
        ) : null}
      </svg>
      {hp && hover !== null ? (
        <div
          role="status"
          className="pointer-events-none absolute top-2 z-10 min-w-44 rounded-xl border border-border bg-overlay p-3 text-xs shadow-lg"
          style={{ left: `${Math.min(68, (x(hover) / W) * 100)}%` }}
        >
          <div className="mb-1 font-semibold tnum">{formatTime(hp.at)}</div>
          <Row color="var(--rep-target)" label={t.report.legendTarget} value={nf(hp.target)} />
          <Row color="var(--rep-eff)" label={t.report.legendEffective} value={nf(hp.effective)} />
          <Row color="var(--rep-queue)" label={t.report.legendQueue} value={nf(hp.queueSize)} />
        </div>
      ) : null}
    </div>
  );
}

function Row({ color, label, value }: { color: string; label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-4">
      <span className="flex items-center gap-1.5">
        <span className="size-2 rounded-sm" style={{ background: color }} aria-hidden />
        {label}
      </span>
      <span className="tnum">{value}</span>
    </div>
  );
}

/** Legend with a dash/solid swatch so target and effective differ by more than colour. */
export function ReportLegend() {
  const item = (color: string, label: string, dash?: boolean) => (
    <li className="flex items-center gap-2 text-sm">
      <svg width="22" height="8" aria-hidden>
        <title>{label}</title>
        <line
          x1="0"
          x2="22"
          y1="4"
          y2="4"
          stroke={color}
          strokeWidth="2.5"
          strokeDasharray={dash ? "5 3" : undefined}
        />
      </svg>
      <span className="text-muted">{label}</span>
    </li>
  );
  return (
    <ul className="flex flex-wrap gap-x-6 gap-y-1">
      {item("var(--rep-eff)", t.report.legendEffective)}
      {item("var(--rep-target)", t.report.legendTarget, true)}
      {item("var(--rep-queue)", t.report.legendQueue)}
    </ul>
  );
}
