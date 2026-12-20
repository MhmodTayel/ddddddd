import type { BackendHealth, DynamicOutflowConfig } from "@flowgate/protocol";
import { Alert, Chip } from "@heroui/react";
import { useState } from "react";
import { useAdmin } from "../hooks/admin.tsx";
import { usePolling } from "../hooks/usePolling.ts";
import { t } from "../i18n/index.ts";
import { type HealthVerdict, judgeBackend } from "../lib/backendHealth.ts";
import { nf } from "./common.tsx";

const COLOR: Record<HealthVerdict, "success" | "danger" | "warning" | "default"> = {
  ok: "success",
  breach: "danger",
  stale: "warning",
  nodata: "default",
};

const POLL_MS = 15_000;

/**
 * Latest p95 / error rate / age of the back end named by `cfg`, judged against its SLO
 * (`GET /backend-health`, polled). A stale report is highlighted: the controller holds the outflow.
 */
export function BackendHealthPanel({
  cfg,
  roomId,
}: {
  cfg: DynamicOutflowConfig;
  roomId?: string | undefined;
}) {
  const { client } = useAdmin();
  const [list, setList] = useState<BackendHealth[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  usePolling(async () => {
    try {
      setList(await client.listBackendHealth());
      setFailed(false);
    } catch {
      setFailed(true);
    }
    setNow(Date.now());
  }, POLL_MS);

  const backend = cfg.backend.trim();
  if (!backend) return null;
  const view = judgeBackend(list, { ...cfg, backend }, now);
  const h = view.health;
  const others = (h?.roomIds ?? []).filter((id) => id !== roomId);
  const stale = view.verdict === "stale";
  const age = view.ageSec === null ? t.common.none : t.backendHealth.ageSec(view.ageSec);

  return (
    <section
      aria-labelledby="bh-title"
      data-verdict={view.verdict}
      className={`flex flex-col gap-3 rounded-2xl border p-5 ${
        stale ? "border-warning/60 bg-warning/10" : "border-border"
      }`}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 id="bh-title" className="text-sm font-semibold">
            {t.backendHealth.title}
          </h3>
          <p className="text-sm text-muted">{t.backendHealth.subtitle}</p>
        </div>
        {list || failed ? (
          <Chip color={COLOR[view.verdict]} variant="soft" size="sm">
            <Chip.Label>{t.backendHealth.verdict[view.verdict]}</Chip.Label>
          </Chip>
        ) : null}
      </div>
      {failed && !list ? (
        <p role="alert" className="text-sm text-danger">
          {t.backendHealth.unavailable}
        </p>
      ) : null}
      {h ? (
        <dl className="grid grid-cols-2 gap-4 sm:grid-cols-4">
          <Stat label={t.backendHealth.backend}>
            <bdi dir="ltr" className="font-mono text-sm">
              {h.backend}
            </bdi>
          </Stat>
          <Stat label={t.backendHealth.p95} bad={view.p95Ok === false}>
            <bdi dir="ltr" className="tnum">
              {nf(h.p95Ms)} ms
            </bdi>
          </Stat>
          <Stat label={t.backendHealth.errorRate} bad={view.errorOk === false}>
            <span className="tnum">{(h.errorRate * 100).toFixed(2)}%</span>
          </Stat>
          <Stat label={t.backendHealth.reported} bad={stale}>
            <span className="tnum">{age}</span>
          </Stat>
        </dl>
      ) : null}
      {h ? (
        <p className="text-xs text-muted">
          {t.backendHealth.slo(cfg.sloP95Ms, `${(cfg.sloErrorRate * 100).toFixed(2)}%`)} ·{" "}
          {t.backendHealth.draftNote}
        </p>
      ) : null}
      {stale ? (
        <Alert status="warning">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Description>
              {t.backendHealth.staleHelp(age, cfg.staleAfterSec)}
            </Alert.Description>
          </Alert.Content>
        </Alert>
      ) : null}
      {view.verdict === "nodata" && list ? (
        <p className="text-sm text-muted">{t.backendHealth.nodataHelp(backend)}</p>
      ) : null}
      {others.length > 0 ? (
        <p className="text-xs text-muted">{t.backendHealth.others(others.join(", "))}</p>
      ) : null}
    </section>
  );
}

function Stat({
  label,
  bad,
  children,
}: {
  label: string;
  bad?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div>
      <dt className="text-xs text-muted">{label}</dt>
      <dd className={`mt-0.5 text-lg font-semibold ${bad ? "text-danger" : ""}`}>{children}</dd>
    </div>
  );
}
