import type { InviteListSummary, InviteListType, ValidationIssue } from "@flowgate/protocol";
import { Alert, Button, Chip, Drawer } from "@heroui/react";
import { useMemo, useState } from "react";
import { AdminApiError } from "../client/problem.ts";
import {
  INVITE_TYPES,
  listActions,
  validateCount,
  validateInviteList,
  validateKeys,
} from "../forms/invites.ts";
import { useAdmin, useNotify } from "../hooks/admin.tsx";
import { useAsync } from "../hooks/useAsync.ts";
import { getLang, t } from "../i18n/index.ts";
import { codesToCsv, linksToCsv, parseKeys } from "../lib/csv.ts";
import { formatDateTime } from "../lib/datetime.ts";
import { ErrorState, LoadingBlock, nf } from "../ui/common.tsx";
import { ConfirmDialog, NumInput, SelectField, TextAreaInput, TextInput } from "../ui/controls.tsx";
import { DataTable } from "../ui/DataTable.tsx";
import { IconPlus, IconTrash } from "../ui/icons.tsx";
import { type OneTime, OneTimeListDialog } from "../ui/OneTimeList.tsx";

const MAX_FILE_BYTES = 8 * 1024 * 1024;

type Dialog =
  { kind: "create" } | { kind: "generate" | "import" | "issue"; list: InviteListSummary };

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "") || "invites";

/** Room tab for invite-only rooms: invite lists, one-time reveal of generated codes and links. */
export function InvitesTab({ roomId }: { roomId: string }) {
  const { client, can } = useAdmin();
  const notify = useNotify();
  const allowed = can("invites.read");
  const canWrite = can("invites.write");
  const lists = useAsync(
    () => (allowed ? client.listInviteLists(roomId) : Promise.resolve([])),
    [roomId, allowed],
  );
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [reveal, setReveal] = useState<OneTime | null>(null);
  const [deleting, setDeleting] = useState<InviteListSummary | null>(null);
  const [busy, setBusy] = useState(false);
  if (!allowed) return <p className="text-sm text-muted">{t.invites.noPermission}</p>;

  const remove = async () => {
    if (!deleting) return;
    setBusy(true);
    try {
      await client.deleteInviteList(deleting.id);
      notify.ok(t.invites.deleted);
      setDeleting(null);
      lists.reload();
    } catch (e) {
      notify.error(e);
      setDeleting(null);
    } finally {
      setBusy(false);
    }
  };

  const columns = [
    {
      id: "name",
      label: t.invites.colName,
      isRowHeader: true,
      sortValue: (r: InviteListSummary) => r.name.toLowerCase(),
      render: (r: InviteListSummary) => <span className="font-medium">{r.name}</span>,
    },
    {
      id: "type",
      label: t.invites.colType,
      sortValue: (r: InviteListSummary) => r.type,
      render: (r: InviteListSummary) => (
        <Chip size="sm" variant="soft">
          <Chip.Label>{t.invites.types[r.type]}</Chip.Label>
        </Chip>
      ),
    },
    {
      id: "entries",
      label: t.invites.colEntries,
      sortValue: (r: InviteListSummary) => r.entries,
      render: (r: InviteListSummary) => <span className="tnum">{nf(r.entries)}</span>,
    },
    {
      id: "used",
      label: t.invites.colUsed,
      sortValue: (r: InviteListSummary) => r.used,
      render: (r: InviteListSummary) => (
        <span className="tnum">{t.invites.usedOf(r.used, r.entries)}</span>
      ),
    },
    {
      id: "created",
      label: t.invites.colCreated,
      sortValue: (r: InviteListSummary) => r.createdAt,
      render: (r: InviteListSummary) => (
        <span className="text-xs text-muted">{formatDateTime(r.createdAt)}</span>
      ),
    },
    {
      id: "actions",
      label: <span className="sr-only">{t.invites.colActions}</span>,
      render: (r: InviteListSummary) => {
        const a = listActions(r.type);
        return (
          <div className="flex flex-wrap items-center gap-1.5">
            {canWrite && a.generate ? (
              <Button
                size="sm"
                variant="outline"
                onPress={() => setDialog({ kind: "generate", list: r })}
              >
                {t.invites.generate}
              </Button>
            ) : null}
            {canWrite && a.import ? (
              <Button
                size="sm"
                variant="outline"
                onPress={() => setDialog({ kind: "import", list: r })}
              >
                {t.invites.import}
              </Button>
            ) : null}
            {canWrite && a.issue ? (
              <Button
                size="sm"
                variant="outline"
                onPress={() => setDialog({ kind: "issue", list: r })}
              >
                {t.invites.issue}
              </Button>
            ) : null}
            {canWrite ? (
              <Button
                size="sm"
                variant="ghost"
                isIconOnly
                aria-label={`${t.invites.deleteList}: ${r.name}`}
                onPress={() => setDeleting(r)}
              >
                <IconTrash />
              </Button>
            ) : null}
          </div>
        );
      },
    },
  ];

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="max-w-2xl text-sm text-muted">{t.invites.subtitle}</p>
        {canWrite ? (
          <Button variant="primary" onPress={() => setDialog({ kind: "create" })}>
            <IconPlus />
            {t.invites.newList}
          </Button>
        ) : null}
      </div>
      {!canWrite ? (
        <Alert status="warning">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Description>{t.invites.readOnly}</Alert.Description>
          </Alert.Content>
        </Alert>
      ) : null}
      {lists.error ? <ErrorState error={lists.error} onRetry={lists.reload} /> : null}
      {!lists.data && !lists.error ? <LoadingBlock /> : null}
      {lists.data && lists.data.length === 0 ? (
        <Alert status="warning">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Description>{t.invites.empty}</Alert.Description>
          </Alert.Content>
        </Alert>
      ) : null}
      {lists.data && lists.data.length > 0 ? (
        <DataTable<InviteListSummary>
          label={t.invites.listAria}
          rows={lists.data}
          rowKey={(r) => r.id}
          empty={t.invites.empty}
          initialSort={{ column: "created", direction: "descending" }}
          columns={columns}
        />
      ) : null}
      {dialog?.kind === "create" ? (
        <CreateListDrawer
          roomId={roomId}
          onClose={() => setDialog(null)}
          onCreated={() => {
            setDialog(null);
            notify.ok(t.invites.created);
            lists.reload();
          }}
        />
      ) : null}
      {dialog && dialog.kind !== "create" ? (
        <EntriesDrawer
          kind={dialog.kind}
          list={dialog.list}
          onClose={() => setDialog(null)}
          onReveal={(data) => {
            setDialog(null);
            setReveal(data);
            lists.reload();
          }}
          onDone={(msg) => {
            setDialog(null);
            notify.ok(msg);
            lists.reload();
          }}
        />
      ) : null}
      <OneTimeListDialog data={reveal} onClose={() => setReveal(null)} />
      <ConfirmDialog
        isOpen={deleting !== null}
        onOpenChange={(o) => !o && setDeleting(null)}
        title={t.invites.deleteTitle}
        confirmLabel={t.invites.deleteList}
        status="danger"
        isPending={busy}
        onConfirm={remove}
      >
        <p className="text-sm text-muted">
          {deleting ? t.invites.deleteBody(deleting.name, deleting.entries) : null}
        </p>
      </ConfirmDialog>
    </div>
  );
}

/** Side drawer shell shared by the forms of this tab. */
function FormDrawer({
  title,
  onClose,
  footer,
  children,
}: {
  title: string;
  onClose: () => void;
  footer: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <Drawer>
      <Drawer.Backdrop isOpen onOpenChange={(o) => !o && onClose()}>
        <Drawer.Content placement={getLang() === "ar" ? "left" : "right"}>
          <Drawer.Dialog className="sm:max-w-lg">
            <Drawer.CloseTrigger />
            <Drawer.Header>
              <Drawer.Heading>{title}</Drawer.Heading>
            </Drawer.Header>
            <Drawer.Body className="flex flex-col gap-5">{children}</Drawer.Body>
            <Drawer.Footer>
              <Button variant="tertiary" onPress={onClose}>
                {t.common.cancel}
              </Button>
              {footer}
            </Drawer.Footer>
          </Drawer.Dialog>
        </Drawer.Content>
      </Drawer.Backdrop>
    </Drawer>
  );
}

function ServerIssues({ issues }: { issues: ValidationIssue[] }) {
  if (issues.length === 0) return null;
  return (
    <Alert status="danger">
      <Alert.Indicator />
      <Alert.Content>
        <Alert.Title>{t.invites.serverIssues}</Alert.Title>
        <ul className="mt-1 list-disc ps-5 text-sm">
          {issues.map((i) => (
            <li key={`${i.path}:${i.message}`}>
              <bdi dir="ltr">{i.path || "—"}</bdi>: {i.message}
            </li>
          ))}
        </ul>
      </Alert.Content>
    </Alert>
  );
}

/** Runs `fn`, mapping API validation errors into `setServer` and others into a toast. */
function useSubmit() {
  const notify = useNotify();
  const [busy, setBusy] = useState(false);
  const [server, setServer] = useState<ValidationIssue[]>([]);
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setServer([]);
    try {
      await fn();
    } catch (e) {
      if (e instanceof AdminApiError && e.issues.length) setServer(e.issues);
      else notify.error(e);
    } finally {
      setBusy(false);
    }
  };
  return { busy, server, run };
}

function CreateListDrawer({
  roomId,
  onClose,
  onCreated,
}: {
  roomId: string;
  onClose: () => void;
  onCreated: () => void;
}) {
  const { client } = useAdmin();
  const [name, setName] = useState("");
  const [type, setType] = useState<InviteListType>("code");
  const [attempted, setAttempted] = useState(false);
  const { busy, server, run } = useSubmit();
  const issues = useMemo(() => validateInviteList(type, name), [type, name]);
  const show = (path: string) =>
    attempted ? issues.find((i) => i.path === path)?.message : undefined;
  const submit = () => {
    setAttempted(true);
    if (issues.length > 0) return;
    void run(async () => {
      await client.createInviteList(roomId, { type, name: name.trim() });
      onCreated();
    });
  };
  return (
    <FormDrawer
      title={t.invites.createTitle}
      onClose={onClose}
      footer={
        <Button variant="primary" isPending={busy} onPress={submit}>
          {t.invites.create}
        </Button>
      }
    >
      <ServerIssues issues={server} />
      <TextInput
        label={t.invites.nameLabel}
        help={t.invites.nameHelp}
        value={name}
        onChange={setName}
        error={show("name")}
      />
      <SelectField
        label={t.invites.typeLabel}
        value={type}
        options={INVITE_TYPES.map((id) => ({ id, label: t.invites.types[id] }))}
        onChange={setType}
        help={t.invites.typeHelp[type]}
      />
    </FormDrawer>
  );
}

function EntriesDrawer({
  kind,
  list,
  onClose,
  onReveal,
  onDone,
}: {
  kind: "generate" | "import" | "issue";
  list: InviteListSummary;
  onClose: () => void;
  onReveal: (data: OneTime) => void;
  onDone: (message: string) => void;
}) {
  const { client } = useAdmin();
  const notify = useNotify();
  const { busy, server, run } = useSubmit();
  const [count, setCount] = useState<number | null>(100);
  const [text, setText] = useState("");
  const [attempted, setAttempted] = useState(false);
  const parsed = useMemo(() => parseKeys(text), [text]);
  const issues = useMemo(
    () => (kind === "import" ? validateKeys(parsed.keys) : validateCount(count)),
    [kind, parsed, count],
  );
  const error = attempted ? issues[0]?.message : undefined;

  const readFile = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > MAX_FILE_BYTES) return notify.error(t.invites.fileTooLarge);
    setText(await file.text());
  };

  const submit = () => {
    setAttempted(true);
    if (issues.length > 0) return;
    void run(async () => {
      const base = slug(list.name);
      if (kind === "generate") {
        const res = await client.addInviteEntries(list.id, { generate: count as number });
        onReveal({
          title: t.invites.revealCodes(res.codes?.length ?? res.added),
          items: res.codes ?? [],
          filename: `${base}-codes.csv`,
          toCsv: codesToCsv,
        });
      } else if (kind === "issue") {
        const res = await client.issueInviteTokens(list.id, { count: count as number });
        onReveal({
          title: t.invites.revealLinks(res.links.length),
          items: res.links,
          filename: `${base}-links.csv`,
          toCsv: linksToCsv,
        });
      } else {
        const res = await client.addInviteEntries(list.id, { keys: parsed.keys });
        onDone(t.invites.imported(res.added, res.duplicates));
      }
    });
  };

  const title =
    kind === "generate"
      ? t.invites.generateTitle
      : kind === "issue"
        ? t.invites.issueTitle
        : t.invites.importTitle;
  const go =
    kind === "generate"
      ? t.invites.generateGo
      : kind === "issue"
        ? t.invites.issueGo
        : t.invites.importGo;

  return (
    <FormDrawer
      title={`${title} · ${list.name}`}
      onClose={onClose}
      footer={
        <Button variant="primary" isPending={busy} onPress={submit}>
          {go}
        </Button>
      }
    >
      <ServerIssues issues={server} />
      {kind === "import" ? (
        <>
          <TextAreaInput
            label={list.type === "code" ? t.invites.importCodes : t.invites.importIds}
            help={t.invites.importHelp}
            value={text}
            onChange={setText}
            rows={8}
            dir="ltr"
            error={error}
          />
          <label className="flex flex-col gap-1 text-sm">
            <span className="font-medium">{t.invites.importFile}</span>
            <input
              type="file"
              accept=".csv,.txt,text/csv,text/plain"
              className="text-sm file:me-3 file:rounded-lg file:border file:border-border file:bg-surface file:px-3 file:py-1.5"
              onChange={(e) => void readFile(e.target.files?.[0])}
            />
          </label>
          {parsed.keys.length > 0 ? (
            <p role="status" className="text-sm text-muted">
              {t.invites.importParsed(parsed.keys.length, parsed.duplicates)}
            </p>
          ) : null}
        </>
      ) : (
        <NumInput
          label={kind === "generate" ? t.invites.generateCount : t.invites.issueCount}
          help={kind === "generate" ? t.invites.generateHelp : t.invites.issueHelp}
          value={count}
          onChange={setCount}
          min={1}
          max={50_000}
          error={error}
        />
      )}
    </FormDrawer>
  );
}
