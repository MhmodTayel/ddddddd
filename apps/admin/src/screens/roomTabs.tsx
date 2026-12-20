import type { RedisInstanceSummary, RoomDraft, SafetyNetConfig } from "@flowgate/protocol";
import { Alert, Button, Checkbox, CheckboxGroup, Disclosure } from "@heroui/react";
import { I18nProvider } from "react-aria-components";
import { withMode } from "../forms/roomForm.ts";
import { intlLocale, t } from "../i18n/index.ts";
import { DEFAULT_TZ } from "../lib/datetime.ts";
import { navigate } from "../lib/router.ts";
import { NumInput, SelectField, SwitchRow, TextAreaInput, TextInput } from "../ui/controls.tsx";
import { DateTimeField } from "../ui/DateTimeField.tsx";
import {
  AccessSection,
  ConcurrencySection,
  DynamicOutflowSection,
  EventIdField,
  NotifySection,
} from "./roomTabsW6.tsx";

export interface TabProps {
  f: RoomDraft;
  set: (patch: Partial<RoomDraft>) => void;
  err: Record<string, string>;
  ro: boolean;
  isNew: boolean;
  layouts: { id: string; name: string }[];
  /** `GET /redis-instances` (null while loading / failed). */
  redis: RedisInstanceSummary[] | null;
  /** The room is published and live: the Valkey instance cannot change (API 409). */
  redisLocked: boolean;
  /** Active `challenge` access rules that apply to this room (review #85); 0 when unknown. */
  challengeRules: number;
}

const opts = <K extends string>(m: Record<K, string>) =>
  (Object.keys(m) as K[]).map((id) => ({ id, label: m[id] }));

const Grid = ({ children }: { children: React.ReactNode }) => (
  <div className="grid gap-5 sm:grid-cols-2">{children}</div>
);

export function GeneralTab(props: TabProps) {
  const { f, set, err, ro, isNew } = props;
  const venue = f.venue ?? { en: "", ar: "" };
  const setVenue = (v: { en: string; ar: string }) => set({ venue: v.en || v.ar ? v : null });
  return (
    <div className="flex flex-col gap-5">
      <Grid>
        <TextInput
          label={t.fields.id}
          help={t.fields.idHelp}
          value={f.id}
          onChange={(id) => set({ id })}
          error={err.id}
          isDisabled={ro || !isNew}
          placeholder="egypt-morocco"
          dir="ltr"
        />
        <SelectField
          label={t.fields.mode}
          value={f.mode}
          options={opts(t.fields.modes)}
          onChange={(mode) => set(withMode(f, mode))}
          isDisabled={ro}
        />
        <TextInput
          label={t.fields.nameEn}
          value={f.displayName.en}
          onChange={(en) => set({ displayName: { ...f.displayName, en } })}
          error={err["displayName.en"]}
          isDisabled={ro}
          dir="ltr"
        />
        <TextInput
          label={t.fields.nameAr}
          value={f.displayName.ar}
          onChange={(ar) => set({ displayName: { ...f.displayName, ar } })}
          error={err["displayName.ar"]}
          isDisabled={ro}
          dir="rtl"
        />
        <TextInput
          label={t.fields.venueEn}
          value={venue.en}
          onChange={(en) => setVenue({ ...venue, en })}
          error={err.venue}
          isDisabled={ro}
          dir="ltr"
        />
        <TextInput
          label={t.fields.venueAr}
          value={venue.ar}
          onChange={(ar) => setVenue({ ...venue, ar })}
          isDisabled={ro}
          dir="rtl"
        />
      </Grid>
      <AccessSection {...props} />
      {f.mode === "safety_net" && f.safetyNet ? (
        <SafetyNetSection
          sn={f.safetyNet}
          set={(safetyNet) => set({ safetyNet })}
          err={err}
          ro={ro}
        />
      ) : null}
      <SwitchRow
        label={t.fields.enabled}
        help={t.fields.enabledHelp}
        value={f.enabled}
        onChange={(enabled) => set({ enabled })}
        isDisabled={ro}
      />
    </div>
  );
}

function SafetyNetSection({
  sn,
  set,
  err,
  ro,
}: {
  sn: SafetyNetConfig;
  set: (sn: SafetyNetConfig) => void;
  err: Record<string, string>;
  ro: boolean;
}) {
  const up = (patch: Partial<SafetyNetConfig>) => set({ ...sn, ...patch });
  // Number fields: an emptied input is kept as NaN-free 0 so validation flags it.
  const n = (v: number | null) => v ?? 0;
  return (
    <section
      aria-labelledby="sn-title"
      className="flex flex-col gap-4 rounded-2xl border border-border p-5"
    >
      <div>
        <h3 id="sn-title" className="text-sm font-semibold">
          {t.fields.safetyNet}
        </h3>
        <p className="text-sm text-muted">{t.fields.safetyNetHelp}</p>
      </div>
      {err.safetyNet ? (
        <p role="alert" className="text-sm text-danger">
          {err.safetyNet}
        </p>
      ) : null}
      <Grid>
        <NumInput
          label={t.fields.snActivate}
          value={sn.activatePerMin}
          onChange={(v) => up({ activatePerMin: n(v) })}
          min={1}
          error={err["safetyNet.activatePerMin"]}
          isDisabled={ro}
        />
        <NumInput
          label={t.fields.snDeactivate}
          help={t.fields.snDeactivateHelp}
          value={sn.deactivatePerMin}
          onChange={(v) => up({ deactivatePerMin: n(v) })}
          min={0}
          error={err["safetyNet.deactivatePerMin"]}
          isDisabled={ro}
        />
        <NumInput
          label={t.fields.snAfter}
          value={sn.deactivateAfterMin}
          onChange={(v) => up({ deactivateAfterMin: n(v) })}
          min={1}
          max={1440}
          error={err["safetyNet.deactivateAfterMin"]}
          isDisabled={ro}
        />
        <SelectField
          label={t.fields.snPolicy}
          value={sn.timeoutPolicy}
          options={opts(t.fields.timeoutPolicies)}
          onChange={(timeoutPolicy) => up({ timeoutPolicy })}
          isDisabled={ro}
        />
        <NumInput
          label={t.fields.snSession}
          value={sn.timeoutSessionMin}
          onChange={(v) => up({ timeoutSessionMin: n(v) })}
          min={1}
          max={30}
          error={err["safetyNet.timeoutSessionMin"]}
          isDisabled={ro}
        />
        <NumInput
          label={t.fields.snTimeout}
          help={t.fields.snTimeoutHelp}
          value={sn.tryPassTimeoutMs}
          onChange={(v) => up({ tryPassTimeoutMs: n(v) })}
          min={300}
          max={800}
          error={err["safetyNet.tryPassTimeoutMs"]}
          isDisabled={ro}
        />
      </Grid>
    </section>
  );
}

const TZS = ["Africa/Cairo", "UTC", "Asia/Riyadh", "Asia/Dubai", "Europe/London"];

export function ScheduleTab({ f, set, err, ro }: TabProps) {
  const tz = f.schedule.timezone || DEFAULT_TZ;
  const sc = (patch: Partial<RoomDraft["schedule"]>) =>
    set({ schedule: { ...f.schedule, ...patch } });
  return (
    <I18nProvider locale={intlLocale()}>
      <div className="flex max-w-2xl flex-col gap-6">
        <SelectField
          label={t.fields.timezone}
          value={tz}
          options={(TZS.includes(tz) ? TZS : [tz, ...TZS]).map((z) => ({ id: z, label: z }))}
          onChange={(timezone) => sc({ timezone })}
          isDisabled={ro}
          className="max-w-xs"
          help={t.fields.timezoneHelp}
        />
        <DateTimeField
          label={t.fields.prequeueStartAt}
          value={f.schedule.prequeueStartAt}
          tz={tz}
          onChange={(v) => sc({ prequeueStartAt: v })}
          error={err["schedule.prequeueStartAt"]}
          isDisabled={ro}
        />
        <DateTimeField
          label={t.fields.startAt}
          value={f.schedule.startAt}
          tz={tz}
          onChange={(v) => sc({ startAt: v })}
          error={err["schedule.startAt"]}
          isDisabled={ro}
        />
        <DateTimeField
          label={t.fields.endAt}
          value={f.schedule.endAt}
          tz={tz}
          onChange={(v) => sc({ endAt: v })}
          error={err["schedule.endAt"]}
          isDisabled={ro}
        />
      </div>
    </I18nProvider>
  );
}

export function FlowTab(props: TabProps) {
  const { f, set, err, ro } = props;
  const n = (k: keyof RoomDraft, label: string, min: number, max: number, help?: string) => (
    <NumInput
      label={label}
      value={f[k] as number}
      onChange={(v) => set({ [k]: v ?? 0 } as Partial<RoomDraft>)}
      min={min}
      max={max}
      error={err[k] ?? (k === "bucketBurstSec" ? err["bucket.capacity"] : undefined)}
      help={help}
      isDisabled={ro}
    />
  );
  return (
    <div className="flex flex-col gap-6">
      <Grid>
        {n("outflowPerMin", t.fields.outflowPerMin, 1, 1_000_000, t.fields.outflowHelp)}
        {n("tickMs", t.fields.tickMs, 250, 5000, t.fields.tickHelp)}
        {n("bucketBurstSec", t.fields.bucketBurstSec, 1, 120, t.fields.bucketHelp)}
        {n("queueNumberValiditySec", t.fields.queueNumberValiditySec, 60, 86_400)}
        {n("maxRedirects", t.fields.maxRedirects, 1, 20)}
        {n("itemTtlSec", t.fields.itemTtlSec, 30, 86_400)}
        <NumInput
          label={t.fields.sessionValidityMin}
          value={f.session.validityMin}
          onChange={(v) => set({ session: { ...f.session, validityMin: v ?? 0 } })}
          min={1}
          max={1440}
          error={err["session.validityMin"]}
          isDisabled={ro}
        />
        <SelectField
          label={t.fields.sessionMode}
          value={f.session.mode}
          options={opts(t.fields.sessionModes)}
          // A concurrency cap only exists with a fixed window (API 422 concurrencyCap.sliding).
          onChange={(mode) =>
            set({
              session: { ...f.session, mode },
              ...(mode === "f" ? {} : { concurrencyCap: null }),
            })
          }
          isDisabled={ro}
        />
        {n("admissionTtlSec", t.fields.admissionTtlSec, 5, 120, t.fields.admissionHelp)}
      </Grid>
      <DynamicOutflowSection {...props} />
      <ConcurrencySection {...props} />
    </div>
  );
}

export function ProtectionTab(props: TabProps) {
  const { f, set, err, ro, challengeRules } = props;
  const noKey = !(f.captcha.siteKey ?? "").trim();
  return (
    <div className="flex flex-col gap-6">
      {challengeRules > 0 && noKey ? (
        <Alert status="warning">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>{t.fields.captchaKeyWarningTitle}</Alert.Title>
            <p className="text-sm">{t.fields.captchaKeyWarning(challengeRules)}</p>
            <Button
              size="sm"
              variant="outline"
              className="mt-2"
              onPress={() => navigate("access-rules")}
            >
              {t.fields.captchaKeyWarningLink}
            </Button>
          </Alert.Content>
        </Alert>
      ) : null}
      <Grid>
        <SelectField
          label={t.fields.identity}
          value={f.identityPolicy}
          options={opts(t.fields.identities)}
          // Notifications go to a signed-in account: none = off (API 422 otherwise).
          onChange={(identityPolicy) =>
            set({
              identityPolicy,
              ...(identityPolicy === "none" ? { notify: { ...f.notify, enabled: false } } : {}),
            })
          }
          isDisabled={ro}
        />
        <SelectField
          label={t.fields.failPolicy}
          value={f.failPolicy}
          options={opts(t.fields.failPolicies)}
          onChange={(failPolicy) => set({ failPolicy })}
          isDisabled={ro}
          help={t.fields.failHelp}
        />
      </Grid>
      <div className="grid gap-5 rounded-2xl border border-border p-5 sm:grid-cols-2">
        <SwitchRow
          label={t.fields.pow}
          help={t.fields.powHelp}
          value={f.pow.enabled}
          onChange={(enabled) => set({ pow: { ...f.pow, enabled } })}
          isDisabled={ro}
        />
        <NumInput
          label={t.fields.powDiff}
          value={f.pow.diff}
          onChange={(v) => set({ pow: { ...f.pow, diff: v ?? 0 } })}
          min={1}
          max={28}
          error={err["pow.diff"]}
          isDisabled={ro || !f.pow.enabled}
        />
        <NumInput
          label={t.fields.attestedPowDiff}
          help={`${t.fields.attestedPowDiffHelp}. ${t.fields.attestedPowDiffSame}`}
          value={f.attestedPowDiff}
          onChange={(attestedPowDiff) => set({ attestedPowDiff })}
          min={0}
          max={24}
          error={err.attestedPowDiff}
          isDisabled={ro}
        />
      </div>
      <div className="grid gap-5 rounded-2xl border border-border p-5 sm:grid-cols-2">
        <SelectField
          label={t.fields.captcha}
          value={f.captcha.mode}
          // Review H4: "risk" is offered only to show a legacy value; validation refuses it.
          options={opts(t.fields.captchaModes).filter(
            (o) => o.id !== "risk" || f.captcha.mode === "risk",
          )}
          onChange={(mode) => set({ captcha: { ...f.captcha, mode } })}
          error={err["captcha.mode"]}
          isDisabled={ro}
        />
        <TextInput
          label={t.fields.captchaSiteKey}
          value={f.captcha.siteKey ?? ""}
          onChange={(v) => set({ captcha: { ...f.captcha, siteKey: v || null } })}
          error={err["captcha.siteKey"]}
          isDisabled={ro || f.captcha.mode === "off"}
          dir="ltr"
        />
      </div>
      <SwitchRow
        label={t.fields.singleUse}
        help={t.fields.singleUseHelp}
        value={f.singleUseAdmission}
        onChange={(singleUseAdmission) => set({ singleUseAdmission })}
        isDisabled={ro}
      />
      <NotifySection {...props} />
    </div>
  );
}

export function DisplayTab({ f, set, err, ro, layouts }: TabProps) {
  const msg = f.message ?? { en: "", ar: "" };
  const setMsg = (m: { en: string; ar: string }) => set({ message: m.en || m.ar ? m : null });
  const layoutOpts = [
    { id: "", label: t.fields.layoutDefault },
    ...layouts.map((l) => ({ id: l.id, label: l.name })),
  ];
  return (
    <div className="flex flex-col gap-6">
      <Grid>
        <SelectField
          label={t.fields.layoutId}
          value={f.layoutId ?? ""}
          options={layoutOpts}
          onChange={(v) => set({ layoutId: v || null })}
          isDisabled={ro}
          help={t.fields.layoutHelp}
        />
        <SelectField
          label={t.fields.defaultLocale}
          value={f.defaultLocale}
          options={opts(t.fields.locales)}
          onChange={(defaultLocale) => set({ defaultLocale })}
          isDisabled={ro}
        />
      </Grid>
      {layouts.length > 0 ? (
        <CheckboxGroup
          value={f.allowedLayoutIds}
          onChange={(allowedLayoutIds) => set({ allowedLayoutIds })}
          isDisabled={ro}
          name="allowed-layouts"
        >
          <span className="text-sm font-medium">{t.fields.allowedLayouts}</span>
          <div className="flex flex-wrap gap-x-6 gap-y-2">
            {layouts.map((l) => (
              <Checkbox key={l.id} value={l.id}>
                <Checkbox.Content>
                  <Checkbox.Control>
                    <Checkbox.Indicator />
                  </Checkbox.Control>
                  {l.name}
                </Checkbox.Content>
              </Checkbox>
            ))}
          </div>
          {err.layoutId ? <p className="text-xs text-danger">{err.layoutId}</p> : null}
        </CheckboxGroup>
      ) : null}
      <Grid>
        <SwitchRow
          label={t.fields.showUsersAhead}
          help={t.fields.showUsersAheadHelp}
          value={f.showUsersAhead}
          onChange={(showUsersAhead) => set({ showUsersAhead })}
          isDisabled={ro}
        />
        <NumInput
          label={t.fields.usersAheadCap}
          value={f.usersAheadCap}
          onChange={(usersAheadCap) => set({ usersAheadCap })}
          min={1}
          error={err.usersAheadCap}
          help={t.fields.optional}
          isDisabled={ro || !f.showUsersAhead}
        />
        <NumInput
          label={t.fields.pollAfterSec}
          value={f.pollAfterSec}
          onChange={(v) => set({ pollAfterSec: v ?? 0 })}
          min={1}
          max={60}
          error={err.pollAfterSec}
          isDisabled={ro}
        />
      </Grid>
      <Grid>
        <TextAreaInput
          label={t.fields.messageEn}
          help={t.fields.messageHelp}
          value={msg.en}
          onChange={(en) => setMsg({ ...msg, en })}
          error={err.message}
          isDisabled={ro}
          dir="ltr"
          rows={2}
        />
        <TextAreaInput
          label={t.fields.messageAr}
          value={msg.ar}
          onChange={(ar) => setMsg({ ...msg, ar })}
          isDisabled={ro}
          dir="rtl"
          rows={2}
        />
      </Grid>
    </div>
  );
}

function Section({
  title,
  children,
  defaultExpanded,
}: {
  title: string;
  children: React.ReactNode;
  defaultExpanded?: boolean;
}) {
  return (
    <Disclosure
      defaultExpanded={defaultExpanded}
      className="rounded-2xl border border-border bg-surface px-4"
    >
      <Disclosure.Heading>
        <Disclosure.Trigger className="flex w-full items-center justify-between py-3 text-sm font-semibold">
          {title}
          <Disclosure.Indicator />
        </Disclosure.Trigger>
      </Disclosure.Heading>
      <Disclosure.Content>
        <div className="pb-4">{children}</div>
      </Disclosure.Content>
    </Disclosure>
  );
}

export function AdvancedTab(props: TabProps) {
  const { f, set, err, ro, redis, redisLocked } = props;
  return (
    <div className="flex flex-col gap-4">
      <Section title={t.editor.infra} defaultExpanded>
        <RedisInstanceField f={f} set={set} err={err} ro={ro} redis={redis} locked={redisLocked} />
      </Section>
      <Section title={t.editor.targets} defaultExpanded>
        <div className="flex flex-col gap-5">
          <TextAreaInput
            label={t.fields.allowlist}
            help={t.fields.allowlistHelp}
            value={f.targetAllowlist.join("\n")}
            onChange={(v) =>
              set({
                targetAllowlist: v
                  .split("\n")
                  .map((s) => s.trim())
                  .filter(Boolean),
              })
            }
            error={Object.entries(err).find(([k]) => k.startsWith("targetAllowlist"))?.[1]}
            isDisabled={ro}
            rows={3}
            dir="ltr"
          />
          <TextInput
            label={t.fields.afterRedirectUrl}
            value={f.afterRedirectUrl ?? ""}
            onChange={(v) => set({ afterRedirectUrl: v || null })}
            error={err.afterRedirectUrl}
            help={t.fields.optional}
            isDisabled={ro}
            dir="ltr"
          />
        </div>
      </Section>
      <Section title={t.editor.noShow}>
        <div className="grid gap-5 sm:grid-cols-3">
          <SwitchRow
            label={t.fields.noShowEnabled}
            help={t.fields.noShowHelp}
            value={f.noShow.enabled}
            onChange={(enabled) => set({ noShow: { ...f.noShow, enabled } })}
            isDisabled={ro}
          />
          <NumInput
            label={t.fields.noShowAlpha}
            value={f.noShow.alpha}
            onChange={(v) => set({ noShow: { ...f.noShow, alpha: v ?? 0 } })}
            min={0}
            max={1}
            step={0.05}
            error={err["noShow.alpha"]}
            isDisabled={ro || !f.noShow.enabled}
          />
          <NumInput
            label={t.fields.noShowBeta}
            value={f.noShow.beta}
            onChange={(v) => set({ noShow: { ...f.noShow, beta: v ?? 0 } })}
            min={0}
            max={1}
            step={0.05}
            error={err["noShow.beta"]}
            isDisabled={ro || !f.noShow.enabled}
          />
        </div>
      </Section>
      <Section title={t.editor.planning}>
        <Grid>
          <NumInput
            label={t.fields.expectedPeak}
            value={f.expectedPeak}
            onChange={(expectedPeak) => set({ expectedPeak })}
            min={1}
            error={err.expectedPeak}
            help={t.fields.optional}
            isDisabled={ro}
          />
          <TextInput
            label={t.fields.linkedRooms}
            help={t.fields.linkedRoomsHelp}
            value={f.linkedRoomIds.join(", ")}
            onChange={(v) =>
              set({
                linkedRoomIds: v
                  .split(",")
                  .map((s) => s.trim())
                  .filter(Boolean),
              })
            }
            isDisabled={ro}
            dir="ltr"
          />
          <EventIdField {...props} />
        </Grid>
      </Section>
    </div>
  );
}

/** Valkey instance select: ping and room count per instance; read-only while the room is live. */
function RedisInstanceField({
  f,
  set,
  err,
  ro,
  redis,
  locked,
}: Pick<TabProps, "f" | "set" | "err" | "ro" | "redis"> & { locked: boolean }) {
  const list = redis ?? [];
  // The draft's instance may be missing from the list (renamed in config): keep it selectable.
  const names = list.some((r) => r.name === f.redisInstance)
    ? list
    : [{ name: f.redisInstance, kind: "url" as const, roomCount: 0, pingMs: null }, ...list];
  const current = names.find((r) => r.name === f.redisInstance);
  return (
    <div className="flex max-w-xl flex-col gap-3">
      <SelectField
        label={t.fields.redisInstance}
        value={f.redisInstance}
        options={names.map((r) => ({
          id: r.name,
          label: `${r.name} · ${t.fields.redisKind[r.kind]} · ${t.fields.redisPing(r.pingMs)} · ${t.fields.redisRooms(r.roomCount)}`,
        }))}
        onChange={(redisInstance) => set({ redisInstance })}
        isDisabled={ro || locked}
        help={t.fields.redisInstanceHelp}
      />
      {err.redisInstance ? <p className="text-xs text-danger">{err.redisInstance}</p> : null}
      {redis === null ? <p className="text-xs text-muted">{t.fields.redisNone}</p> : null}
      {current && current.pingMs === null && redis ? (
        <p className="text-xs text-warning">
          {current.name}: {t.fields.redisPing(null)}
        </p>
      ) : null}
      {locked ? (
        <Alert status="warning">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Description>{t.fields.redisLocked}</Alert.Description>
          </Alert.Content>
        </Alert>
      ) : null}
    </div>
  );
}
