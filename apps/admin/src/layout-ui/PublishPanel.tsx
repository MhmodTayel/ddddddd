import type { LayoutDetail, LayoutVersionSummary, ValidationIssue } from "@flowgate/protocol";
import { Alert, Button, Chip } from "@heroui/react";
import { useState } from "react";
import { t } from "../i18n/index.ts";
import { formatDateTime } from "../lib/datetime.ts";
import { ConfirmDialog } from "../ui/controls.tsx";
import { DataTable } from "../ui/DataTable.tsx";

const SEV = { error: "danger", warning: "warning" } as const;

/** Validation issues grouped by path, plus the versions table with rollback. */
export function PublishPanel({
  issues,
  versions,
  canPublish,
  onRollback,
  detail,
  onApprove,
  canApprove,
  dirty,
}: {
  issues: ValidationIssue[];
  versions: LayoutVersionSummary[];
  canPublish: boolean;
  canApprove: boolean;
  onRollback: (v: number) => Promise<void>;
  onApprove: () => Promise<void>;
  detail: LayoutDetail;
  dirty: boolean;
}) {
  const L = t.layoutEditor;
  const [rb, setRb] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const errors = issues.filter((i) => i.severity === "error").length;
  const warnings = issues.length - errors;
  const byPath = new Map<string, ValidationIssue[]>();
  for (const i of issues) byPath.set(i.path, [...(byPath.get(i.path) ?? []), i]);

  return (
    <div className="flex flex-col gap-8">
      <section aria-labelledby="h-val" className="flex flex-col gap-3">
        <div className="flex items-center justify-between">
          <h3 id="h-val" className="text-sm font-semibold">
            {L.validationTitle}
          </h3>
          <Chip
            size="sm"
            variant="soft"
            color={errors ? "danger" : warnings ? "warning" : "success"}
          >
            {issues.length ? L.issuesCount(errors, warnings) : L.ok}
          </Chip>
        </div>
        {dirty ? <p className="text-xs text-warning">{L.saveFirst}</p> : null}
        {issues.length === 0 ? (
          <Alert status="success">
            <Alert.Indicator />
            <Alert.Content>
              <Alert.Title>{L.noIssues}</Alert.Title>
            </Alert.Content>
          </Alert>
        ) : (
          <ul className="flex flex-col gap-2">
            {[...byPath].map(([path, list]) => (
              <li key={path} className="rounded-xl border border-border p-3">
                <code className="text-xs text-muted">{path}</code>
                <ul className="mt-1 flex flex-col gap-1">
                  {list.map((i) => (
                    <li key={`${i.code}${i.message}`} className="flex items-start gap-2 text-sm">
                      <Chip size="sm" variant="soft" color={SEV[i.severity]}>
                        {L.severity[i.severity]}
                      </Chip>
                      <span>{i.message}</span>
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        )}
        {detail.draft.mode === "html" ? (
          <div className="flex flex-wrap items-center gap-3 rounded-xl border border-border p-3 text-sm">
            {detail.approvedBy ? (
              <Chip color="success" variant="soft">
                {L.approved(detail.approvedBy)}
              </Chip>
            ) : (
              <Chip color="warning" variant="soft">
                {L.needsApproval}
              </Chip>
            )}
            <Button
              size="sm"
              variant="outline"
              isDisabled={!canApprove || !!detail.approvedBy || dirty}
              isPending={busy}
              onPress={() => {
                setBusy(true);
                void onApprove().finally(() => setBusy(false));
              }}
            >
              {L.approve}
            </Button>
          </div>
        ) : null}
      </section>

      <section aria-labelledby="h-ver" className="flex flex-col gap-3">
        <h3 id="h-ver" className="text-sm font-semibold">
          {L.versions}
        </h3>
        <DataTable<LayoutVersionSummary>
          label={L.versions}
          rows={versions}
          rowKey={(v) => String(v.version)}
          empty={L.noVersions}
          initialSort={{ column: "v", direction: "descending" }}
          columns={[
            {
              id: "v",
              label: L.colVersion,
              isRowHeader: true,
              sortValue: (v) => v.version,
              render: (v) => <span className="font-medium">{t.common.version(v.version)}</span>,
            },
            {
              id: "at",
              label: L.colPublished,
              sortValue: (v) => Date.parse(v.publishedAt),
              render: (v) => (
                <span dir="ltr" className="tnum">
                  {formatDateTime(v.publishedAt)}
                </span>
              ),
            },
            { id: "by", label: L.colBy, render: (v) => v.publishedBy },
            { id: "ap", label: L.colApproved, render: (v) => v.approvedBy ?? t.common.none },
            {
              id: "act",
              label: "",
              render: (v) =>
                v.version === versions[0]?.version ? (
                  <Chip size="sm" variant="soft" color="success">
                    {L.live}
                  </Chip>
                ) : (
                  <Button
                    size="sm"
                    variant="outline"
                    isDisabled={!canPublish}
                    onPress={() => setRb(v.version)}
                  >
                    {L.rollback}
                  </Button>
                ),
            },
          ]}
        />
      </section>
      <ConfirmDialog
        isOpen={rb !== null}
        onOpenChange={(o) => !o && setRb(null)}
        title={rb ? L.rollbackTitle(rb) : ""}
        confirmLabel={L.rollback}
        isPending={busy}
        onConfirm={async () => {
          if (rb === null) return;
          setBusy(true);
          try {
            await onRollback(rb);
          } finally {
            setBusy(false);
            setRb(null);
          }
        }}
      >
        <p className="text-sm text-muted">{L.rollbackBody}</p>
      </ConfirmDialog>
    </div>
  );
}
