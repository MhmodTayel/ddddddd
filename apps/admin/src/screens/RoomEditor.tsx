import type {
  AccessRuleRecord,
  RedisInstanceSummary,
  RoomDetail,
  RoomDraft,
  RoomPhase,
  ValidationIssue,
} from "@flowgate/protocol";
import { Alert, Breadcrumbs, Button, Chip, Tabs } from "@heroui/react";
import { useMemo, useState } from "react";
import { AdminApiError } from "../client/problem.ts";
import { hasChallengeRule, needsCaptchaKey } from "../forms/accessRules.ts";
import {
  buildPatch,
  defaultRoomDraft,
  diffRoom,
  issuesByPath,
  redisInstanceLocked,
  validateRoomDraft,
} from "../forms/roomForm.ts";
import { ROOM_TABS, type RoomTab, tabForIssue } from "../forms/roomTabs.ts";
import { useAdmin, useNotify } from "../hooks/admin.tsx";
import { useAsync } from "../hooks/useAsync.ts";
import { localized, t } from "../i18n/index.ts";
import { navigate } from "../lib/router.ts";
import { ErrorState, LoadingBlock, PageHeader, PhaseChip, StatusChip } from "../ui/common.tsx";
import { ConfirmDialog } from "../ui/controls.tsx";
import { AbuseTab } from "./AbuseTab.tsx";
import { InvitesTab } from "./InvitesTab.tsx";
import { ReportTab } from "./ReportTab.tsx";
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
  // The instance list is a nicety: a failure leaves the select with the draft's own value.
  const redis = useAsync<RedisInstanceSummary[] | null>(
    () => client.listRedisInstances().catch(() => null),
    [],
  );
  const [epoch, setEpoch] = useState(0);
  /** After a 409: fetch the latest, then remount the form on it (drops the local edits). */
  const reloadFresh = async () => {
    if (!id) return;
    room.setData(await client.getRoom(id));
    setEpoch((n) => n + 1);
  };
  // Rules are a nicety here (the captcha warning): a failure or a missing permission is silent.
  const rules = useAsync(
    () =>
      id && can("rules.read")
        ? client.listAccessRules(id).catch(() => null)
        : Promise.resolve(null),
    [id],
  );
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
      redis={redis.data}
      rules={rules.data}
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
  redis,
  rules,
  onDetail,
  onReload,
  canWrite,
  canPublish,
}: {
  id: string | null;
  detail: RoomDetail | null;
  layouts: { id: string; name: string }[];
  phase: RoomPhase | null;
  redis: RedisInstanceSummary[] | null;
  rules: AccessRuleRecord[] | null;
  onDetail: (d: RoomDetail) => void;
  onReload: () => void;
  canWrite: boolean;
  canPublish: boolean;
}) {
  const { client, can } = useAdmin();
  const notify = useNotify();
  const isNew = id === null;
  // `loaded`: the draft when this editor opened; `saved`: the last saved draft (patch base).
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
    () => new Set(show ? issues.map((i) => tabForIssue(i)) : []),
    [issues, show],
  );
  const ro = !canWrite;

  const set = (patch: Partial<RoomDraft>) => {
    setF((cur) => ({ ...cur, ...patch }));
    setServer([]);
  };

  const jumpToFirstError = () => {
    const first = issues[0];
    if (first) setTab(tabForIssue(first));
    notify.error(t.editor.fixErrors, t.editor.issueCount(issues.length));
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
      if (e instanceof AdminApiError && !isNew && (e.isConflict || e.isPreconditionRequired)) {
        await explainConflict(e);
      } else if (e instanceof AdminApiError && e.issues.length) {
        setServer(e.issues);
        setTab(tabForIssue(e.issues[0] as ValidationIssue));
        notify.error(e.message);
      } else notify.error(e);
      return null;
    }
  };

  /**
   * 428 = our PATCH had no revision (a console bug); 409 = either a stale revision (someone else
   * saved) or a rule violation such as moving a live room's Valkey instance. Fetch the room to
   * tell them apart: a changed revision means stale.
   */
  const explainConflict = async (e: AdminApiError) => {
    if (e.isPreconditionRequired) {
      setConflict(t.editor.preconditionRequired);
      return;
    }
    try {
      const fresh = await client.getRoom((detail as RoomDetail).draft.id);
      if (fresh.revision !== (detail as RoomDetail).revision) setConflict(t.editor.conflictStale);
      else notify.error(e, t.editor.redisPending409);
    } catch {
      setConflict(t.editor.conflictStale);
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
      if (e instanceof AdminApiError && e.issues.length) {
        // Show the API's reasons (some have no field path) and open the tab that owns the first.
        setServer(e.issues);
        setAttempted(true);
        setTab(tabForIssue(e.issues[0] as ValidationIssue));
      }
      notify.error(e);
      setConfirm(false);
    } finally {
      setBusy(null);
    }
  };

  // The publish diff is against what is live (`publishedDraft`), not against the draft as loaded.
  const published = detail?.publishedDraft ?? null;
  const diff = useMemo(() => diffRoom(published, f), [published, f]);
  const dirtyAtLoad = detail?.dirty ?? true;
  const redisLocked = redisInstanceLocked(detail?.status ?? "draft", phase);
  const challengeRules = useMemo(
    () => (rules ?? []).filter((r) => hasChallengeRule([r], f.id)).length,
    [rules, f.id],
  );
  const captchaWarn = rules !== null && needsCaptchaKey(rules, f.id, f.captcha.siteKey);
  const showAbuse = !isNew && can("rules.read");
  const tabs = ROOM_TABS.filter((k) => {
    if (k === "abuse") return showAbuse;
    if (k === "invites") return !isNew && f.access === "invite" && can("invites.read");
    if (k === "report") return !isNew && can("reports.read");
    return true;
  });
  const title = isNew ? t.editor.newTitle : localized(detail?.draft.displayName) || id;

  return (
    <>
      <Breadcrumbs className="mb-3">
        <Breadcrumbs.Item href="#/rooms">{t.rooms.title}</Breadcrumbs.Item>
        <Breadcrumbs.Item>
          {isNew ? t.editor.newTitle : localized(detail?.draft.displayName) || (id as string)}
        </Breadcrumbs.Item>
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
            ? t.editor.subtitle(detail.revision, detail.publishedVersion, detail.updatedBy)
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
              onPress={() => {
                if (local.length === 0) return setConfirm(true);
                setAttempted(true);
                jumpToFirstError();
              }}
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
      {server.some((i) => i.severity === "error" && i.path === "") ? (
        <Alert status="danger" className="mb-4">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>{t.editor.publishBlocked}</Alert.Title>
            <ul className="list-disc ps-5 text-sm">
              {server
                .filter((i) => i.path === "")
                .map((i) => (
                  <li key={`${i.code}:${i.message}`}>
                    <bdi>{i.message}</bdi>
                  </li>
                ))}
            </ul>
            <Button
              size="sm"
              variant="outline"
              className="mt-2"
              onPress={() =>
                setTab(tabForIssue(server.find((i) => i.path === "") as ValidationIssue))
              }
            >
              {t.editor.openTab}
            </Button>
          </Alert.Content>
        </Alert>
      ) : null}
      {captchaWarn ? (
        <Alert status="warning" className="mb-4">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>{t.fields.captchaKeyWarningTitle}</Alert.Title>
            <p className="text-sm">{t.fields.captchaKeyWarning(challengeRules)}</p>
            <div className="mt-2 flex gap-2">
              <Button size="sm" variant="outline" onPress={() => setTab("protection")}>
                {t.editor.tabs.protection}
              </Button>
              <Button size="sm" variant="ghost" onPress={() => navigate("access-rules")}>
                {t.fields.captchaKeyWarningLink}
              </Button>
            </div>
          </Alert.Content>
        </Alert>
      ) : null}
      {ro ? (
        <Alert status="warning" className="mb-4">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>
              {t.editor.readOnly} {t.common.readOnlyFields}
            </Alert.Title>
          </Alert.Content>
        </Alert>
      ) : null}
      <Tabs selectedKey={tab} onSelectionChange={(k) => setTab(String(k) as RoomTab)}>
        <Tabs.ListContainer>
          <Tabs.List aria-label={t.editor.settingsAria}>
            {tabs.map((k) => (
              <Tabs.Tab key={k} id={k}>
                {t.editor.tabs[k]}
                {tabsWithErrors.has(k) ? (
                  <span
                    className="ms-1.5 size-1.5 rounded-full bg-danger"
                    role="img"
                    aria-label={t.common.hasErrors}
                  />
                ) : null}
                <Tabs.Indicator />
              </Tabs.Tab>
            ))}
          </Tabs.List>
        </Tabs.ListContainer>
        {tabs.map((k) => (
          <Tabs.Panel key={k} id={k} className="pt-6">
            {k === tab ? (
              <div className="rounded-2xl border border-border bg-surface p-6">
                {k === "abuse" ? (
                  <AbuseTab roomId={f.id} />
                ) : k === "invites" ? (
                  <InvitesTab roomId={f.id} />
                ) : k === "report" ? (
                  <ReportTab roomId={f.id} dynamicOutflow={f.dynamicOutflow} />
                ) : (
                  (() => {
                    const Tab = TAB_COMPONENTS[k];
                    return (
                      <Tab
                        f={f}
                        set={set}
                        err={err}
                        ro={ro}
                        isNew={isNew}
                        layouts={layouts}
                        redis={redis}
                        redisLocked={redisLocked}
                        challengeRules={challengeRules}
                      />
                    );
                  })()
                )}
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
          detail?.publishedVersion
            ? t.editor.publishVersion(detail.publishedVersion + 1)
            : t.editor.publish
        }
        onConfirm={onPublish}
        isPending={busy === "publish"}
      >
        <p className="text-sm text-muted">{t.editor.publishBody}</p>
        {published === null ? (
          <p className="mt-3 rounded-xl border border-border p-3 text-sm">{t.editor.diffFirst}</p>
        ) : (
          <div className="mt-3 max-h-64 overflow-auto rounded-xl border border-border text-sm">
            {diff.length === 0 ? (
              <p className="p-3 text-muted">{t.editor.diffNone}</p>
            ) : (
              <table className="w-full" aria-label={t.editor.publishTitle}>
                <thead className="text-xs text-muted">
                  <tr>
                    <th className="p-2 text-start font-medium">{t.editor.diffSetting}</th>
                    <th className="p-2 text-start font-medium">{t.editor.from}</th>
                    <th className="p-2 text-start font-medium">{t.editor.to}</th>
                  </tr>
                </thead>
                <tbody>
                  {diff.map((d) => (
                    <tr key={d.field} className="border-t border-border align-top">
                      <td className="p-2 font-medium">{d.label}</td>
                      <td className="p-2 text-muted line-through decoration-muted/40">
                        <bdi>{d.from}</bdi>
                      </td>
                      <td className="p-2 font-medium">
                        <bdi>{d.to}</bdi>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        )}
        {edited ? <p className="mt-2 text-xs text-muted">{t.editor.diffUnsaved}</p> : null}
      </ConfirmDialog>
    </>
  );
}
