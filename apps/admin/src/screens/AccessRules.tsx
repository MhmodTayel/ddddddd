import type {
  AccessRule,
  AccessRuleInput,
  AccessRuleRecord,
  RoomSummary,
  ValidationIssue,
} from "@flowgate/protocol";
import { Alert, Button, Chip, Drawer } from "@heroui/react";
import { useMemo, useState } from "react";
import { AdminApiError } from "../client/problem.ts";
import {
  blankRuleForm,
  changedRuleFields,
  conditionEntries,
  isExpired,
  parseRuleForm,
  type RuleForm,
  ruleErrors,
  ruleToForm,
} from "../forms/accessRules.ts";
import { useAdmin, useNotify } from "../hooks/admin.tsx";
import { useAsync } from "../hooks/useAsync.ts";
import { getLang, localized, t } from "../i18n/index.ts";
import { formatDateTime } from "../lib/datetime.ts";
import { navigate } from "../lib/router.ts";
import { ErrorState, LoadingBlock, nf, PageHeader } from "../ui/common.tsx";
import { ConfirmDialog, NumInput, SelectField, TextAreaInput } from "../ui/controls.tsx";
import { DataTable } from "../ui/DataTable.tsx";
import { DateTimeField } from "../ui/DateTimeField.tsx";
import { IconPlus, IconTrash } from "../ui/icons.tsx";

const ALL = "__all__";
const ACTION_COLOR = { block: "danger", challenge: "warning", allow: "success" } as const;
const SHOWN_VALUES = 3;

/** Compact one-line description of a rule, for the delete confirmation. */
function summarize(r: AccessRuleRecord): string {
  const first = conditionEntries(r.conditions)[0];
  const what = first
    ? `${t.rules.conditionKinds[first.key]} ${first.values.slice(0, 2).join(", ")}`
    : "";
  return `“${t.rules.actions[r.action]} · ${what}”`;
}

function Conditions({ rule }: { rule: AccessRuleRecord }) {
  const entries = conditionEntries(rule.conditions);
  return (
    <ul className="flex flex-col gap-1">
      {entries.map((e) => (
        <li key={e.key} className="text-xs">
          <span className="text-muted">{t.rules.conditionKinds[e.key]}: </span>
          <bdi dir="ltr" className="font-mono">
            {e.values.slice(0, SHOWN_VALUES).join(", ")}
          </bdi>
          {e.values.length > SHOWN_VALUES ? (
            <span className="text-muted"> {t.rules.more(e.values.length - SHOWN_VALUES)}</span>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

export function AccessRules() {
  const { client, can } = useAdmin();
  const notify = useNotify();
  const canWrite = can("rules.write");
  const [roomFilter, setRoomFilter] = useState(ALL);
  const rooms = useAsync(() => client.listRooms(), []);
  const rules = useAsync(
    () => client.listAccessRules(roomFilter === ALL ? undefined : roomFilter),
    [roomFilter],
  );
  // Rooms without a CAPTCHA site key, for the challenge-rule warning (reviews #85, #109).
  const noKey = useAsync(async () => {
    const ids = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await client.listRooms({ missingCaptchaKey: true, cursor });
      for (const r of page.items) ids.add(r.id);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    return ids;
  }, []);
  const [editing, setEditing] = useState<{ rule: AccessRuleRecord | null } | null>(null);
  const [deleting, setDeleting] = useState<AccessRuleRecord | null>(null);
  const [busy, setBusy] = useState(false);

  const roomItems: RoomSummary[] = rooms.data?.items ?? [];
  const roomName = (id: string | null) => {
    if (id === null) return t.rules.allRooms;
    const r = roomItems.find((x) => x.id === id);
    return r ? localized(r.displayName) : id;
  };
  const lacksKey = (r: AccessRuleRecord): boolean =>
    r.action === "challenge" &&
    !isExpired(r) &&
    (r.roomId === null ? (noKey.data?.size ?? 0) > 0 : (noKey.data?.has(r.roomId) ?? false));

  const remove = async () => {
    if (!deleting) return;
    setBusy(true);
    try {
      await client.deleteAccessRule(deleting.id, deleting.revision);
      notify.ok(t.rules.deleted);
      setDeleting(null);
      rules.reload();
    } catch (e) {
      if (e instanceof AdminApiError && (e.status === 404 || e.isConflict)) {
        setDeleting(null);
        rules.reload();
      }
      if (e instanceof AdminApiError && e.isConflict) notify.error(e, t.rules.deleteStale);
      else notify.error(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PageHeader
        title={t.rules.title}
        subtitle={t.rules.subtitle}
        actions={
          <Button
            variant="primary"
            isDisabled={!canWrite}
            onPress={() => setEditing({ rule: null })}
          >
            <IconPlus />
            {t.rules.newRule}
          </Button>
        }
      />
      {!canWrite ? (
        <Alert status="warning" className="mb-4">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>{t.rules.readOnly}</Alert.Title>
          </Alert.Content>
        </Alert>
      ) : null}
      <div className="mb-4 max-w-sm">
        <SelectField
          label={t.rules.filterRoom}
          value={roomFilter}
          options={[
            { id: ALL, label: t.rules.allRooms },
            ...roomItems.map((r) => ({ id: r.id, label: localized(r.displayName) || r.id })),
          ]}
          onChange={setRoomFilter}
        />
      </div>
      {rules.error ? <ErrorState error={rules.error} onRetry={rules.reload} /> : null}
      {!rules.data && !rules.error ? <LoadingBlock /> : null}
      {rules.data ? (
        <DataTable<AccessRuleRecord>
          label={t.rules.title}
          rows={rules.data}
          rowKey={(r) => r.id}
          empty={t.rules.empty}
          initialSort={{ column: "priority", direction: "ascending" }}
          columns={[
            {
              id: "priority",
              label: t.rules.colPriority,
              isRowHeader: true,
              sortValue: (r) => r.priority,
              render: (r) => <span className="tnum">{r.priority}</span>,
            },
            {
              id: "action",
              label: t.rules.colAction,
              sortValue: (r) => r.action,
              render: (r) => (
                <div className="flex flex-col items-start gap-1">
                  <Chip size="sm" variant="soft" color={ACTION_COLOR[r.action]}>
                    {t.rules.actions[r.action]}
                  </Chip>
                  {lacksKey(r) ? (
                    <Chip size="sm" variant="soft" color="warning">
                      {t.rules.captchaWarningTitle}
                    </Chip>
                  ) : null}
                </div>
              ),
            },
            {
              id: "conditions",
              label: t.rules.colConditions,
              render: (r) => <Conditions rule={r} />,
            },
            {
              id: "room",
              label: t.rules.colRoom,
              sortValue: (r) => r.roomId ?? "",
              render: (r) => <bdi>{roomName(r.roomId)}</bdi>,
            },
            {
              id: "expires",
              label: t.rules.colExpires,
              sortValue: (r) => (r.expiresAt ? Date.parse(r.expiresAt) : Number.MAX_SAFE_INTEGER),
              render: (r) =>
                r.expiresAt ? (
                  isExpired(r) ? (
                    <Chip size="sm" variant="soft">
                      {t.rules.expired}
                    </Chip>
                  ) : (
                    <bdi dir="ltr">{formatDateTime(r.expiresAt)}</bdi>
                  )
                ) : (
                  <span className="text-muted">{t.rules.never}</span>
                ),
            },
            {
              id: "note",
              label: t.rules.colNote,
              render: (r) => (
                <span className="text-sm">
                  {r.note ?? <span className="text-muted">{t.common.none}</span>}
                </span>
              ),
            },
            {
              id: "hits",
              label: t.rules.colHits,
              sortValue: (r) => r.recentHits,
              render: (r) => <span className="tnum">{nf(r.recentHits)}</span>,
            },
            {
              id: "actions",
              label: <span className="sr-only">{t.common.edit}</span>,
              render: (r) => (
                <div className="flex gap-1">
                  <Button
                    size="sm"
                    variant="ghost"
                    isDisabled={!canWrite}
                    onPress={() => setEditing({ rule: r })}
                  >
                    {t.common.edit}
                  </Button>
                  <Button
                    isIconOnly
                    size="sm"
                    variant="ghost"
                    isDisabled={!canWrite}
                    aria-label={t.rules.delete}
                    onPress={() => setDeleting(r)}
                  >
                    <IconTrash />
                  </Button>
                </div>
              ),
            },
          ]}
        />
      ) : null}

      {editing ? (
        <RuleEditor
          key={editing.rule?.id ?? "new"}
          base={editing.rule}
          defaultRoom={roomFilter === ALL ? null : roomFilter}
          rooms={roomItems}
          noKey={noKey.data ?? new Set()}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            rules.reload();
          }}
          onStale={() => rules.reload()}
        />
      ) : null}

      <ConfirmDialog
        isOpen={deleting !== null}
        onOpenChange={(o) => !o && setDeleting(null)}
        title={t.rules.deleteTitle}
        confirmLabel={t.rules.delete}
        status="danger"
        isPending={busy}
        onConfirm={remove}
      >
        {deleting ? (
          <p className="text-sm text-muted">
            <bdi>{t.rules.deleteBody(summarize(deleting))}</bdi>
          </p>
        ) : null}
      </ConfirmDialog>
    </>
  );
}

type Conflict =
  | { kind: "gone" }
  | { kind: "precondition" }
  | { kind: "stale"; fresh: AccessRuleRecord; changed: (keyof AccessRuleInput)[] };

const conflictTitle = (c: Conflict): string =>
  c.kind === "gone"
    ? t.rules.conflictGone
    : c.kind === "precondition"
      ? t.rules.conflictRevision
      : t.rules.conflictChanged;

/** Field-label keys in `t.rules.fields` per rule input field. */
const FIELD_LABEL = {
  roomId: "room",
  priority: "priority",
  action: "action",
  conditions: "conditionsLabel",
  expiresAt: "expiresAt",
  note: "note",
} as const;

const HOUR = 3600_000;
const PRESETS = [
  ["h1", HOUR],
  ["h24", 24 * HOUR],
  ["d7", 7 * 24 * HOUR],
] as const;

function RuleEditor({
  base,
  defaultRoom,
  rooms,
  noKey,
  onClose,
  onSaved,
  onStale,
}: {
  base: AccessRuleRecord | null;
  defaultRoom: string | null;
  rooms: RoomSummary[];
  noKey: Set<string>;
  onClose: () => void;
  onSaved: () => void;
  onStale: () => void;
}) {
  const { client } = useAdmin();
  const notify = useNotify();
  // `current` is the rule the next PUT is checked against (its `revision` goes in If-Match).
  const [current, setCurrent] = useState<AccessRuleRecord | null>(base);
  const [f, setF] = useState<RuleForm>(() =>
    base ? ruleToForm(base) : blankRuleForm(defaultRoom),
  );
  const [attempted, setAttempted] = useState(false);
  const [server, setServer] = useState<ValidationIssue[]>([]);
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const [busy, setBusy] = useState(false);
  const parsed = useMemo(() => parseRuleForm(f), [f]);
  const local = parsed.issues;
  const errs = useMemo(
    () => (attempted || server.length ? ruleErrors([...local, ...server]) : {}),
    [attempted, local, server],
  );
  const set = (patch: Partial<RuleForm>) => {
    setF((cur) => ({ ...cur, ...patch }));
    setServer([]);
  };

  const missing =
    f.action !== "challenge"
      ? []
      : f.roomId === null
        ? [...noKey]
        : noKey.has(f.roomId)
          ? [f.roomId]
          : [];

  /** 409: fetch the stored rule so the user can compare, reload it or overwrite it. */
  const loadConflict = async () => {
    if (!current) return;
    try {
      const fresh = (await client.listAccessRules()).find((r) => r.id === current.id);
      if (!fresh) return setConflict({ kind: "gone" });
      setConflict({ kind: "stale", fresh, changed: changedRuleFields(current, fresh) });
    } catch (e) {
      notify.error(e);
    }
  };

  const save = async () => {
    setAttempted(true);
    if (local.length > 0) {
      // No toast: it would cover the drawer footer. Inline errors carry the message; bring one into view.
      requestAnimationFrame(() =>
        document
          .querySelector('[data-invalid="true"], [role="alert"]')
          ?.scrollIntoView({ block: "center", behavior: "smooth" }),
      );
      return;
    }
    setBusy(true);
    try {
      if (current) await client.updateAccessRule(current.id, parsed.input, current.revision);
      else await client.createAccessRule(parsed.input);
      notify.ok(base ? t.rules.saved : t.rules.created);
      onSaved();
    } catch (e) {
      if (e instanceof AdminApiError && e.status === 404) setConflict({ kind: "gone" });
      else if (e instanceof AdminApiError && e.isConflict) await loadConflict();
      else if (e instanceof AdminApiError && e.isPreconditionRequired)
        setConflict({ kind: "precondition" });
      else if (e instanceof AdminApiError && e.issues.length) {
        setServer(e.issues);
        notify.error(e, t.rules.serverIssues);
      } else notify.error(e);
    } finally {
      setBusy(false);
    }
  };

  const expires = f.expiresAt;
  return (
    <Drawer>
      <Drawer.Backdrop isOpen onOpenChange={(o) => !o && onClose()}>
        <Drawer.Content placement={getLang() === "ar" ? "left" : "right"}>
          <Drawer.Dialog className="sm:max-w-xl">
            <Drawer.CloseTrigger />
            <Drawer.Header>
              <Drawer.Heading>{base ? t.rules.editTitle : t.rules.newTitle}</Drawer.Heading>
            </Drawer.Header>
            <Drawer.Body className="flex flex-col gap-5">
              {conflict ? (
                <Alert status="danger">
                  <Alert.Indicator />
                  <Alert.Content>
                    <Alert.Title>{conflictTitle(conflict)}</Alert.Title>
                    {conflict.kind === "stale" ? (
                      <p className="text-sm">
                        {t.rules.conflictFields(
                          conflict.changed.map((k) => t.rules.fields[FIELD_LABEL[k]]),
                        )}
                      </p>
                    ) : null}
                    <div className="mt-2 flex flex-wrap gap-2">
                      {conflict.kind === "stale" ? (
                        <>
                          <Button
                            size="sm"
                            variant="outline"
                            onPress={() => {
                              setCurrent(conflict.fresh);
                              setF(ruleToForm(conflict.fresh));
                              setServer([]);
                              setConflict(null);
                              onStale();
                            }}
                          >
                            {t.rules.loadLatest}
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            onPress={() => {
                              setCurrent(conflict.fresh);
                              setConflict(null);
                            }}
                          >
                            {t.rules.keepMine}
                          </Button>
                        </>
                      ) : (
                        <Button
                          size="sm"
                          variant="outline"
                          onPress={() => {
                            onStale();
                            onClose();
                          }}
                        >
                          {t.rules.reload}
                        </Button>
                      )}
                    </div>
                  </Alert.Content>
                </Alert>
              ) : null}
              {server.length > 0 ? (
                <Alert status="danger">
                  <Alert.Indicator />
                  <Alert.Content>
                    <Alert.Title>{t.rules.serverIssues}</Alert.Title>
                    <ul className="mt-1 list-disc ps-5 text-sm">
                      {server.map((i) => (
                        <li key={`${i.path}:${i.message}`}>
                          <bdi dir="ltr">{i.path || "—"}</bdi>: {i.message}
                        </li>
                      ))}
                    </ul>
                  </Alert.Content>
                </Alert>
              ) : null}
              {missing.length > 0 ? <CaptchaWarning rooms={missing} /> : null}
              <SelectField
                label={t.rules.fields.room}
                value={f.roomId ?? ALL}
                options={[
                  { id: ALL, label: t.rules.allRooms },
                  ...rooms.map((r) => ({ id: r.id, label: localized(r.displayName) || r.id })),
                ]}
                onChange={(v) => set({ roomId: v === ALL ? null : v })}
              />
              <SelectField
                label={t.rules.fields.action}
                value={f.action}
                options={(["block", "challenge", "allow"] as const).map((id) => ({
                  id,
                  label: t.rules.actions[id],
                }))}
                onChange={(action: AccessRule["action"]) => set({ action })}
                help={t.rules.actionHelp[f.action]}
              />
              <NumInput
                label={t.rules.fields.priority}
                help={t.rules.fields.priorityHelp}
                value={f.priority}
                onChange={(priority) => set({ priority })}
                min={0}
                max={1_000_000}
                error={errs.priority}
              />
              <p className="text-sm text-muted">{t.rules.fields.conditionsHelp}</p>
              {errs.conditions ? (
                <p role="alert" className="text-sm text-danger">
                  {errs.conditions}
                </p>
              ) : null}
              <TextAreaInput
                label={t.rules.fields.cidrs}
                help={t.rules.fields.cidrsHelp}
                value={f.cidrs}
                onChange={(cidrs) => set({ cidrs })}
                error={errs["conditions.cidrs"]}
                dir="ltr"
                rows={3}
              />
              <TextAreaInput
                label={t.rules.fields.countries}
                help={t.rules.fields.countriesHelp}
                value={f.countries}
                onChange={(countries) => set({ countries })}
                error={errs["conditions.countries"]}
                dir="ltr"
                rows={1}
              />
              <TextAreaInput
                label={t.rules.fields.asns}
                help={t.rules.fields.asnsHelp}
                value={f.asns}
                onChange={(asns) => set({ asns })}
                error={errs["conditions.asns"]}
                dir="ltr"
                rows={1}
              />
              <TextAreaInput
                label={t.rules.fields.uaContains}
                help={t.rules.fields.uaContainsHelp}
                value={f.uaContains}
                onChange={(uaContains) => set({ uaContains })}
                error={errs["conditions.uaContains"]}
                dir="ltr"
                rows={2}
              />
              <TextAreaInput
                label={t.rules.fields.iphs}
                help={t.rules.fields.iphsHelp}
                value={f.iphs}
                onChange={(iphs) => set({ iphs })}
                error={errs["conditions.iphs"]}
                dir="ltr"
                rows={2}
              />
              <div className="flex flex-col gap-2">
                {expires ? (
                  <DateTimeField
                    label={t.rules.fields.expiresAt}
                    value={expires}
                    tz="Africa/Cairo"
                    onChange={(expiresAt) => set({ expiresAt })}
                    error={errs.expiresAt}
                  />
                ) : (
                  <span className="text-sm font-medium">{t.rules.fields.expiresAt}</span>
                )}
                <div className="flex flex-wrap items-center gap-2">
                  {PRESETS.map(([k, ms]) => (
                    <Button
                      key={k}
                      size="sm"
                      variant="outline"
                      onPress={() => set({ expiresAt: new Date(Date.now() + ms).toISOString() })}
                    >
                      {t.rules.expiryPresets[k]}
                    </Button>
                  ))}
                  <Button
                    size="sm"
                    variant={expires ? "ghost" : "tertiary"}
                    isDisabled={!expires}
                    onPress={() => set({ expiresAt: null })}
                  >
                    {t.rules.fields.noExpiry}
                  </Button>
                </div>
                <p className="text-xs text-muted">{t.rules.fields.expiresHelp}</p>
                {errs.expiresAt && !expires ? (
                  <p className="text-sm text-danger">{errs.expiresAt}</p>
                ) : null}
              </div>
              <TextAreaInput
                label={t.rules.fields.note}
                help={t.rules.fields.noteHelp}
                value={f.note}
                onChange={(note) => set({ note })}
                error={errs.note}
                rows={2}
              />
              <p className="text-xs text-muted">{t.rules.republishNote}</p>
            </Drawer.Body>
            <Drawer.Footer>
              <Button variant="tertiary" onPress={onClose}>
                {t.common.cancel}
              </Button>
              <Button variant="primary" isPending={busy} onPress={() => void save()}>
                {base ? t.rules.save : t.rules.create}
              </Button>
            </Drawer.Footer>
          </Drawer.Dialog>
        </Drawer.Content>
      </Drawer.Backdrop>
    </Drawer>
  );
}

function CaptchaWarning({ rooms }: { rooms: string[] }) {
  return (
    <Alert status="warning">
      <Alert.Indicator />
      <Alert.Content>
        <Alert.Title>{t.rules.captchaWarningTitle}</Alert.Title>
        <p className="text-sm">
          <bdi>
            {rooms.length === 1
              ? t.rules.captchaWarningRoom(rooms[0] as string)
              : t.rules.captchaWarningMany(rooms.join(", "))}
          </bdi>
        </p>
        {rooms.length === 1 ? (
          <Button
            size="sm"
            variant="outline"
            className="mt-2"
            onPress={() => navigate("rooms", rooms[0] as string)}
          >
            {t.rules.openRoom}
          </Button>
        ) : null}
      </Alert.Content>
    </Alert>
  );
}
