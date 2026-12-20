import type { AbuseReason } from "@flowgate/protocol";
import { useState } from "react";
import { t } from "../i18n/index.ts";
import { ABUSE_REASONS, type AbuseChartData, niceMax } from "../lib/abuse.ts";
import { formatTime } from "../lib/datetime.ts";
import { nf } from "./common.tsx";

export const REASON_COLOR: Record<AbuseReason, string> = {
  rule_blocked: "var(--abuse-1)",
  pow_failed: "var(--abuse-2)",
  captcha_failed: "var(--abuse-3)",
  rate_limited: "var(--abuse-4)",
  challenge_reuse: "var(--abuse-5)",
};

const W = 800;
const H = 240;
const PAD = { l: 48, r: 8, t: 8, b: 24 };

/**
 * Stacked bar chart of abuse events per time bucket. Decorative to assistive tech (`role="img"`
 * with a summary label): the parent offers the same numbers as a table. The time axis stays
 * left-to-right in RTL (time is not text), so the SVG is wrapped in `dir="ltr"`.
 */
export function StackedBars({ data, label }: { data: AbuseChartData; label: string }) {
  const [hover, setHover] = useState<number | null>(null);
  const n = data.buckets.length;
  const max = niceMax(data.peak);
  const plotW = W - PAD.l - PAD.r;
  const plotH = H - PAD.t - PAD.b;
  const slot = n > 0 ? plotW / n : plotW;
  const barW = Math.max(1, slot - Math.min(2, slot * 0.25));
  const y = (v: number) => PAD.t + plotH - (v / max) * plotH;
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => Math.round(max * f));
  const xTicks = n > 0 ? [0, 0.25, 0.5, 0.75].map((f) => Math.floor(n * f)) : [];
  const hb = hover === null ? null : data.buckets[hover];

  return (
    <div className="relative" dir="ltr">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label={label}
        className="block h-auto w-full"
        onMouseLeave={() => setHover(null)}
      >
        {ticks.map((v) => (
          <g key={v}>
            <line
              x1={PAD.l}
              x2={W - PAD.r}
              y1={y(v)}
              y2={y(v)}
              stroke="var(--border)"
              strokeWidth={1}
              opacity={v === 0 ? 1 : 0.6}
            />
            <text
              x={PAD.l - 6}
              y={y(v) + 4}
              textAnchor="end"
              fontSize={11}
              fill="var(--muted)"
              className="tnum"
            >
              {nf(v)}
            </text>
          </g>
        ))}
        {xTicks.map((i) => (
          <text
            key={i}
            x={PAD.l + i * slot}
            y={H - 6}
            fontSize={11}
            fill="var(--muted)"
            className="tnum"
          >
            {formatTime(data.buckets[i]?.start ?? "")}
          </text>
        ))}
        {data.buckets.map((b, i) => {
          let acc = 0;
          return (
            <g key={b.start} opacity={hover === null || hover === i ? 1 : 0.55}>
              {ABUSE_REASONS.map((r) => {
                const c = b.counts[r];
                if (c <= 0) return null;
                const top = y(acc + c);
                const h = y(acc) - top;
                acc += c;
                return (
                  <rect
                    key={r}
                    x={PAD.l + i * slot + (slot - barW) / 2}
                    y={top}
                    width={barW}
                    height={Math.max(0, h)}
                    fill={REASON_COLOR[r]}
                    stroke="var(--surface)"
                    strokeWidth={1}
                  />
                );
              })}
              {/* biome-ignore lint/a11y/noStaticElementInteractions: hover is an enhancement; the table view carries the same numbers */}
              <rect
                x={PAD.l + i * slot}
                y={PAD.t}
                width={slot}
                height={plotH}
                fill="transparent"
                onMouseEnter={() => setHover(i)}
              />
            </g>
          );
        })}
      </svg>
      {hb && hover !== null ? (
        <div
          role="status"
          className="pointer-events-none absolute top-2 z-10 min-w-44 rounded-xl border border-border bg-overlay p-3 text-xs shadow-lg"
          style={{ left: `${Math.min(70, ((PAD.l + hover * slot) / W) * 100)}%` }}
        >
          <div className="mb-1 font-semibold tnum">{formatTime(hb.start)}</div>
          {ABUSE_REASONS.filter((r) => hb.counts[r] > 0).map((r) => (
            <div key={r} className="flex items-center justify-between gap-4">
              <span className="flex items-center gap-1.5">
                <span
                  className="size-2 rounded-sm"
                  style={{ background: REASON_COLOR[r] }}
                  aria-hidden
                />
                {t.abuse.reasons[r]}
              </span>
              <span className="tnum">{nf(hb.counts[r])}</span>
            </div>
          ))}
          <div className="mt-1 flex justify-between gap-4 border-t border-border pt-1 font-medium">
            <span>{t.abuse.total}</span>
            <span className="tnum">{nf(hb.total)}</span>
          </div>
        </div>
      ) : null}
    </div>
  );
}
