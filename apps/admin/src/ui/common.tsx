import type { RoomPhase, RoomStatus } from "@flowgate/protocol";
import { Button, Chip } from "@heroui/react";
import type { ReactNode } from "react";
import { t } from "../i18n/index.ts";
import { sparklinePath } from "../lib/live.ts";

type ChipColor = "default" | "accent" | "success" | "warning" | "danger";

const PHASE_COLOR: Record<RoomPhase | "none", ChipColor> = {
  idle: "default",
  pre: "accent",
  queue: "success",
  paused: "warning",
  post: "default",
  dormant: "default",
  none: "default",
};

export function PhaseChip({ phase }: { phase: RoomPhase | null }) {
  const key = phase ?? "none";
  return (
    <Chip color={PHASE_COLOR[key]} variant="soft" size="sm">
      {phase === "queue" ? (
        <span className="fg-pulse size-1.5 rounded-full bg-success" aria-hidden />
      ) : null}
      <Chip.Label>{t.rooms.phase[key]}</Chip.Label>
    </Chip>
  );
}

export function StatusChip({ status }: { status: RoomStatus }) {
  return (
    <Chip color={status === "published" ? "success" : "default"} variant="soft" size="sm">
      {t.rooms.status[status]}
    </Chip>
  );
}

export function PageHeader({
  title,
  subtitle,
  actions,
  badge,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  badge?: ReactNode;
}) {
  return (
    <header className="mb-6 flex flex-wrap items-start justify-between gap-4">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
          {badge}
        </div>
        {subtitle ? <p className="mt-1 text-sm text-muted">{subtitle}</p> : null}
      </div>
      {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
    </header>
  );
}

export function ErrorState({ error, onRetry }: { error: Error; onRetry?: () => void }) {
  return (
    <div role="alert" className="rounded-2xl border border-danger/30 bg-danger/5 p-6 text-sm">
      <p className="font-medium text-danger">{t.common.loadFailed}</p>
      <p className="mt-1 text-muted">{error.message}</p>
      {onRetry ? (
        <Button className="mt-3" size="sm" variant="outline" onPress={onRetry}>
          {t.common.retry}
        </Button>
      ) : null}
    </div>
  );
}

export function LoadingBlock({ label = t.common.loading }: { label?: string }) {
  return (
    <div className="flex items-center gap-2 py-10 text-sm text-muted" role="status">
      <span className="fg-pulse size-2 rounded-full bg-accent" aria-hidden />
      {label}
    </div>
  );
}

export function Sparkline({
  values,
  tone = "accent",
  label,
  height = 56,
}: {
  values: (number | null)[];
  tone?: "accent" | "success" | "warning";
  label: string;
  height?: number;
}) {
  const w = 240;
  const p = sparklinePath(values, w, height);
  const color = `var(--${tone})`;
  return (
    <svg
      viewBox={`0 0 ${w} ${height}`}
      preserveAspectRatio="none"
      role="img"
      aria-label={label}
      className="block w-full"
      style={{ height }}
    >
      {p ? (
        <>
          <path d={p.area} fill={color} opacity={0.14} />
          <path
            d={p.line}
            fill="none"
            stroke={color}
            strokeWidth={2}
            vectorEffect="non-scaling-stroke"
          />
        </>
      ) : null}
    </svg>
  );
}

export function Field({ children }: { children: ReactNode }) {
  return <div className="flex flex-col gap-1">{children}</div>;
}

export const nf = (n: number) => new Intl.NumberFormat("en-US").format(Math.round(n));
