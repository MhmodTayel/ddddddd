import type { LayoutPresetSummary, LayoutSummary } from "@flowgate/protocol";
import { Button, Card, Chip } from "@heroui/react";
import { useState } from "react";
import { useAdmin, useNotify } from "../hooks/admin.tsx";
import { useAsync } from "../hooks/useAsync.ts";
import { t } from "../i18n/index.ts";
import { formatDateTime } from "../lib/datetime.ts";
import { navigate } from "../lib/router.ts";
import { ErrorState, LoadingBlock, PageHeader } from "../ui/common.tsx";
import { ConfirmDialog, TextInput } from "../ui/controls.tsx";
import { DataTable } from "../ui/DataTable.tsx";
import { IconPlus } from "../ui/icons.tsx";

export function LayoutsList() {
  const { client, can } = useAdmin();
  const notify = useNotify();
  const layouts = useAsync(() => client.listLayouts(), []);
  const presets = useAsync(() => client.listPresets(), []);
  const [pick, setPick] = useState<LayoutPresetSummary | null>(null);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const canWrite = can("layouts.write");

  const create = async () => {
    if (!pick) return;
    setBusy(true);
    try {
      const l = await client.createLayout({ name: name.trim(), presetId: pick.id });
      notify.ok(t.layouts.created);
      setPick(null);
      navigate("layouts", l.id);
    } catch (e) {
      notify.error(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PageHeader
        title={t.layouts.title}
        subtitle={t.layouts.subtitle}
        actions={
          <Button
            variant="primary"
            isDisabled={!canWrite}
            onPress={() =>
              document.getElementById("preset-gallery")?.scrollIntoView({ behavior: "smooth" })
            }
          >
            <IconPlus />
            {t.layouts.newFromTheme}
          </Button>
        }
      />
      {layouts.error ? <ErrorState error={layouts.error} onRetry={layouts.reload} /> : null}
      {layouts.data ? (
        <DataTable<LayoutSummary>
          label={t.layouts.list}
          rows={layouts.data.items}
          rowKey={(r) => r.id}
          empty={t.layouts.empty}
          onRowAction={(r) => navigate("layouts", r.id)}
          initialSort={{ column: "updated", direction: "descending" }}
          columns={[
            {
              id: "name",
              label: t.layouts.colName,
              isRowHeader: true,
              sortValue: (r) => r.name,
              render: (r) => <span className="font-medium">{r.name}</span>,
            },
            {
              id: "mode",
              label: t.layouts.colMode,
              sortValue: (r) => r.mode,
              render: (r) => (
                <Chip size="sm" variant="soft">
                  {t.layouts.modes[r.mode]}
                </Chip>
              ),
            },
            {
              id: "pub",
              label: t.layouts.colPublished,
              sortValue: (r) => r.publishedVersion,
              render: (r) =>
                r.publishedVersion ? (
                  <Chip size="sm" color="success" variant="soft">
                    v{r.publishedVersion}
                  </Chip>
                ) : (
                  <span className="text-muted">{t.layouts.notPublished}</span>
                ),
            },
            {
              id: "updated",
              label: t.layouts.colUpdated,
              sortValue: (r) => Date.parse(r.draftUpdatedAt),
              render: (r) => (
                <span className="tnum">
                  {formatDateTime(r.draftUpdatedAt)} · {r.draftUpdatedBy}
                </span>
              ),
            },
          ]}
        />
      ) : (
        !layouts.error && <LoadingBlock />
      )}

      <section id="preset-gallery" className="mt-12 scroll-mt-6">
        <h2 className="text-lg font-semibold">{t.layouts.gallery}</h2>
        <p className="mb-4 text-sm text-muted">{t.layouts.galleryHelp}</p>
        {presets.error ? <ErrorState error={presets.error} onRetry={presets.reload} /> : null}
        {!presets.data && !presets.error ? <LoadingBlock /> : null}
        <ul className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          {presets.data?.map((p) => (
            <li key={p.id}>
              <Card className="h-full overflow-hidden p-0">
                <div className="bg-default/60">
                  <img
                    src={p.thumbnailUrl}
                    alt={`${p.name.en} preview`}
                    loading="lazy"
                    className="mx-auto aspect-[3/4] w-full object-cover object-top"
                  />
                </div>
                <Card.Content className="flex flex-1 flex-col gap-2 p-4">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="font-semibold">{p.name.en}</h3>
                    <Chip size="sm" variant="soft" color="accent">
                      {t.layouts.modes[p.mode]}
                    </Chip>
                  </div>
                  <p className="text-sm text-muted">{p.description.en}</p>
                  <p className="text-sm text-muted" dir="rtl" lang="ar">
                    {p.name.ar}
                  </p>
                  <div className="flex flex-wrap gap-1">
                    {p.tags.map((tag) => (
                      <Chip key={tag} size="sm" variant="tertiary">
                        {tag}
                      </Chip>
                    ))}
                  </div>
                  <Button
                    className="mt-auto"
                    variant="outline"
                    isDisabled={!canWrite}
                    onPress={() => {
                      setPick(p);
                      setName(p.name.en);
                    }}
                  >
                    {t.layouts.useTheme}
                  </Button>
                </Card.Content>
              </Card>
            </li>
          ))}
        </ul>
      </section>

      <ConfirmDialog
        isOpen={!!pick}
        onOpenChange={(o) => !o && setPick(null)}
        title={`${t.layouts.newFromTheme}: ${pick?.name.en ?? ""}`}
        confirmLabel={t.layouts.create}
        isPending={busy}
        isDisabled={!name.trim()}
        onConfirm={create}
      >
        <TextInput label={t.layouts.nameLabel} value={name} onChange={setName} />
      </ConfirmDialog>
    </>
  );
}
