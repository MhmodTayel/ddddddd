import type { VisitorLookup, VisitorStatus } from "@flowgate/protocol";
import { Button, Card, Chip, Form } from "@heroui/react";
import { useState } from "react";
import { AdminApiError } from "../client/problem.ts";
import { useAdmin, useNotify } from "../hooks/admin.tsx";
import { t } from "../i18n/index.ts";
import { formatDateTime } from "../lib/datetime.ts";
import { nf } from "../ui/common.tsx";
import { ConfirmDialog, TextAreaInput, TextInput } from "../ui/controls.tsx";

const STATUS_COLOR: Record<VisitorStatus, "success" | "warning" | "danger" | "default" | "accent"> =
  {
    waiting: "accent",
    eligible: "success",
    redeemed: "default",
    cancelled: "danger",
    expired: "warning",
    unknown: "default",
  };

const CANCELLABLE: readonly VisitorStatus[] = ["waiting", "eligible"];

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="text-xs text-muted">{label}</dt>
      <dd className="text-sm font-medium">{children}</dd>
    </div>
  );
}

/** Support tool inside a room: queue ID → status card, and cancel with a mandatory reason. */
export function VisitorSupport({ rid }: { rid: string }) {
  const { client, can } = useAdmin();
  const notify = useNotify();
  const [qid, setQid] = useState("");
  const [found, setFound] = useState<VisitorLookup | null>(null);
  const [miss, setMiss] = useState(false);
  const [busy, setBusy] = useState(false);
  const [cancelOpen, setCancelOpen] = useState(false);
  const [reason, setReason] = useState("");

  const lookup = async () => {
    const id = qid.trim();
    if (!id) return;
    setBusy(true);
    setMiss(false);
    try {
      setFound(await client.lookupVisitor(rid, id));
    } catch (e) {
      setFound(null);
      if (e instanceof AdminApiError && e.status === 404) setMiss(true);
      else notify.error(e);
    } finally {
      setBusy(false);
    }
  };

  const cancel = async () => {
    if (!found) return;
    setBusy(true);
    try {
      setFound(await client.cancelVisitor(rid, found.qid, { reason: reason.trim() }));
      notify.ok(t.visitors.cancelled);
      setCancelOpen(false);
      setReason("");
    } catch (e) {
      notify.error(e);
    } finally {
      setBusy(false);
    }
  };

  const canCancel = can("visitors.cancel");
  return (
    <Card className="mt-4">
      <Card.Header>
        <Card.Title>{t.visitors.title}</Card.Title>
        <Card.Description>{t.visitors.help}</Card.Description>
      </Card.Header>
      <Card.Content className="flex flex-col gap-4">
        <Form
          className="flex flex-wrap items-end gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            void lookup();
          }}
        >
          <TextInput
            label={t.visitors.qid}
            value={qid}
            onChange={setQid}
            placeholder={t.visitors.qidPlaceholder}
            dir="ltr"
            className="min-w-72 flex-1"
          />
          <Button type="submit" variant="primary" isPending={busy} isDisabled={!qid.trim()}>
            {t.visitors.lookup}
          </Button>
        </Form>
        {miss ? <p className="text-sm text-muted">{t.visitors.notFound}</p> : null}
        {found ? (
          <section
            aria-label={t.visitors.title}
            className="rounded-2xl border border-border bg-default/40 p-4"
          >
            <div className="mb-3 flex flex-wrap items-center gap-3">
              <Chip color={STATUS_COLOR[found.status]} variant="soft">
                {t.visitors.statuses[found.status]}
              </Chip>
              <code className="text-xs text-muted" dir="ltr">
                {found.qid}
              </code>
            </div>
            <dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              <Row label={t.visitors.lane}>{found.lane ? t.visitors.lanes[found.lane] : "—"}</Row>
              <Row label={t.visitors.usersAhead}>
                <span className="tnum">
                  {found.usersAhead === null ? "—" : nf(found.usersAhead)}
                </span>
              </Row>
              <Row label={t.visitors.eligibleUntil}>
                <span dir="ltr" className="tnum">
                  {formatDateTime(found.eligibleUntil)}
                </span>
              </Row>
              <Row label={t.visitors.joinedAt}>
                <span dir="ltr" className="tnum">
                  {formatDateTime(found.joinedAt)}
                </span>
              </Row>
            </dl>
            <p className="mt-3 text-xs text-muted">
              {found.identityBound ? t.visitors.identityBound : t.visitors.identityFree}
            </p>
            <div className="mt-4 flex items-center gap-3">
              <Button
                variant="danger-soft"
                isDisabled={!canCancel || !CANCELLABLE.includes(found.status)}
                onPress={() => setCancelOpen(true)}
              >
                {t.visitors.cancel}
              </Button>
              {!canCancel ? (
                <span className="text-xs text-muted">{t.common.noPermission}</span>
              ) : !CANCELLABLE.includes(found.status) ? (
                <span className="text-xs text-muted">{t.visitors.notCancellable}</span>
              ) : null}
            </div>
          </section>
        ) : null}
      </Card.Content>
      <ConfirmDialog
        isOpen={cancelOpen}
        onOpenChange={(o) => {
          setCancelOpen(o);
          if (!o) setReason("");
        }}
        title={t.visitors.cancelTitle}
        status="danger"
        confirmLabel={t.visitors.cancelConfirm}
        isPending={busy}
        isDisabled={!reason.trim()}
        onConfirm={cancel}
      >
        <p className="mb-4 text-sm text-muted">{t.visitors.cancelBody}</p>
        <TextAreaInput
          label={t.visitors.reason}
          help={t.visitors.reasonHelp}
          value={reason}
          onChange={setReason}
          rows={3}
        />
      </ConfirmDialog>
    </Card>
  );
}
