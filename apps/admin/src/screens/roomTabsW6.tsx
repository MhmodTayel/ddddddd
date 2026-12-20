import type { DynamicOutflowConfig } from "@flowgate/protocol";
import { Alert } from "@heroui/react";
import { defaultDynamicOutflow } from "../forms/roomForm.ts";
import { t } from "../i18n/index.ts";
import { BackendHealthPanel } from "../ui/BackendHealthPanel.tsx";
import { NumInput, SelectField, SwitchRow, TextInput } from "../ui/controls.tsx";
import type { TabProps } from "./roomTabs.tsx";

const box = "flex flex-col gap-4 rounded-2xl border border-border p-5";

function SectionHead({ id, title, help }: { id: string; title: string; help?: string }) {
  return (
    <div>
      <h3 id={id} className="text-sm font-semibold">
        {title}
      </h3>
      {help ? <p className="text-sm text-muted">{help}</p> : null}
    </div>
  );
}

/** General tab: public or invite-only. */
export function AccessSection({ f, set, err, ro, isNew }: TabProps) {
  const options = [
    { id: "public" as const, label: t.fields.accessModes.public },
    { id: "invite" as const, label: t.fields.accessModes.invite },
  ];
  return (
    <section aria-labelledby="access-title" className={box}>
      <SectionHead id="access-title" title={t.fields.accessTitle} help={t.fields.accessHelp} />
      <div className="max-w-xl">
        <SelectField
          label={t.fields.access}
          value={f.access}
          options={options}
          onChange={(access) => set({ access })}
          isDisabled={ro}
        />
        {err.access ? <p className="mt-1 text-xs text-danger">{err.access}</p> : null}
      </div>
      {f.access === "invite" ? (
        <Alert status="accent">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Description>
              {t.fields.accessInviteNote}
              {isNew ? ` ${t.invites.noListsWarning}` : ""}
            </Alert.Description>
          </Alert.Content>
        </Alert>
      ) : null}
    </section>
  );
}

/** Flow tab: AIMD outflow driven by checkout health, with the back end's live health beside it. */
export function DynamicOutflowSection({ f, set, err, ro }: TabProps) {
  const c = f.dynamicOutflow;
  const up = (patch: Partial<DynamicOutflowConfig>) =>
    c && set({ dynamicOutflow: { ...c, ...patch } });
  const n = (v: number | null) => v ?? 0;
  const e = (k: keyof DynamicOutflowConfig) => err[`dynamicOutflow.${k}`];
  return (
    <section aria-labelledby="dyn-title" className={box}>
      <SectionHead id="dyn-title" title={t.fields.dynamicTitle} help={t.fields.dynamicHelp} />
      <SwitchRow
        label={t.fields.dynamicSwitch}
        help={t.fields.dynamicSwitchHelp}
        value={c !== null}
        onChange={(on) =>
          set({ dynamicOutflow: on ? defaultDynamicOutflow(f.outflowPerMin) : null })
        }
        isDisabled={ro}
      />
      {c ? (
        <>
          <div className="grid gap-5 sm:grid-cols-2">
            <TextInput
              label={t.fields.doBackend}
              help={t.fields.doBackendHelp}
              value={c.backend}
              onChange={(backend) => up({ backend })}
              error={e("backend")}
              isDisabled={ro}
              dir="ltr"
              placeholder="checkout-main"
            />
            <div />
            <NumInput
              label={t.fields.doMin}
              help={t.fields.doRangeHelp(f.outflowPerMin)}
              value={c.minPerMin}
              onChange={(v) => up({ minPerMin: n(v) })}
              min={1}
              error={e("minPerMin")}
              isDisabled={ro}
            />
            <NumInput
              label={t.fields.doMax}
              value={c.maxPerMin}
              onChange={(v) => up({ maxPerMin: n(v) })}
              min={1}
              error={e("maxPerMin")}
              isDisabled={ro}
            />
            <NumInput
              label={t.fields.doIncrease}
              help={t.fields.doIncreaseHelp}
              value={c.increasePct}
              onChange={(v) => up({ increasePct: n(v) })}
              min={1}
              max={50}
              error={e("increasePct")}
              isDisabled={ro}
            />
            <NumInput
              label={t.fields.doDecrease}
              help={t.fields.doDecreaseHelp}
              value={c.decreaseFactor}
              onChange={(v) => up({ decreaseFactor: n(v) })}
              min={0.3}
              max={0.95}
              step={0.05}
              error={e("decreaseFactor")}
              isDisabled={ro}
            />
            <NumInput
              label={t.fields.doStep}
              help={t.fields.doStepHelp}
              value={c.stepSec}
              onChange={(v) => up({ stepSec: n(v) })}
              min={10}
              max={300}
              error={e("stepSec")}
              isDisabled={ro}
            />
            <NumInput
              label={t.fields.doStale}
              help={t.fields.doStaleHelp}
              value={c.staleAfterSec}
              onChange={(v) => up({ staleAfterSec: n(v) })}
              min={30}
              max={600}
              error={e("staleAfterSec")}
              isDisabled={ro}
            />
            <NumInput
              label={t.fields.doSloP95}
              value={c.sloP95Ms}
              onChange={(v) => up({ sloP95Ms: n(v) })}
              min={1}
              error={e("sloP95Ms")}
              isDisabled={ro}
            />
            <NumInput
              label={t.fields.doSloError}
              help={t.fields.doSloErrorHelp}
              value={c.sloErrorRate}
              onChange={(v) => up({ sloErrorRate: n(v) })}
              min={0}
              max={1}
              step={0.005}
              error={e("sloErrorRate")}
              isDisabled={ro}
            />
          </div>
          <BackendHealthPanel cfg={c} roomId={f.id} />
        </>
      ) : null}
    </section>
  );
}

/** Flow tab: max admitted visitors with a live session; only with a fixed session window. */
export function ConcurrencySection({ f, set, err, ro }: TabProps) {
  const fixed = f.session.mode === "f";
  const on = f.concurrencyCap !== null;
  return (
    <section aria-labelledby="cap-title" className={box}>
      <SectionHead
        id="cap-title"
        title={t.fields.concurrencyTitle}
        help={t.fields.concurrencyHelp}
      />
      {!fixed ? (
        <Alert status="warning">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Description>{t.fields.concurrencyNeedsFixed}</Alert.Description>
          </Alert.Content>
        </Alert>
      ) : null}
      <div className="grid items-start gap-5 sm:grid-cols-2">
        <SwitchRow
          label={t.fields.concurrencySwitch}
          value={on}
          onChange={(v) =>
            set({ concurrencyCap: v ? Math.max(1, Math.round(f.outflowPerMin * 2)) : null })
          }
          isDisabled={ro || !fixed}
        />
        <NumInput
          label={t.fields.concurrencyValue}
          value={f.concurrencyCap}
          onChange={(v) => set({ concurrencyCap: v })}
          min={1}
          error={err.concurrencyCap}
          isDisabled={ro || !fixed || !on}
        />
      </div>
    </section>
  );
}

/** Protection tab: "turn is near" notifications (need a signed-in visitor). */
export function NotifySection({ f, set, err, ro }: TabProps) {
  const noIdentity = f.identityPolicy === "none";
  const lead = f.notify.leadSec;
  return (
    <section aria-labelledby="notify-title" className={box}>
      <SectionHead id="notify-title" title={t.fields.notifyTitle} help={t.fields.notifyHelp} />
      {noIdentity ? (
        <Alert status="warning">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Description>{t.fields.notifyNeedsIdentity}</Alert.Description>
          </Alert.Content>
        </Alert>
      ) : null}
      <div className="grid items-start gap-5 sm:grid-cols-2">
        <SwitchRow
          label={t.fields.notifySwitch}
          value={f.notify.enabled}
          onChange={(enabled) => set({ notify: { ...f.notify, enabled } })}
          isDisabled={ro || noIdentity}
        />
        <NumInput
          label={t.fields.notifyLead}
          help={t.fields.notifyLeadHelp}
          value={lead}
          onChange={(v) => set({ notify: { ...f.notify, leadSec: v ?? 0 } })}
          min={0}
          max={3600}
          error={err["notify.leadSec"]}
          isDisabled={ro || noIdentity || !f.notify.enabled}
        />
      </div>
      {err["notify.enabled"] ? (
        <p role="alert" className="text-sm text-danger">
          {err["notify.enabled"]}
        </p>
      ) : null}
    </section>
  );
}

/** Advanced tab (planning and links). */
export function EventIdField({ f, set, err, ro }: TabProps) {
  return (
    <TextInput
      label={t.fields.eventId}
      help={t.fields.eventIdHelp}
      value={f.tazkartiEventId ?? ""}
      onChange={(v: string) => set({ tazkartiEventId: v === "" ? null : v })}
      error={err.tazkartiEventId}
      isDisabled={ro}
      dir="ltr"
    />
  );
}
