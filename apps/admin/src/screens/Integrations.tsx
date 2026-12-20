import type { IntegrationSummary } from "@flowgate/protocol";
import { Button, Chip } from "@heroui/react";
import { useState } from "react";
import { type CreateState, validateCreate } from "../forms/integration.ts";
import { useAdmin, useNotify } from "../hooks/admin.tsx";
import { useAsync } from "../hooks/useAsync.ts";
import { t } from "../i18n/index.ts";
import { formatDateTime } from "../lib/datetime.ts";
import { navigate } from "../lib/router.ts";
import { ErrorState, LoadingBlock, PageHeader } from "../ui/common.tsx";
import { ConfirmDialog, TextInput } from "../ui/controls.tsx";
import { DataTable } from "../ui/DataTable.tsx";
import { IconPlus } from "../ui/icons.tsx";
import { KeyRevealDialog } from "../ui/KeyReveal.tsx";

const BLANK: CreateState = { id: "", name: "", hmacKid: "", queueBaseUrl: "", cookieDomain: "" };

export function Integrations() {
  const { client, can } = useAdmin();
  const notify = useNotify();
  const list = useAsync(() => client.listIntegrations(), []);
  const [form, setForm] = useState<CreateState | null>(null);
  const [attempted, setAttempted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [reveal, setReveal] = useState<{ id: string; key: string } | null>(null);

  const errs = form ? validateCreate(form) : {};
  const show = (k: string) => (attempted ? errs[k] : undefined);
  const set = (patch: Partial<CreateState>) => form && setForm({ ...form, ...patch });

  const create = async () => {
    if (!form) return;
    setAttempted(true);
    if (Object.keys(errs).length > 0) return;
    setBusy(true);
    try {
      const res = await client.createIntegration({
        id: form.id,
        name: form.name.trim(),
        hmacKid: form.hmacKid,
        queueBaseUrl: form.queueBaseUrl,
        ...(form.cookieDomain.trim() ? { cookieDomain: form.cookieDomain.trim() } : {}),
      });
      setForm(null);
      setAttempted(false);
      setReveal({ id: res.integration.id, key: res.readKey });
      list.reload();
    } catch (e) {
      notify.error(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PageHeader
        title={t.integrations.title}
        subtitle={t.integrations.subtitle}
        actions={
          <Button
            variant="primary"
            isDisabled={!can("integrations.write")}
            onPress={() => {
              setForm(BLANK);
              setAttempted(false);
            }}
          >
            <IconPlus />
            {t.integrations.newIntegration}
          </Button>
        }
      />
      {list.error ? <ErrorState error={list.error} onRetry={list.reload} /> : null}
      {!list.data && !list.error ? <LoadingBlock /> : null}
      {list.data ? (
        <DataTable<IntegrationSummary>
          label={t.integrations.title}
          rows={list.data}
          rowKey={(r) => r.id}
          empty={t.integrations.empty}
          onRowAction={(r) => navigate("integrations", r.id)}
          initialSort={{ column: "name", direction: "ascending" }}
          columns={[
            {
              id: "name",
              label: t.integrations.colName,
              isRowHeader: true,
              sortValue: (r) => r.name,
              render: (r) => (
                <div>
                  <div className="font-medium">{r.name}</div>
                  <div className="text-xs text-muted" dir="ltr">
                    {r.id}
                  </div>
                </div>
              ),
            },
            {
              id: "kid",
              label: t.integrations.colKey,
              sortValue: (r) => r.hmacKid,
              render: (r) => (
                <code className="text-xs" dir="ltr">
                  {r.hmacKid}
                </code>
              ),
            },
            {
              id: "pub",
              label: t.integrations.colVersion,
              sortValue: (r) => r.publishedVersion,
              render: (r) =>
                r.publishedVersion ? (
                  <span className="tnum">
                    <bdi>{t.common.version(r.publishedVersion)}</bdi> ·{" "}
                    <bdi dir="ltr">{formatDateTime(r.publishedAt)}</bdi>
                  </span>
                ) : (
                  <span className="text-muted">{t.integrations.never}</span>
                ),
            },
            {
              id: "rules",
              label: t.integrations.colRules,
              sortValue: (r) => r.ruleCount,
              render: (r) => <span className="tnum">{r.ruleCount}</span>,
            },
            {
              id: "state",
              label: t.integrations.colState,
              sortValue: (r) => (r.dirty ? 1 : 0),
              render: (r) => (
                <Chip size="sm" variant="soft" color={r.dirty ? "warning" : "success"}>
                  {r.dirty ? t.integrations.dirty : t.integrations.clean}
                </Chip>
              ),
            },
          ]}
        />
      ) : null}

      <ConfirmDialog
        isOpen={form !== null}
        onOpenChange={(o) => !o && setForm(null)}
        title={t.integrations.newIntegration}
        confirmLabel={t.integrations.create}
        isPending={busy}
        onConfirm={create}
      >
        {form ? (
          <div className="flex flex-col gap-4">
            <TextInput
              label={t.integrations.id}
              help={t.integrations.idHelp}
              value={form.id}
              onChange={(id) => set({ id })}
              error={show("id")}
              dir="ltr"
              placeholder="tazkarti-web"
            />
            <TextInput
              label={t.integrations.name}
              value={form.name}
              onChange={(name) => set({ name })}
              error={show("name")}
            />
            <TextInput
              label={t.integrations.hmacKid}
              help={t.integrations.hmacKidHelp}
              value={form.hmacKid}
              onChange={(hmacKid) => set({ hmacKid })}
              error={show("hmacKid")}
              dir="ltr"
            />
            <TextInput
              label={t.integrations.queueBaseUrl}
              help={t.integrations.queueBaseUrlHelp}
              value={form.queueBaseUrl}
              onChange={(queueBaseUrl) => set({ queueBaseUrl })}
              error={show("queueBaseUrl")}
              dir="ltr"
              placeholder="https://queue.tazkarti.com"
            />
            <TextInput
              label={t.integrations.cookieDomain}
              help={t.integrations.cookieDomainHelp}
              value={form.cookieDomain}
              onChange={(cookieDomain) => set({ cookieDomain })}
              dir="ltr"
            />
          </div>
        ) : null}
      </ConfirmDialog>

      <KeyRevealDialog
        secret={reveal?.key ?? null}
        title={t.integrations.createdTitle}
        onClose={() => {
          const id = reveal?.id;
          setReveal(null);
          if (id) navigate("integrations", id);
        }}
      />
    </>
  );
}
