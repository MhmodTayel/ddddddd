import { PRESETS } from "@flowgate/layout-presets";
import type {
  LayoutDoc,
  LayoutMode,
  LayoutValidationResult,
  QueueUiState,
} from "@flowgate/protocol";
import { Alert, Breadcrumbs, Button, Chip, Tabs } from "@heroui/react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { AdminApiError } from "../client/problem.ts";
import { useAdmin, useNotify } from "../hooks/admin.tsx";
import { useAsync } from "../hooks/useAsync.ts";
import { useUnsavedGuard } from "../hooks/useUnsavedGuard.tsx";
import { t } from "../i18n/index.ts";
import { type ChangeOpts, hasErrors, localIssues, switchMode } from "../layout/draft.ts";
import {
  canRedo,
  canUndo,
  createHistory,
  push,
  redo,
  replacePresent,
  undo,
} from "../layout/history.ts";
import { BlocksEditor } from "../layout-ui/BlocksEditor.tsx";
import { CopyEditor } from "../layout-ui/CopyEditor.tsx";
import { HtmlEditor } from "../layout-ui/HtmlEditor.tsx";
import { Preview } from "../layout-ui/Preview.tsx";
import { PublishPanel } from "../layout-ui/PublishPanel.tsx";
import { ThemeEditor } from "../layout-ui/ThemeEditor.tsx";
import { ErrorState, LoadingBlock, PageHeader } from "../ui/common.tsx";
import { ConfirmDialog } from "../ui/controls.tsx";
import { IconRedo, IconUndo } from "../ui/icons.tsx";

type EditTab = "theme" | "structure" | "copy" | "publish";

const BLOCKS_FALLBACK = PRESETS.find((p) => p.id === "info-sidebar")?.doc.page;
const HTML_FALLBACK = PRESETS.find((p) => p.id === "html-starter")?.doc.template;

export default function LayoutEditor({ id }: { id: string }) {
  const { client } = useAdmin();
  const layout = useAsync(() => client.getLayout(id), [id]);
  const versions = useAsync(() => client.listLayoutVersions(id), [id]);
  if (layout.error) return <ErrorState error={layout.error} onRetry={layout.reload} />;
  if (!layout.data || !versions.data) return <LoadingBlock />;
  return (
    <Editor
      detail={layout.data}
      versions={versions.data}
      onDetail={layout.setData}
      reloadVersions={versions.reload}
    />
  );
}

function Editor({
  detail,
  versions,
  onDetail,
  reloadVersions,
}: {
  detail: Awaited<ReturnType<ReturnType<typeof useAdmin>["client"]["getLayout"]>>;
  versions: Awaited<ReturnType<ReturnType<typeof useAdmin>["client"]["listLayoutVersions"]>>;
  onDetail: (d: typeof detail) => void;
  reloadVersions: () => void;
}) {
  const { client, can } = useAdmin();
  const notify = useNotify();
  const L = t.layoutEditor;
  const [hist, setHist] = useState(() => createHistory<LayoutDoc>(detail.draft));
  const doc = hist.present;
  const [tab, setTab] = useState<EditTab>("theme");
  const [state, setState] = useState<QueueUiState>("waiting");
  const [result, setResult] = useState<LayoutValidationResult | null>(null);
  const [busy, setBusy] = useState<"save" | "validate" | "publish" | null>(null);
  const [confirm, setConfirm] = useState(false);

  const dirty = useMemo(
    () => JSON.stringify(doc) !== JSON.stringify(detail.draft),
    [doc, detail.draft],
  );
  const issues = useMemo(() => {
    const local = localIssues(doc);
    const server = (result?.issues ?? []).filter(
      (s) => !local.some((l) => l.path === s.path && l.code === s.code),
    );
    return [...local, ...server];
  }, [doc, result]);
  const blocked = hasErrors(issues);
  const needsApproval = doc.mode === "html" && !detail.approvedBy;
  const canWrite = can("layouts.write");

  const change = useCallback((d: LayoutDoc, o?: ChangeOpts) => {
    setHist((h) => push(h, d, Date.now(), o));
    setResult(null);
  }, []);
  const stepHistory = useCallback((dir: "undo" | "redo") => {
    setHist((h) => (dir === "undo" ? undo(h) : redo(h)));
    setResult(null);
  }, []);
  const { dialog: guardDialog } = useUnsavedGuard(dirty);

  // Ctrl/Cmd+Z, Ctrl/Cmd+Shift+Z, Ctrl+Y: outside text fields only (those keep their own undo).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const el = e.target as HTMLElement | null;
      if (el?.closest("input, textarea, select, [contenteditable='true'], .cm-editor")) return;
      const k = e.key.toLowerCase();
      if (k === "z") stepHistory(e.shiftKey ? "redo" : "undo");
      else if (k === "y") stepHistory("redo");
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [stepHistory]);

  const save = async (): Promise<boolean> => {
    setBusy("save");
    try {
      const saved = await client.putLayoutDraft(detail.id, doc);
      onDetail(saved);
      setHist((h) => replacePresent(h, saved.draft));
      return true;
    } catch (e) {
      notify.error(e);
      return false;
    } finally {
      setBusy(null);
    }
  };

  const validate = async () => {
    setBusy("validate");
    try {
      setResult(await client.validateLayout(detail.id, doc));
    } catch (e) {
      notify.error(e);
    } finally {
      setBusy(null);
    }
  };

  const publish = async () => {
    setBusy("publish");
    try {
      if (dirty && !(await save())) return;
      const res = await client.publishLayout(detail.id);
      notify.ok(L.published(res.layoutRef));
      reloadVersions();
      setConfirm(false);
      onDetail(await client.getLayout(detail.id));
    } catch (e) {
      if (e instanceof AdminApiError && e.issues.length) {
        setResult({ ok: false, doc: null, issues: e.issues, removed: [] });
        setTab("publish");
      }
      notify.error(e);
      setConfirm(false);
    } finally {
      setBusy(null);
    }
  };

  const setMode = (m: LayoutMode) => {
    if (!BLOCKS_FALLBACK || !HTML_FALLBACK) return;
    change(
      switchMode(doc, m, {
        page: structuredClone(BLOCKS_FALLBACK),
        template: structuredClone(HTML_FALLBACK),
      }),
      { discrete: true },
    );
    setTab(m === "theme" ? "theme" : "structure");
  };

  const tabs: { id: EditTab; label: string }[] = [
    { id: "theme", label: L.tabs.design },
    ...(doc.mode === "theme"
      ? []
      : [
          { id: "structure" as const, label: doc.mode === "blocks" ? L.blocksTitle : L.htmlAndCss },
        ]),
    { id: "copy", label: L.tabs.copy },
    { id: "publish", label: L.tabs.validation },
  ];
  const active = tabs.some((x) => x.id === tab) ? tab : "theme";

  return (
    <>
      <Breadcrumbs className="mb-3">
        <Breadcrumbs.Item href="#/layouts">{t.layouts.title}</Breadcrumbs.Item>
        <Breadcrumbs.Item>{doc.name}</Breadcrumbs.Item>
      </Breadcrumbs>
      <PageHeader
        title={doc.name}
        badge={
          <div className="flex items-center gap-2">
            <Chip size="sm" variant="soft" color="accent">
              {t.layouts.modes[doc.mode]}
            </Chip>
            {detail.publishedVersion ? (
              <Chip size="sm" variant="soft" color="success">
                {t.common.version(detail.publishedVersion)}
              </Chip>
            ) : (
              <Chip size="sm" variant="soft">
                {t.layouts.notPublished}
              </Chip>
            )}
            {dirty ? (
              <Chip size="sm" variant="soft" color="warning">
                {L.unsavedWarn}
              </Chip>
            ) : null}
          </div>
        }
        subtitle={L.draftUpdatedBy(detail.draftUpdatedBy)}
        actions={
          <>
            <div className="flex gap-1">
              <Button
                isIconOnly
                variant="ghost"
                aria-label={L.undoHint}
                isDisabled={!canWrite || !canUndo(hist)}
                onPress={() => stepHistory("undo")}
              >
                <IconUndo />
              </Button>
              <Button
                isIconOnly
                variant="ghost"
                aria-label={L.redoHint}
                isDisabled={!canWrite || !canRedo(hist)}
                onPress={() => stepHistory("redo")}
              >
                <IconRedo />
              </Button>
            </div>
            <Button
              variant="outline"
              isDisabled={!canWrite || !dirty}
              isPending={busy === "save"}
              onPress={() => void save().then((ok) => ok && notify.ok(L.saved))}
            >
              {L.saveDraft}
            </Button>
            <Button
              variant="primary"
              isDisabled={
                !can("layouts.publish") || blocked || (needsApproval && !detail.approvedBy)
              }
              isPending={busy === "publish"}
              onPress={() => setConfirm(true)}
            >
              {L.publish}
            </Button>
          </>
        }
      />
      {blocked || needsApproval ? (
        <Alert status={blocked ? "danger" : "warning"} className="mb-4">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>{blocked ? L.publishBlocked : L.publishNeedsApproval}</Alert.Title>
          </Alert.Content>
        </Alert>
      ) : null}
      <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,26rem)] 2xl:grid-cols-[minmax(0,1fr)_minmax(0,32rem)]">
        <div className="min-w-0">
          <div className="mb-4 flex flex-wrap items-center gap-3">
            <span className="text-sm font-medium">{L.modeSwitch}</span>
            <Tabs
              selectedKey={doc.mode}
              onSelectionChange={(k) => canWrite && setMode(k as LayoutMode)}
            >
              <Tabs.ListContainer>
                <Tabs.List aria-label={L.modeSwitch}>
                  <Tabs.Tab id="theme">
                    {L.modeTheme}
                    <Tabs.Indicator />
                  </Tabs.Tab>
                  <Tabs.Tab id="blocks">
                    {L.modeBlocks}
                    <Tabs.Indicator />
                  </Tabs.Tab>
                  <Tabs.Tab id="html">
                    {L.modeHtml}
                    <Tabs.Indicator />
                  </Tabs.Tab>
                </Tabs.List>
              </Tabs.ListContainer>
            </Tabs>
            {doc.mode === "html" ? (
              <span className="text-xs text-muted">{L.modeNative}</span>
            ) : null}
          </div>
          <Tabs
            selectedKey={active}
            onSelectionChange={(k) => setTab(k as EditTab)}
            variant="secondary"
          >
            <Tabs.ListContainer>
              <Tabs.List aria-label={L.sectionsAria}>
                {tabs.map((x) => (
                  <Tabs.Tab key={x.id} id={x.id}>
                    {x.label}
                    {x.id === "publish" && blocked ? (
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
          </Tabs>
          <div className="mt-5 rounded-2xl border border-border bg-surface p-5">
            {active === "theme" ? <ThemeEditor doc={doc} onChange={change} /> : null}
            {active === "structure" && doc.mode === "blocks" ? (
              <BlocksEditor doc={doc} onChange={change} />
            ) : null}
            {active === "structure" && doc.mode === "html" ? (
              <HtmlEditor
                doc={doc}
                onChange={change}
                result={result}
                validating={busy === "validate"}
                onValidate={() => void validate()}
                needsApproval={needsApproval}
                approvedBy={detail.approvedBy}
              />
            ) : null}
            {active === "copy" ? (
              <CopyEditor doc={doc} onChange={change} onFocusState={setState} />
            ) : null}
            {active === "publish" ? (
              <div className="flex flex-col gap-6">
                <Button
                  variant="outline"
                  className="self-start"
                  isPending={busy === "validate"}
                  onPress={() => void validate()}
                >
                  {L.validate}
                </Button>
                <PublishPanel
                  issues={issues}
                  versions={versions}
                  detail={detail}
                  dirty={dirty}
                  canPublish={can("layouts.publish")}
                  canApprove={can("layouts.approve")}
                  onRollback={async (v) => {
                    try {
                      const r = await client.rollbackLayout(detail.id, v);
                      notify.ok(L.rolledBack(r.layoutRef));
                      reloadVersions();
                      onDetail(await client.getLayout(detail.id));
                    } catch (e) {
                      notify.error(e);
                    }
                  }}
                  onApprove={async () => {
                    try {
                      onDetail(await client.approveLayout(detail.id));
                      notify.ok(L.approvedToast);
                    } catch (e) {
                      notify.error(e);
                    }
                  }}
                />
              </div>
            ) : null}
          </div>
        </div>
        <div className="min-w-0 xl:sticky xl:top-4 xl:self-start">
          <Preview doc={doc} state={state} onState={setState} />
        </div>
      </div>
      {guardDialog}
      <ConfirmDialog
        isOpen={confirm}
        onOpenChange={setConfirm}
        title={L.publishTitle}
        confirmLabel={L.publish}
        onConfirm={publish}
        isPending={busy === "publish"}
      >
        <p className="text-sm text-muted">{L.publishBody}</p>
        {dirty ? <p className="mt-2 text-sm">{L.savedFirst}</p> : null}
      </ConfirmDialog>
    </>
  );
}
