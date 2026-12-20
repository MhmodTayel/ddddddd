import type { RoomDetail, RoomLive, RoomStatsPoint } from "@flowgate/protocol";
import {
  Alert,
  Breadcrumbs,
  Button,
  Card,
  Chip,
  Drawer,
  Label,
  Meter,
  Slider,
} from "@heroui/react";
import { useState } from "react";
import { useAdmin, useNotify } from "../hooks/admin.tsx";
import { useAsync } from "../hooks/useAsync.ts";
import { usePolling } from "../hooks/usePolling.ts";
import { getLang, localized, t } from "../i18n/index.ts";
import { formatTime } from "../lib/datetime.ts";
import {
  type ControllerHealth,
  controllerHealth,
  deriveKpis,
  formatDuration,
} from "../lib/live.ts";
import { navigate } from "../lib/router.ts";
import { ErrorState, LoadingBlock, nf, PageHeader, PhaseChip, Sparkline } from "../ui/common.tsx";
import { ConfirmDialog, TextAreaInput } from "../ui/controls.tsx";
import { DataTable } from "../ui/DataTable.tsx";
import { VisitorSupport } from "./VisitorSupport.tsx";

const HEALTH_COLOR: Record<ControllerHealth, "success" | "warning" | "danger" | "default"> = {
  ok: "success",
  slow: "warning",
  stale: "danger",
  none: "default",
};

function Kpi({
  label,
  value,
  sub,
  children,
}: {
  label: string;
  value: string;
  sub: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <Card className="gap-2">
      <Card.Content className="flex flex-col gap-1">
        <span className="text-sm text-muted">{label}</span>
        <span className="tnum text-3xl font-semibold tracking-tight" aria-live="off">
          <bdi dir="ltr">{value}</bdi>
        </span>
        <span className="text-xs text-muted">{sub}</span>
        <div className="mt-2 -mx-1">{children}</div>
      </Card.Content>
    </Card>
  );
}

export function LiveRoom({ id }: { id: string }) {
  const { client, can } = useAdmin();
  const notify = useNotify();
  const room = useAsync<RoomDetail>(() => client.getRoom(id), [id]);
  const [live, setLive] = useState<RoomLive | null>(null);
  const [stats, setStats] = useState<RoomStatsPoint[]>([]);
  const [pollErr, setPollErr] = useState(false);

  usePolling(async () => {
    try {
      setLive(await client.getLive(id));
      setPollErr(false);
    } catch {
      setPollErr(true);
    }
  }, 2000);
  usePolling(async () => {
    try {
      setStats(await client.getStats(id));
    } catch {
      // the live poll surfaces connectivity problems
    }
  }, 10_000);

  const [outflow, setOutflow] = useState<number | null>(null);
  const [confirm, setConfirm] = useState<"outflow" | "end" | null>(null);
  const [drawer, setDrawer] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ en: string; ar: string } | null>(null);

  if (room.error) return <ErrorState error={room.error} onRetry={room.reload} />;
  if (!room.data || !live) return <LoadingBlock />;
  const draft = room.data.draft;
  const target = outflow ?? draft.outflowPerMin;
  const k = deriveKpis(live, stats);
  const health = controllerHealth(live, draft.tickMs);
  const op = can("rooms.operate");
  const sliderMax = Math.max(10_000, Math.ceil((draft.outflowPerMin * 2) / 1000) * 1000);

  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    try {
      await fn();
      notify.ok(ok);
      room.reload();
      setConfirm(null);
      setDrawer(false);
    } catch (e) {
      notify.error(e);
    } finally {
      setBusy(false);
    }
  };

  const phase = live.phase;
  const queueSeries = stats.map((s) => s.queueSize);

  return (
    <>
      <Breadcrumbs className="mb-3">
        <Breadcrumbs.Item href="#/rooms">{t.live.back}</Breadcrumbs.Item>
        <Breadcrumbs.Item>{localized(draft.displayName)}</Breadcrumbs.Item>
      </Breadcrumbs>
      <PageHeader
        title={localized(draft.displayName)}
        badge={<PhaseChip phase={phase} />}
        subtitle={
          <>
            {live.t0At ? (
              <>
                {t.live.started} <bdi>{formatTime(new Date(live.t0At).toISOString())}</bdi> ·{" "}
              </>
            ) : null}
            {t.live.config}{" "}
            <bdi>
              {room.data.publishedVersion ? t.common.version(room.data.publishedVersion) : "—"}
            </bdi>
            {live.controller ? (
              <>
                {" · "}
                <bdi>{live.controller.holder}</bdi>, {t.live.epoch}{" "}
                <bdi>{live.controller.epoch}</bdi>
              </>
            ) : null}
            {` · ${t.live.instance} `}
            <bdi>{live.redisInstance}</bdi>
          </>
        }
        actions={
          <>
            <Button variant="ghost" onPress={() => navigate("rooms", id)}>
              {t.rooms.edit}
            </Button>
            <Button
              variant="secondary"
              isDisabled={!op}
              onPress={() => {
                setMsg(draft.message ?? { en: "", ar: "" });
                setDrawer(true);
              }}
            >
              {t.live.broadcast}
            </Button>
            {phase === "paused" ? (
              <Button
                variant="outline"
                isDisabled={!op}
                isPending={busy}
                onPress={() =>
                  void run(() => client.sendCommand(id, { cmd: "resume" }), t.live.toastResume)
                }
              >
                {t.live.resume}
              </Button>
            ) : (
              <Button
                variant="outline"
                isDisabled={!op || phase !== "queue"}
                isPending={busy}
                onPress={() =>
                  void run(() => client.sendCommand(id, { cmd: "pause" }), t.live.toastPause)
                }
              >
                {t.live.pause}
              </Button>
            )}
            <Button
              variant="danger-soft"
              isDisabled={!can("rooms.end") || phase === "post"}
              onPress={() => setConfirm("end")}
            >
              {t.live.end}
            </Button>
          </>
        }
      />
      {live.statePublished ? null : (
        <Alert status="danger" className="mb-4" role="alert">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>{t.live.unavailableTitle}</Alert.Title>
            <Alert.Description>{t.live.unavailableBody}</Alert.Description>
          </Alert.Content>
        </Alert>
      )}
      {pollErr ? (
        <Alert status="warning" className="mb-4">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>{t.live.pollError}</Alert.Title>
          </Alert.Content>
        </Alert>
      ) : null}

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Kpi
          label={t.live.waiting}
          value={nf(k.waiting)}
          sub={
            <>
              {t.live.cohort} <bdi>{nf(k.cohortWaiting)}</bdi> · {t.live.fifo}{" "}
              <bdi>{nf(k.fifoWaiting)}</bdi>
            </>
          }
        >
          <Sparkline values={queueSeries} label={t.live.queueSeries} />
        </Kpi>
        <Kpi
          label={t.live.admitted}
          value={nf(k.admittedPerMin)}
          sub={
            <>
              {t.live.target} <bdi>{nf(k.targetPerMin)}</bdi> · {t.live.redeemed}{" "}
              <bdi>{nf(live.redeemed)}</bdi>
            </>
          }
        >
          <Sparkline
            values={stats.map((s) => s.outflowEff)}
            tone="success"
            label={t.live.admittedSeries}
          />
        </Kpi>
        <Kpi
          label={t.live.theta}
          value={`${k.thetaPct.toFixed(1)} %`}
          sub={
            <>
              <bdi dir="ltr">
                {nf(live.admittedCohort)} / {nf(live.cohortN)}
              </bdi>{" "}
              · {t.live.cancelled} <bdi>{nf(live.cancelled)}</bdi>
            </>
          }
        >
          <Meter value={k.thetaPct} aria-label={t.live.theta} className="px-1">
            <Meter.Track>
              <Meter.Fill />
            </Meter.Track>
          </Meter>
          <Sparkline
            values={stats.map((s) => s.redeemed)}
            tone="warning"
            label={t.live.redeemSeries}
            height={34}
          />
        </Kpi>
        <Kpi
          label={t.live.cleared}
          value={`≈ ${formatDuration(k.clearedInMin)}`}
          sub={t.live.atCurrent}
        >
          <Sparkline values={queueSeries} label={t.live.queueSeries} />
        </Kpi>
      </div>

      <div className="mt-4 grid gap-4 lg:grid-cols-[2fr_1fr]">
        <Card>
          <Card.Header>
            <Card.Title>{t.live.outflowTitle}</Card.Title>
            <Card.Description>{t.live.outflowHelp}</Card.Description>
          </Card.Header>
          <Card.Content className="flex flex-col gap-4">
            <Slider
              value={target}
              onChange={(v) => setOutflow(v as number)}
              minValue={100}
              maxValue={sliderMax}
              step={100}
              isDisabled={!op}
              formatOptions={{ useGrouping: true }}
              aria-label={t.live.maxOutflow}
            >
              <Label>{t.live.maxOutflow}</Label>
              <Slider.Output />
              <Slider.Track>
                <Slider.Fill />
                <Slider.Thumb />
              </Slider.Track>
            </Slider>
            <div className="flex items-center justify-between gap-3">
              <span className="text-sm text-muted">
                {t.live.current}:{" "}
                <span className="tnum font-medium text-foreground">{nf(draft.outflowPerMin)}</span>{" "}
                {t.common.perMin}
              </span>
              <Button
                variant="primary"
                isDisabled={!op || target === draft.outflowPerMin}
                onPress={() => setConfirm("outflow")}
              >
                {t.live.apply}
              </Button>
            </div>
          </Card.Content>
        </Card>
        <Card>
          <Card.Header>
            <Card.Title>{t.live.healthTitle}</Card.Title>
            <Card.Description>{t.live.healthSub}</Card.Description>
          </Card.Header>
          <Card.Content className="flex flex-col gap-4">
            <Meter value={k.bucketPct} color="accent">
              <Label>{t.live.redeemBucket}</Label>
              <Meter.Output />
              <Meter.Track>
                <Meter.Fill />
              </Meter.Track>
            </Meter>
            <div className="flex items-center justify-between gap-2 text-sm">
              <span className="font-medium">{t.live.controller}</span>
              <Chip color={HEALTH_COLOR[health]} variant="soft" size="sm">
                {t.live.health[health]}
              </Chip>
            </div>
            <p className="-mt-3 text-xs text-muted">
              {live.tickAgeMs !== null ? t.live.tickAge(live.tickAgeMs) : "—"}
            </p>
          </Card.Content>
        </Card>
      </div>

      {can("visitors.read") ? <VisitorSupport rid={id} /> : null}

      <Card className="mt-4">
        <Card.Header>
          <Card.Title>{t.live.stats}</Card.Title>
        </Card.Header>
        <Card.Content>
          <DataTable<RoomStatsPoint>
            label={t.live.stats}
            rows={[...stats].reverse().slice(0, 12)}
            rowKey={(r) => r.minute}
            empty={t.live.noStats}
            columns={[
              {
                id: "minute",
                label: t.live.colMinute,
                isRowHeader: true,
                sortValue: (r) => Date.parse(r.minute),
                render: (r) => <span className="tnum">{formatTime(r.minute)}</span>,
              },
              {
                id: "queue",
                label: t.live.colQueue,
                sortValue: (r) => r.queueSize,
                render: (r) => (
                  <span className="tnum">{r.queueSize === null ? "—" : nf(r.queueSize)}</span>
                ),
              },
              {
                id: "enq",
                label: t.live.colEnq,
                sortValue: (r) => r.enqueued,
                render: (r) => <span className="tnum">{nf(r.enqueued)}</span>,
              },
              {
                id: "eff",
                label: t.live.colEff,
                sortValue: (r) => r.outflowEff,
                render: (r) => (
                  <span className="tnum">{r.outflowEff === null ? "—" : nf(r.outflowEff)}</span>
                ),
              },
              {
                id: "target",
                label: t.live.colTarget,
                sortValue: (r) => r.outflowTarget,
                render: (r) => (
                  <span className="tnum">
                    {r.outflowTarget === null ? "—" : nf(r.outflowTarget)}
                  </span>
                ),
              },
              {
                id: "thr",
                label: t.live.colThrottled,
                sortValue: (r) => r.redeemThrottled,
                render: (r) => (
                  <Chip
                    size="sm"
                    variant="soft"
                    color={r.redeemThrottled > 100 ? "warning" : "success"}
                  >
                    {r.redeemThrottled > 100
                      ? t.live.throttledN(nf(r.redeemThrottled))
                      : t.common.ok}
                  </Chip>
                ),
              },
            ]}
          />
        </Card.Content>
      </Card>

      <ConfirmDialog
        isOpen={confirm === "outflow"}
        onOpenChange={(o) => !o && setConfirm(null)}
        title={t.live.outflowConfirmTitle(nf(target))}
        confirmLabel={t.live.apply}
        isPending={busy}
        onConfirm={() =>
          run(
            () => client.setOutflow(id, { perMin: target }).then(() => setOutflow(null)),
            t.live.toastOutflow(nf(target)),
          )
        }
      >
        <p className="text-sm text-muted">
          {t.live.outflowConfirmBody(nf(draft.outflowPerMin), nf(target))} {t.live.outflowHelp}
        </p>
      </ConfirmDialog>
      <ConfirmDialog
        isOpen={confirm === "end"}
        onOpenChange={(o) => !o && setConfirm(null)}
        title={t.live.endTitle}
        status="danger"
        confirmLabel={t.live.endConfirm}
        isPending={busy}
        onConfirm={() => run(() => client.sendCommand(id, { cmd: "post" }), t.live.toastEnd)}
      >
        <p className="text-sm text-muted">{t.live.endBody}</p>
      </ConfirmDialog>

      <Drawer>
        <Drawer.Backdrop isOpen={drawer} onOpenChange={setDrawer}>
          <Drawer.Content placement={getLang() === "ar" ? "left" : "right"}>
            <Drawer.Dialog>
              <Drawer.CloseTrigger />
              <Drawer.Header>
                <Drawer.Heading>{t.live.broadcastTitle}</Drawer.Heading>
              </Drawer.Header>
              <Drawer.Body className="flex flex-col gap-4">
                <TextAreaInput
                  label={t.live.english}
                  value={msg?.en ?? ""}
                  onChange={(en) => setMsg({ en, ar: msg?.ar ?? "" })}
                  rows={3}
                  dir="ltr"
                />
                <TextAreaInput
                  label={t.live.arabic}
                  value={msg?.ar ?? ""}
                  onChange={(ar) => setMsg({ en: msg?.en ?? "", ar })}
                  rows={3}
                  dir="rtl"
                />
                <p className="text-xs text-muted">{t.fields.messageHelp}</p>
              </Drawer.Body>
              <Drawer.Footer>
                <Button
                  variant="tertiary"
                  isDisabled={busy || !draft.message}
                  onPress={() =>
                    void run(
                      () => client.setBroadcast(id, { message: null }),
                      t.live.toastBroadcastCleared,
                    )
                  }
                >
                  {t.live.broadcastClear}
                </Button>
                <Button
                  variant="primary"
                  isPending={busy}
                  isDisabled={!msg || (!msg.en.trim() && !msg.ar.trim())}
                  onPress={() =>
                    void run(() => client.setBroadcast(id, { message: msg }), t.live.toastBroadcast)
                  }
                >
                  {t.live.broadcastSend}
                </Button>
              </Drawer.Footer>
            </Drawer.Dialog>
          </Drawer.Content>
        </Drawer.Backdrop>
      </Drawer>
    </>
  );
}
