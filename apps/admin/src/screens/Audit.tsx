import type { AuditEntry } from "@flowgate/protocol";
import { Chip, Label, ListBox, Select } from "@heroui/react";
import { useState } from "react";
import { useAdmin } from "../hooks/admin.tsx";
import { useAsync } from "../hooks/useAsync.ts";
import { t } from "../i18n/index.ts";
import { formatDateTime } from "../lib/datetime.ts";
import { ErrorState, LoadingBlock, PageHeader } from "../ui/common.tsx";
import { TextInput } from "../ui/controls.tsx";
import { DataTable } from "../ui/DataTable.tsx";

const brief = (v: unknown): string =>
  v === null || v === undefined ? "—" : typeof v === "string" ? v : JSON.stringify(v);

export function Audit() {
  const { client } = useAdmin();
  const [entity, setEntity] = useState("all");
  const [entityId, setEntityId] = useState("");
  const { data, error, loading, reload } = useAsync(
    () => client.listAudit({ ...(entity !== "all" ? { entity } : {}), entityId }),
    [entity, entityId],
  );
  return (
    <>
      <PageHeader title={t.audit.title} subtitle={t.audit.subtitle} />
      <div className="mb-4 flex flex-wrap items-end gap-4">
        <Select
          value={entity}
          onChange={(k) => k !== null && setEntity(String(k))}
          className="w-44"
          aria-label={t.audit.entity}
        >
          <Label>{t.audit.entity}</Label>
          <Select.Trigger>
            <Select.Value />
            <Select.Indicator />
          </Select.Trigger>
          <Select.Popover>
            <ListBox>
              {[
                ["all", t.audit.all],
                ["room", t.audit.entities.room],
                ["layout", t.audit.entities.layout],
                ["integration", t.audit.entities.integration],
                ["visitor", t.audit.entities.visitor],
                ["access_rule", t.audit.entities.access_rule],
              ].map(([id, label]) => (
                <ListBox.Item key={id} id={id} textValue={label}>
                  {label}
                  <ListBox.ItemIndicator />
                </ListBox.Item>
              ))}
            </ListBox>
          </Select.Popover>
        </Select>
        <TextInput
          label={t.audit.entityId}
          value={entityId}
          onChange={setEntityId}
          className="w-64"
          dir="ltr"
        />
      </div>
      {error ? <ErrorState error={error} onRetry={reload} /> : null}
      {!data && loading ? <LoadingBlock /> : null}
      {data ? (
        <DataTable<AuditEntry>
          label={t.audit.title}
          rows={data.items}
          rowKey={(r) => r.id}
          empty={t.audit.empty}
          pageSize={10}
          summary={t.common.showing}
          initialSort={{ column: "at", direction: "descending" }}
          columns={[
            {
              id: "at",
              label: t.audit.colAt,
              sortValue: (r) => Date.parse(r.at),
              render: (r) => (
                <span dir="ltr" className="tnum whitespace-nowrap">
                  {formatDateTime(r.at)}
                </span>
              ),
            },
            {
              id: "actor",
              label: t.audit.colActor,
              isRowHeader: true,
              sortValue: (r) => r.actor,
              render: (r) => r.actor,
            },
            {
              id: "action",
              label: t.audit.colAction,
              sortValue: (r) => r.action,
              render: (r) => (
                <Chip size="sm" variant="soft">
                  {r.action}
                </Chip>
              ),
            },
            {
              id: "entity",
              label: t.audit.colEntity,
              sortValue: (r) => r.entityId,
              render: (r) => (
                <span>
                  <span className="text-muted">{r.entity}/</span>
                  {r.entityId}
                </span>
              ),
            },
            {
              id: "change",
              label: t.audit.colChange,
              render: (r) => (
                <code
                  className="block max-w-md truncate text-xs text-muted"
                  title={`${brief(r.before)} → ${brief(r.after)}`}
                >
                  {brief(r.before)} → {brief(r.after)}
                </code>
              ),
            },
          ]}
        />
      ) : null}
    </>
  );
}
