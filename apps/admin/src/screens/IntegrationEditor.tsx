import type { IntegrationDetail, IntegrationVersionSummary } from "@flowgate/protocol";
import { Alert, Breadcrumbs, Button, Card, Chip } from "@heroui/react";
import { useMemo, useState } from "react";
import { AdminApiError } from "../client/problem.ts";
import {
  buildIntegrationPatch,
  describeRule,
  type FormState,
  KID_RE,
  normalizeRules,
  toForm,
  validateRules,
} from "../forms/integration.ts";
import { useAdmin, useNotify } from "../hooks/admin.tsx";
import { useAsync } from "../hooks/useAsync.ts";
import { localized, t } from "../i18n/index.ts";
import { formatDateTime } from "../lib/datetime.ts";
import { ErrorState, LoadingBlock, PageHeader } from "../ui/common.tsx";
import { ConfirmDialog, TextInput } from "../ui/controls.tsx";
import { DataTable } from "../ui/DataTable.tsx";
import { KeyRevealDialog } from "../ui/KeyReveal.tsx";
import { RulesBuilder } from "./RulesBuilder.tsx";

export function IntegrationEditor({ id }: { id: string }) {
  const { client } = useAdmin();
  const detail = useAsync(() => client.getIntegration(id), [id]);
  const versions = useAsync(() => client.listIntegrationVersions(id), [id]);
  const rooms = useAsync(async () => (await client.listRooms()).items, []);
  const layouts = useAsync(async () => (await client.listLayouts()).items, []);
  const [epoch, setEpoch] = useState(0);
  if (detail.error) return <ErrorState error={detail.error} onRetry={detail.reload} />;
  if (!detail.data || !versions.data) return <LoadingBlock />;
  return (
    <Body
      key={`${id}:${epoch}`}
      detail={detail.data}
      versions={versions.data}
      rooms={(rooms.data ?? []).map((r) => ({
        id: r.id,
        label: `${localized(r.displayName)} (${r.id})`,
      }))}
      layouts={(layouts.data ?? []).map((l) => ({ id: l.id, label: l.name }))}
      onDetail={detail.setData}
      reloadVersions={versions.reload}
      onReload={async () => {
        detail.setData(await client.getIntegration(id));
        setEpoch((n) => n + 1);
      }}
    />
  );
}

function Body({
  detail,
  versions,
  rooms,
  layouts,
  onDetail,
  reloadVersions,
  onReload,
}: {
  detail: IntegrationDetail;
  versions: IntegrationVersionSummary[];
  rooms: { id: string; label: string }[];
  layouts: { id: string; label: string }[];
  onDetail: (d: IntegrationDetail) => void;
  reloadVersions: () => void;
  onReload: () => Promise<void>;
}) {
  const { client, can } = useAdmin();
  const notify = useNotify();
  const [f, setF] = useState<FormState>(() => toForm(detail));
  const [attempted, setAttempted] = useState(false);
  const [busy, setBusy] = useState<"save" | "publish" | "rotate" | null>(null);
  const [conflict, setConflict] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<"publish" | "rotate" | null>(null);
  const [newKey, setNewKey] = useState<string | null>(null);
  const canWrite = can("integrations.write");
  const canPublish = can("integrations.publish");

  const patch = useMemo(() => buildIntegrationPatch(detail, f), [detail, f]);
  const edited = Object.keys(patch).length > 0;
  const ruleErr = useMemo(() => validateRules(f.rules), [f.rules]);
  const I = t.integrations;
  const settingsErr: Record<string, string> = {};
  if (!f.name.trim()) settingsErr.name = I.issues.required;
  if (!KID_RE.test(f.hmacKid)) settingsErr.hmacKid = I.issues.kid;
  if (!/^https:\/\/[^\s/]+\S*$/.test(f.queueBaseUrl)) settingsErr.queueBaseUrl = I.issues.https;
  const invalid = Object.keys(ruleErr).length + Object.keys(settingsErr).length > 0;
  const showErr = (k: string) => (attempted ? settingsErr[k] : undefined);

  /** Returns the saved detail, or null when blocked (already reported). */
  const save = async (): Promise<IntegrationDetail | null> => {
    setAttempted(true);
    if (invalid) {
      notify.error(I.issues.required, t.editor.fixErrors);
      return null;
    }
    try {
      const saved = await client.patchIntegration(detail.id, patch, detail.revision);
      onDetail(saved);
      setF(toForm(saved));
      setConflict(null);
      return saved;
    } catch (e) {
      if (e instanceof AdminApiError && (e.isConflict || e.isPreconditionRequired)) {
        setConflict(e.isPreconditionRequired ? t.editor.preconditionRequired : I.conflict);
      } else notify.error(e);
      return null;
    }
  };

  const onSave = async () => {
    setBusy("save");
    const saved = await save();
    setBusy(null);
    if (saved) notify.ok(I.saved);
  };

  const onPublish = async () => {
    setBusy("publish");
    try {
      if (edited && !(await save())) return;
      const res = await client.publishIntegration(detail.id);
      notify.ok(I.published(res.version));
      reloadVersions();
      onDetail(await client.getIntegration(detail.id));
    } catch (e) {
      notify.error(e);
    } finally {
      setBusy(null);
      setConfirm(null);
    }
  };

  const onRotate = async () => {
    setBusy("rotate");
    try {
      const res = await client.rotateReadKey(detail.id);
      setConfirm(null);
      setNewKey(res.readKey);
    } catch (e) {
      notify.error(e);
      setConfirm(null);
    } finally {
      setBusy(null);
    }
  };

  const set = (patch: Partial<FormState>) => setF((cur) => ({ ...cur, ...patch }));
  const ro = !canWrite;
  const dirty = detail.dirty || edited;

  return (
    <>
      <Breadcrumbs className="mb-3">
        <Breadcrumbs.Item href="#/integrations">{I.title}</Breadcrumbs.Item>
        <Breadcrumbs.Item>{detail.name}</Breadcrumbs.Item>
      </Breadcrumbs>
      <PageHeader
        title={detail.name}
        badge={
          <div className="flex items-center gap-2">
            {detail.publishedVersion ? (
              <Chip size="sm" variant="soft" color="success">
                {t.common.version(detail.publishedVersion)}
              </Chip>
            ) : (
              <Chip size="sm" variant="soft">
                {I.never}
              </Chip>
            )}
            <Chip size="sm" variant="soft" color={dirty ? "warning" : "success"}>
              {edited ? t.editor.unsaved : dirty ? I.dirty : I.clean}
            </Chip>
          </div>
        }
        subtitle={t.editor.subtitle(detail.revision, detail.publishedVersion, detail.updatedBy)}
        actions={
          <>
            <Button variant="ghost" isDisabled={!canWrite} onPress={() => setConfirm("rotate")}>
              {I.rotate}
            </Button>
            <Button
              variant="outline"
              isDisabled={!canWrite || !edited}
              isPending={busy === "save"}
              onPress={() => void onSave()}
            >
              {I.save}
            </Button>
            <Button
              variant="primary"
              isDisabled={!canPublish || (!dirty && detail.publishedVersion !== null)}
              isPending={busy === "publish"}
              onPress={() => {
                if (!invalid) return setConfirm("publish");
                setAttempted(true);
                notify.error(t.editor.fixErrors);
              }}
            >
              {I.publish}
            </Button>
          </>
        }
      />
      {conflict ? (
        <Alert status="danger" className="mb-4">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>{conflict}</Alert.Title>
            <Button size="sm" variant="outline" className="mt-2" onPress={() => void onReload()}>
              {I.reload}
            </Button>
          </Alert.Content>
        </Alert>
      ) : null}
      {ro ? (
        <Alert status="warning" className="mb-4">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>
              {I.readOnly} {t.common.readOnlyFields}
            </Alert.Title>
          </Alert.Content>
        </Alert>
      ) : null}

      <Card className="mb-4">
        <Card.Header>
          <Card.Title>{I.settings}</Card.Title>
        </Card.Header>
        <Card.Content className="grid gap-5 sm:grid-cols-2">
          <TextInput
            label={I.name}
            value={f.name}
            onChange={(name) => set({ name })}
            error={showErr("name")}
            isDisabled={ro}
          />
          <TextInput
            label={I.hmacKid}
            help={I.hmacKidHelp}
            value={f.hmacKid}
            onChange={(hmacKid) => set({ hmacKid })}
            error={showErr("hmacKid")}
            isDisabled={ro}
            dir="ltr"
          />
          <TextInput
            label={I.queueBaseUrl}
            help={I.queueBaseUrlHelp}
            value={f.queueBaseUrl}
            onChange={(queueBaseUrl) => set({ queueBaseUrl })}
            error={showErr("queueBaseUrl")}
            isDisabled={ro}
            dir="ltr"
          />
          <TextInput
            label={I.cookieDomain}
            help={I.cookieDomainHelp}
            value={f.cookieDomain}
            onChange={(cookieDomain) => set({ cookieDomain })}
            isDisabled={ro}
            dir="ltr"
          />
        </Card.Content>
      </Card>

      <Card className="mb-4">
        <Card.Header>
          <Card.Title>{I.rules}</Card.Title>
        </Card.Header>
        <Card.Content>
          <RulesBuilder
            rules={f.rules}
            onChange={(rules) => set({ rules })}
            err={attempted ? ruleErr : {}}
            ro={ro}
            rooms={rooms}
            layouts={layouts}
          />
        </Card.Content>
      </Card>

      <Card>
        <Card.Header>
          <Card.Title>{I.versions}</Card.Title>
        </Card.Header>
        <Card.Content>
          <DataTable<IntegrationVersionSummary>
            label={I.versions}
            rows={versions}
            rowKey={(v) => String(v.version)}
            empty={I.noVersions}
            initialSort={{ column: "v", direction: "descending" }}
            columns={[
              {
                id: "v",
                label: I.colVer,
                isRowHeader: true,
                sortValue: (v) => v.version,
                render: (v) => (
                  <span className="font-medium">
                    {t.common.version(v.version)}
                    {v.version === versions[0]?.version ? (
                      <Chip size="sm" variant="soft" color="success" className="ms-2">
                        {t.common.live}
                      </Chip>
                    ) : null}
                  </span>
                ),
              },
              {
                id: "at",
                label: I.colAt,
                sortValue: (v) => Date.parse(v.publishedAt),
                render: (v) => (
                  <span dir="ltr" className="tnum">
                    {formatDateTime(v.publishedAt)}
                  </span>
                ),
              },
              { id: "by", label: I.colBy, render: (v) => v.publishedBy },
              {
                id: "hash",
                label: I.colHash,
                render: (v) => (
                  <code className="text-xs text-muted" dir="ltr">
                    {v.hash.slice(0, 12)}
                  </code>
                ),
              },
            ]}
          />
        </Card.Content>
      </Card>

      <ConfirmDialog
        isOpen={confirm === "publish"}
        onOpenChange={(o) => !o && setConfirm(null)}
        title={I.publishTitle}
        confirmLabel={I.publish}
        isPending={busy === "publish"}
        onConfirm={onPublish}
      >
        <p className="text-sm text-muted">{I.publishBody}</p>
        {detail.publishedVersion === null ? (
          <p className="mt-2 text-sm font-medium">{I.publishFirst}</p>
        ) : null}
        <ol className="mt-3 flex max-h-64 list-decimal flex-col gap-2 overflow-auto rounded-xl border border-border p-3 ps-8 text-sm">
          {normalizeRules(f.rules).map((r, i) => {
            const d = describeRule(r);
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: rules are identified by their order
              <li key={i}>
                <div className="font-medium">{r.name}</div>
                {d.when.map((w) => (
                  <div key={w} className="text-xs text-muted">
                    <bdi>{w}</bdi>
                  </div>
                ))}
                <div className="text-xs">→ {d.action}</div>
              </li>
            );
          })}
        </ol>
        {edited ? <p className="mt-2 text-xs text-muted">{t.editor.diffUnsaved}</p> : null}
      </ConfirmDialog>

      <ConfirmDialog
        isOpen={confirm === "rotate"}
        onOpenChange={(o) => !o && setConfirm(null)}
        title={I.rotateTitle}
        status="danger"
        confirmLabel={I.rotateConfirm}
        isPending={busy === "rotate"}
        onConfirm={onRotate}
      >
        <p className="text-sm text-muted">{I.rotateBody}</p>
      </ConfirmDialog>

      <KeyRevealDialog secret={newKey} title={I.rotated} onClose={() => setNewKey(null)} />
    </>
  );
}
