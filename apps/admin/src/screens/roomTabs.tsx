import type { RoomDraft } from "@flowgate/protocol";
import { Checkbox, CheckboxGroup, Disclosure } from "@heroui/react";
import { I18nProvider } from "react-aria-components";
import { t } from "../i18n/index.ts";
import { DEFAULT_TZ } from "../lib/datetime.ts";
import { NumInput, SelectField, SwitchRow, TextAreaInput, TextInput } from "../ui/controls.tsx";
import { DateTimeField } from "../ui/DateTimeField.tsx";

export interface TabProps {
  f: RoomDraft;
  set: (patch: Partial<RoomDraft>) => void;
  err: Record<string, string>;
  ro: boolean;
  isNew: boolean;
  layouts: { id: string; name: string }[];
}

const opts = <K extends string>(m: Record<K, string>) =>
  (Object.keys(m) as K[]).map((id) => ({ id, label: m[id] }));

const Grid = ({ children }: { children: React.ReactNode }) => (
  <div className="grid gap-5 sm:grid-cols-2">{children}</div>
);

export function GeneralTab({ f, set, err, ro, isNew }: TabProps) {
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
          onChange={(mode) => set({ mode })}
          isDisabled={ro}
        />
        <TextInput
          label={t.fields.nameEn}
          value={f.displayName.en}
          onChange={(en) => set({ displayName: { ...f.displayName, en } })}
          error={err["displayName.en"]}
          isDisabled={ro}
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
        />
        <TextInput
          label={t.fields.venueAr}
          value={venue.ar}
          onChange={(ar) => setVenue({ ...venue, ar })}
          isDisabled={ro}
          dir="rtl"
        />
      </Grid>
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

const TZS = ["Africa/Cairo", "UTC", "Asia/Riyadh", "Asia/Dubai", "Europe/London"];

export function ScheduleTab({ f, set, err, ro }: TabProps) {
  const tz = f.schedule.timezone || DEFAULT_TZ;
  const sc = (patch: Partial<RoomDraft["schedule"]>) =>
    set({ schedule: { ...f.schedule, ...patch } });
  return (
    <I18nProvider locale="en-GB">
      <div className="flex max-w-2xl flex-col gap-6">
        <SelectField
          label={t.fields.timezone}
          value={tz}
          options={(TZS.includes(tz) ? TZS : [tz, ...TZS]).map((z) => ({ id: z, label: z }))}
          onChange={(timezone) => sc({ timezone })}
          isDisabled={ro}
          className="max-w-xs"
          help="Times are entered and shown in this timezone; they are stored as UTC."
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

export function FlowTab({ f, set, err, ro }: TabProps) {
  const n = (k: keyof RoomDraft, label: string, min: number, max: number, help?: string) => (
    <NumInput
      label={label}
      value={f[k] as number}
      onChange={(v) => set({ [k]: v ?? 0 } as Partial<RoomDraft>)}
      min={min}
      max={max}
      error={err[k]}
      help={help}
      isDisabled={ro}
    />
  );
  return (
    <div className="flex flex-col gap-6">
      <Grid>
        {n(
          "outflowPerMin",
          t.fields.outflowPerMin,
          1,
          1_000_000,
          "How many visitors may enter the protected site each minute.",
        )}
        {n("tickMs", t.fields.tickMs, 250, 5000, "How often the controller admits the next batch.")}
        {n(
          "bucketBurstSec",
          t.fields.bucketBurstSec,
          1,
          120,
          "Redeem bucket capacity = outflow/60 × burst.",
        )}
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
          onChange={(mode) => set({ session: { ...f.session, mode } })}
          isDisabled={ro}
        />
        {n("admissionTtlSec", t.fields.admissionTtlSec, 5, 120, "At most 120 s.")}
      </Grid>
    </div>
  );
}

export function ProtectionTab({ f, set, err, ro }: TabProps) {
  return (
    <div className="flex flex-col gap-6">
      <Grid>
        <SelectField
          label={t.fields.identity}
          value={f.identityPolicy}
          options={opts(t.fields.identities)}
          onChange={(identityPolicy) => set({ identityPolicy })}
          isDisabled={ro}
        />
        <SelectField
          label={t.fields.failPolicy}
          value={f.failPolicy}
          options={opts(t.fields.failPolicies)}
          onChange={(failPolicy) => set({ failPolicy })}
          isDisabled={ro}
          help="Active rooms should fail closed."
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
      </div>
      <div className="grid gap-5 rounded-2xl border border-border p-5 sm:grid-cols-2">
        <SelectField
          label={t.fields.captcha}
          value={f.captcha.mode}
          options={opts(t.fields.captchaModes)}
          onChange={(mode) => set({ captcha: { ...f.captcha, mode } })}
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
          help="Design it under Layouts."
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

export function AdvancedTab({ f, set, err, ro }: TabProps) {
  return (
    <div className="flex flex-col gap-4">
      <Section title="Targets and redirects" defaultExpanded>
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
      <Section title="No-show compensation">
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
      <Section title="Planning and links">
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
        </Grid>
      </Section>
    </div>
  );
}
