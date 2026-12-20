import type { RoomSummary } from "@flowgate/protocol";
import { Button, SearchField } from "@heroui/react";
import { useState } from "react";
import { useAdmin } from "../hooks/admin.tsx";
import { useAsync } from "../hooks/useAsync.ts";
import { getLang, localized, t } from "../i18n/index.ts";
import { formatDateTime } from "../lib/datetime.ts";
import { navigate } from "../lib/router.ts";
import { ErrorState, LoadingBlock, nf, PageHeader, PhaseChip, StatusChip } from "../ui/common.tsx";
import { DataTable } from "../ui/DataTable.tsx";
import { IconPlus } from "../ui/icons.tsx";

export function RoomsList() {
  const { client, can } = useAdmin();
  const [q, setQ] = useState("");
  const { data, error, loading, reload } = useAsync(() => client.listRooms({ q }), [q]);

  return (
    <>
      <PageHeader
        title={t.rooms.title}
        subtitle={t.rooms.subtitle}
        actions={
          <Button
            variant="primary"
            isDisabled={!can("rooms.write")}
            onPress={() => navigate("rooms", "new")}
          >
            <IconPlus />
            {t.rooms.newRoom}
          </Button>
        }
      />
      <div className="mb-4 max-w-sm">
        <SearchField aria-label={t.common.search} value={q} onChange={setQ}>
          <SearchField.Group>
            <SearchField.SearchIcon />
            <SearchField.Input placeholder={t.rooms.searchPlaceholder} />
            <SearchField.ClearButton />
          </SearchField.Group>
        </SearchField>
      </div>
      {error ? <ErrorState error={error} onRetry={reload} /> : null}
      {!data && loading ? <LoadingBlock /> : null}
      {data ? (
        <DataTable<RoomSummary>
          label={t.rooms.title}
          rows={data.items}
          rowKey={(r) => r.id}
          empty={t.rooms.empty}
          pageSize={10}
          summary={t.rooms.summary}
          initialSort={{ column: "start", direction: "descending" }}
          onRowAction={(r) =>
            navigate("rooms", r.id, r.phase && r.phase !== "dormant" ? "live" : "")
          }
          columns={[
            {
              id: "name",
              label: t.rooms.colName,
              isRowHeader: true,
              sortValue: (r) => localized(r.displayName),
              render: (r) => {
                const ar = getLang() === "ar";
                return (
                  <div>
                    <div className="font-medium">{localized(r.displayName)}</div>
                    <div className="text-xs text-muted">
                      <span dir="ltr">{r.id}</span> ·{" "}
                      <span dir={ar ? "ltr" : "rtl"} lang={ar ? "en" : "ar"}>
                        {ar ? r.displayName.en : r.displayName.ar}
                      </span>
                    </div>
                  </div>
                );
              },
            },
            {
              id: "phase",
              label: t.rooms.colPhase,
              sortValue: (r) => r.phase ?? "~",
              render: (r) => <PhaseChip phase={r.phase} />,
            },
            {
              id: "status",
              label: t.rooms.colStatus,
              sortValue: (r) => r.status,
              render: (r) => <StatusChip status={r.status} />,
            },
            {
              id: "start",
              label: t.rooms.colStart,
              sortValue: (r) => (r.startAt ? Date.parse(r.startAt) : null),
              render: (r) => (
                <span dir="ltr" className="tnum">
                  {formatDateTime(r.startAt)}
                </span>
              ),
            },
            {
              id: "outflow",
              label: t.rooms.colOutflow,
              sortValue: (r) => r.outflowPerMin,
              render: (r) => <span className="tnum">{nf(r.outflowPerMin)}</span>,
            },
            {
              id: "version",
              label: t.rooms.colVersion,
              sortValue: (r) => r.publishedVersion,
              render: (r) =>
                r.publishedVersion ? t.common.version(r.publishedVersion) : t.common.none,
            },
            {
              id: "actions",
              label: "",
              render: (r) => (
                <div className="flex justify-end gap-1">
                  <Button size="sm" variant="ghost" onPress={() => navigate("rooms", r.id, "live")}>
                    {t.rooms.live}
                  </Button>
                  <Button size="sm" variant="outline" onPress={() => navigate("rooms", r.id)}>
                    {t.rooms.edit}
                  </Button>
                </div>
              ),
            },
          ]}
        />
      ) : null}
    </>
  );
}
