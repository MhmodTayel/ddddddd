import type { RoomDetail, RoomDraft, RoomPhase, ValidationIssue } from "@flowgate/protocol";
import { Alert, Breadcrumbs, Button, Chip, Tabs } from "@heroui/react";
import { useEffect, useMemo, useState } from "react";
import { AdminApiError } from "../client/problem.ts";
import {
  buildPatch,
  defaultRoomDraft,
  diffSummary,
  issuesByPath,
  validateRoomDraft,
} from "../forms/roomForm.ts";
import { ROOM_TABS, type RoomTab, tabForPath } from "../forms/roomTabs.ts";
import { useAdmin, useNotify } from "../hooks/admin.tsx";
import { useAsync } from "../hooks/useAsync.ts";
import { t } from "../i18n/index.ts";
import { navigate } from "../lib/router.ts";
import { ErrorState, LoadingBlock, PageHeader, PhaseChip, StatusChip } from "../ui/common.tsx";
import { ConfirmDialog } from "../ui/controls.tsx";
import {
  AdvancedTab,
  DisplayTab,
  FlowTab,
  GeneralTab,
  ProtectionTab,
  ScheduleTab,
} from "./roomTabs.tsx";

const TAB_COMPONENTS = {
  general: GeneralTab,
  schedule: ScheduleTab,
  flow: FlowTab,
  protection: ProtectionTab,
  display: DisplayTab,
  advanced: AdvancedTab,
} as const;

export function RoomEditor({ id }: { id: string | null }) {
  const { client, can } = useAdmin();
  const room = useAsync<RoomDetail | null>(
    () => (id ? client.getRoom(id) : Promise.resolve(null)),
    [id],
  );
  const layouts = useAsync(() => client.listLayouts(), []);
  const [epoch, setEpoch] = useState(0);
  /** After a 409: fetch the latest, then remount the form on it (drops the local edits). */
  const reloadFresh = async () => {
    if (!id) return;
    room.setData(await client.getRoom(id));
    setEpoch((n) => n + 1);
  };
  const live = useAsync(
    async () =>
      id ? ((await client.listRooms({ q: id })).items.find((r) => r.id === id) ?? null) : null,
    [id],
  );
  if (room.error) return <ErrorState error={room.error} onRetry={room.reload} />;
  if (id && !room.data) return <LoadingBlock />;
  return (
    <EditorBody
      key={`${id ?? "new"}:${epoch}`}
      id={id}
      detail={room.data}
      layouts={(layouts.data?.items ?? []).map((l) => ({ id: l.id, name: l.name }))}
      phase={live.data?.phase ?? null}
      onDetail={room.setData}
      onReload={() => void reloadFresh()}
      canWrite={can("rooms.write")}
      canPublish={can("rooms.publish")}
    />
  );
}

function EditorBody({
  id,
  detail,
  layouts,
  phase,
  onDetail,
  onReload,
  canWrite,
  canPublish,
}: {
  id: string | null;
  detail: RoomDetail | null;
  layouts: { id: string; name: string }[];
  phase: RoomPhase | null;
  onDetail: (d: RoomDetail) => void;
  onReload: () => void;
  canWrite: boolean;
  canPublish: boolean;
}) {
  const { client } = useAdmin();
  const notify = useNotify();
  const isNew = id === null;
  // `loaded`: the draft when this editor opened (publish diff base); `saved`: last saved draft.
  const [loaded] = useState<RoomDraft>(() => detail?.draft ?? defaultRoomDraft());
  const saved = detail?.draft ?? loaded;
  const [f, setF] = useState<RoomDraft>(loaded);
  const [tab, setTab] = useState<RoomTab>("general");
  const [attempted, setAttempted] = useState(false);
  const [server, setServer] = useState<ValidationIssue[]>([]);
  const [conflict, setConflict] = useState<string | null>(null);
  const [busy, setBusy] = useState<"save" | "publish" | null>(null);
  const [confirm, setConfirm] = useState(false);

  const edited = useMemo(() => JSON.stringify(f) !== JSON.stringify(saved), [f, saved]);
  const local = useMemo(() => validateRoomDraft(f, { isNew }), [f, isNew]);
  const issues = useMemo(
    () => [...local, ...server.filter((s) => !local.some((l) => l.path === s.path))],
    [local, server],
  );
  const show = attempted || !isNew;
  const err = useMemo(() => (show ? issuesByPath(issues) : {}), [issues, show]);
  const tabsWithErrors = useMemo(
    () => new Set(show ? issues.map((i) => tabForPath(i.path)) : []),
    [issues, show],
  );
  const ro = !canWrite;

  const set = (patch: Partial<RoomDraft>) => {
    setF((cur) => ({ ...cur, ...patch }));
    setServer([]);
  };

  const jumpToFirstError = () => {
    const first = issues[0];
    if (first) setTab(tabForPath(first.path));
    notify.error(t.editor.fixErrors, `${issues.length} issue${issues.length === 1 ? "" : "s"}`);
  };

  /** Returns the saved detail, or null when something blocked the save (already reported). */
  const save = async (): Promise<RoomDetail | null> => {
    setAttempted(true);
    if (local.length > 0) {
      jumpToFirstError();
      return null;
    }
    try {
      const res = isNew
        ? await client.createRoom(f)
        : await client.patchRoom(f.id, buildPatch(saved, f), (detail as RoomDetail).revision);
      setConflict(null);
      return res;
    } catch (e) {
      if (e instanceof AdminApiError && e.isConflict && !isNew) setConflict(t.editor.conflict);
      else if (e instanceof AdminApiError && e.issues.length) {
        setServer(e.issues);
        setTab(tabForPath(e.issues[0]?.path ?? ""));
        notify.error(e.message);
      } else notify.error(e);
      return null;
    }
  };

  const onSave = async () => {
    setBusy("save");
    const res = await save();
    setBusy(null);
    if (!res) return;
    notify.ok(isNew ? t.editor.created : t.editor.saved);
    if (isNew) navigate("rooms", res.draft.id);
    else onDetail(res);
  };

  const onPublish = async () => {
    setBusy("publish");
    try {
      let current = detail;
      if (edited || isNew) {
        const res = await save();
        if (!res) return;
        current = res;
      }
      const res = await client.publishRoom((current as RoomDetail).draft.id);
      if (res.redisPushed) notify.ok(t.editor.published(res.version));
      else notify.info(t.editor.published(res.version), t.editor.redisPending);
      setConfirm(false);
      if (isNew) navigate("rooms", (current as RoomDetail).draft.id);
      else onDetail(await client.getRoom((current as RoomDetail).draft.id));
    } catch (e) {
      if (e instanceof AdminApiError && e.issues.length) setServer(e.issues);
      notify.error(e);
      setConfirm(false);
    } finally {
      setBusy(null);
    }
  };

  const diff = useMemo(
    () => (isNew ? diffSummary(null, f) : diffSummary(loaded, f)),
    [isNew, loaded, f],
  );
  const dirtyAtLoad = detail?.dirty ?? true;
  const Tab = TAB_COMPONENTS[tab];
  const title = isNew ? t.editor.newTitle : detail?.draft.displayName.en || id;

  return (
    <>
      <Breadcrumbs className="mb-3">
        <Breadcrumbs.Item href="#/rooms">{t.rooms.title}</Breadcrumbs.Item>
        <Breadcrumbs.Item>{isNew ? t.editor.newTitle : (id as string)}</Breadcrumbs.Item>
      </Breadcrumbs>
      <PageHeader
        title={title}
        badge={
          <div className="flex items-center gap-2">
            {detail ? <StatusChip status={detail.status} /> : null}
            {phase ? <PhaseChip phase={phase} /> : null}
            {!isNew && (dirtyAtLoad || edited) ? (
              <Chip color="warning" variant="soft" size="sm">
                {edited ? t.editor.unsaved : t.editor.dirty}
              </Chip>
            ) : !isNew ? (
              <Chip color="success" variant="soft" size="sm">
                {t.editor.clean}
              </Chip>
            ) : null}
          </div>
        }
        subtitle={
          detail
            ? `Revision ${detail.revision} · ${detail.publishedVersion ? `published v${detail.publishedVersion}` : "never published"} · last edit by ${detail.updatedBy}`
            : undefined
        }
        actions={
          <>
            {!isNew ? (
              <Button variant="ghost" onPress={() => navigate("rooms", f.id, "live")}>
                {t.editor.openLive}
              </Button>
            ) : null}
            <Button
              variant="outline"
              isDisabled={ro || (!isNew && !edited)}
              isPending={busy === "save"}
              onPress={() => void onSave()}
            >
              {isNew ? t.editor.create : t.editor.saveDraft}
            </Button>
            <Button
              variant="primary"
              isDisabled={!canPublish || isNew || (!edited && !dirtyAtLoad)}
              isPending={busy === "publish"}
              onPress={() =>
                local.length ? (setAttempted(true), jumpToFirstError()) : setConfirm(true)
              }
            >
              {t.editor.publish}
            </Button>
          </>
        }
      />
      {conflict ? (
        <Alert status="danger" className="mb-4">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>{conflict}</Alert.Title>
            <Button size="sm" variant="outline" className="mt-2" onPress={onReload}>
              {t.editor.reload}
            </Button>
          </Alert.Content>
        </Alert>
      ) : null}
      {ro ? (
        <Alert status="warning" className="mb-4">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>{t.common.noPermission} Fields are read-only.</Alert.Title>
          </Alert.Content>
        </Alert>
      ) : null}
      <Tabs selectedKey={tab} onSelectionChange={(k) => setTab(String(k) as RoomTab)}>
        <Tabs.ListContainer>
          <Tabs.List aria-label="Room settings">
            {ROOM_TABS.map((k) => (
              <Tabs.Tab key={k} id={k}>
                {t.editor.tabs[k]}
                {tabsWithErrors.has(k) ? (
                  <span
                    className="ms-1.5 size-1.5 rounded-full bg-danger"
                    role="img"
                    aria-label="has errors"
                  />
                ) : null}
                <Tabs.Indicator />
              </Tabs.Tab>
            ))}
          </Tabs.List>
        </Tabs.ListContainer>
        {ROOM_TABS.map((k) => (
          <Tabs.Panel key={k} id={k} className="pt-6">
            {k === tab ? (
              <div className="rounded-2xl border border-border bg-surface p-6">
                <Tab f={f} set={set} err={err} ro={ro} isNew={isNew} layouts={layouts} />
              </div>
            ) : null}
          </Tabs.Panel>
        ))}
      </Tabs>
      <ConfirmDialog
        isOpen={confirm}
        onOpenChange={setConfirm}
        title={t.editor.publishTitle}
        confirmLabel={
          detail?.publishedVersion ? `Publish v${detail.publishedVersion + 1}` : t.editor.publish
        }
        onConfirm={onPublish}
        isPending={busy === "publish"}
      >
        <p className="text-sm text-muted">{t.editor.publishBody}</p>
        <div className="mt-3 max-h-64 overflow-auto rounded-xl border border-border text-sm">
          {diff.length === 0 ? (
            <p className="p-3 text-muted">
              {dirtyAtLoad
                ? "No edits in this session. The saved draft differs from the published version."
                : t.editor.nothingToPublish}
            </p>
          ) : (
            <table className="w-full">
              <thead className="text-start text-xs text-muted">
                <tr>
                  <th className="p-2 text-start font-medium">Setting</th>
                  <th className="p-2 text-start font-medium">{t.editor.from}</th>
                  <th className="p-2 text-start font-medium">{t.editor.to}</th>
                </tr>
              </thead>
              <tbody>
                {diff.map((d) => (
                  <tr key={d.field} className="border-t border-border">
                    <td className="p-2 font-mono text-xs">{d.field}</td>
                    <td className="p-2 text-muted line-through decoration-muted/40">{d.from}</td>
                    <td className="p-2 font-medium">{d.to}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
        {!isNew && dirtyAtLoad && diff.length > 0 ? (
          <p className="mt-2 text-xs text-muted">
            The draft already had unpublished changes before this session; they go live too.
          </p>
        ) : null}
      </ConfirmDialog>
    </>
  );
}
