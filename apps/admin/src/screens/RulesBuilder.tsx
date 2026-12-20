import type {
  IntegrationRule,
  Trigger,
  TriggerOperator,
  TriggerPart,
  TriggerValidator,
} from "@flowgate/protocol";
import { Button, Chip } from "@heroui/react";
import {
  emptyPart,
  emptyRule,
  emptyTrigger,
  move,
  needsName,
  needsValues,
} from "../forms/integration.ts";
import { t } from "../i18n/index.ts";
import { SelectField, SwitchRow, TextAreaInput, TextInput } from "../ui/controls.tsx";
import { IconArrowDown, IconArrowUp, IconPlus, IconTrash } from "../ui/icons.tsx";

export interface RoomOption {
  id: string;
  label: string;
}

const keys = <K extends string>(m: Record<K, string>) =>
  (Object.keys(m) as K[]).map((id) => ({ id, label: m[id] }));

function IconAction({
  label,
  onPress,
  isDisabled,
  children,
}: {
  label: string;
  onPress: () => void;
  isDisabled?: boolean;
  children: React.ReactNode;
}) {
  return (
    <Button
      isIconOnly
      size="sm"
      variant="ghost"
      aria-label={label}
      isDisabled={isDisabled}
      onPress={onPress}
    >
      {children}
    </Button>
  );
}

function PartEditor({
  part,
  path,
  err,
  ro,
  onChange,
  onRemove,
  canRemove,
}: {
  part: TriggerPart;
  path: string;
  err: Record<string, string>;
  ro: boolean;
  onChange: (p: TriggerPart) => void;
  onRemove: () => void;
  canRemove: boolean;
}) {
  const I = t.integrations;
  return (
    <div className="flex flex-col gap-3 rounded-xl border border-border bg-surface p-3">
      <div className="grid gap-3 sm:grid-cols-3">
        <SelectField<TriggerValidator>
          label={I.validator}
          value={part.validator}
          options={keys(I.validators)}
          onChange={(validator) => onChange({ ...part, validator })}
          isDisabled={ro}
        />
        {needsName(part) ? (
          <TextInput
            label={I.partName}
            value={part.name ?? ""}
            onChange={(name) => onChange({ ...part, name })}
            error={err[`${path}.name`]}
            isDisabled={ro}
            dir="ltr"
          />
        ) : null}
        <SelectField<TriggerOperator>
          label={I.operator}
          value={part.operator}
          options={keys(I.operators)}
          onChange={(operator) => onChange({ ...part, operator })}
          isDisabled={ro}
        />
      </div>
      {needsValues(part.operator) ? (
        <TextAreaInput
          label={I.values}
          value={part.values.join("\n")}
          onChange={(v) => onChange({ ...part, values: v.split("\n") })}
          error={err[`${path}.values`]}
          isDisabled={ro}
          rows={2}
          dir="ltr"
        />
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-wrap gap-6">
          <SwitchRow
            label={I.negate}
            value={part.negate}
            onChange={(negate) => onChange({ ...part, negate })}
            isDisabled={ro}
          />
          <SwitchRow
            label={I.ignoreCase}
            value={part.ignoreCase}
            onChange={(ignoreCase) => onChange({ ...part, ignoreCase })}
            isDisabled={ro}
          />
        </div>
        <IconAction label={I.removePart} onPress={onRemove} isDisabled={ro || !canRemove}>
          <IconTrash />
        </IconAction>
      </div>
    </div>
  );
}

function TriggerEditor({
  trigger,
  index,
  path,
  err,
  ro,
  onChange,
  onRemove,
}: {
  trigger: Trigger;
  index: number;
  path: string;
  err: Record<string, string>;
  ro: boolean;
  onChange: (t: Trigger) => void;
  onRemove: () => void;
}) {
  const I = t.integrations;
  const setPart = (k: number, p: TriggerPart) =>
    onChange({ ...trigger, parts: trigger.parts.map((x, i) => (i === k ? p : x)) });
  return (
    <fieldset className="flex flex-col gap-3 rounded-2xl border border-border p-4">
      <legend className="px-1 text-sm font-semibold">{I.triggerN(index + 1)}</legend>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <SelectField
          label={I.logic}
          value={trigger.logic}
          options={keys(I.logics)}
          onChange={(logic) => onChange({ ...trigger, logic })}
          isDisabled={ro}
          className="max-w-xs"
        />
        <Button size="sm" variant="ghost" isDisabled={ro} onPress={onRemove}>
          <IconTrash />
          {I.removeTrigger}
        </Button>
      </div>
      {err[`${path}.parts`] ? <p className="text-xs text-danger">{err[`${path}.parts`]}</p> : null}
      {trigger.parts.map((p, k) => (
        <PartEditor
          // biome-ignore lint/suspicious/noArrayIndexKey: parts have no ids; order is the identity
          key={k}
          part={p}
          path={`${path}.parts[${k}]`}
          err={err}
          ro={ro}
          onChange={(np) => setPart(k, np)}
          onRemove={() => onChange({ ...trigger, parts: trigger.parts.filter((_, i) => i !== k) })}
          canRemove={trigger.parts.length > 1}
        />
      ))}
      <Button
        size="sm"
        variant="outline"
        className="self-start"
        isDisabled={ro}
        onPress={() => onChange({ ...trigger, parts: [...trigger.parts, emptyPart()] })}
      >
        <IconPlus />
        {I.addPart}
      </Button>
    </fieldset>
  );
}

function RuleCard({
  rule,
  index,
  total,
  err,
  ro,
  rooms,
  layouts,
  onChange,
  onMove,
  onRemove,
}: {
  rule: IntegrationRule;
  index: number;
  total: number;
  err: Record<string, string>;
  ro: boolean;
  rooms: RoomOption[];
  layouts: RoomOption[];
  onChange: (r: IntegrationRule) => void;
  onMove: (to: number) => void;
  onRemove: () => void;
}) {
  const I = t.integrations;
  const at = `rules[${index}]`;
  const a = rule.action;
  const setTrigger = (j: number, tr: Trigger) =>
    onChange({ ...rule, triggers: rule.triggers.map((x, i) => (i === j ? tr : x)) });
  return (
    <li className="flex flex-col gap-4 rounded-2xl border border-border bg-surface p-5">
      <div className="flex items-start gap-3">
        <Chip size="sm" variant="soft" color="accent" className="mt-7 tnum">
          {index + 1}
        </Chip>
        <TextInput
          label={I.ruleName}
          value={rule.name}
          onChange={(name) => onChange({ ...rule, name })}
          error={err[`${at}.name`]}
          isDisabled={ro}
          className="flex-1"
        />
        <div className="mt-6 flex gap-1">
          <IconAction
            label={`${I.moveUp}: ${rule.name || index + 1}`}
            onPress={() => onMove(index - 1)}
            isDisabled={ro || index === 0}
          >
            <IconArrowUp />
          </IconAction>
          <IconAction
            label={`${I.moveDown}: ${rule.name || index + 1}`}
            onPress={() => onMove(index + 1)}
            isDisabled={ro || index === total - 1}
          >
            <IconArrowDown />
          </IconAction>
          <IconAction
            label={`${I.removeRule}: ${rule.name || index + 1}`}
            onPress={onRemove}
            isDisabled={ro}
          >
            <IconTrash />
          </IconAction>
        </div>
      </div>

      <h4 className="text-sm font-semibold">{I.triggers}</h4>
      {err[`${at}.triggers`] ? (
        <p className="text-xs text-danger">{err[`${at}.triggers`]}</p>
      ) : null}
      {rule.triggers.map((tr, j) => (
        <TriggerEditor
          // biome-ignore lint/suspicious/noArrayIndexKey: triggers have no ids; order is the identity
          key={j}
          trigger={tr}
          index={j}
          path={`${at}.triggers[${j}]`}
          err={err}
          ro={ro}
          onChange={(x) => setTrigger(j, x)}
          onRemove={() => onChange({ ...rule, triggers: rule.triggers.filter((_, i) => i !== j) })}
        />
      ))}
      <Button
        size="sm"
        variant="outline"
        className="self-start"
        isDisabled={ro}
        onPress={() => onChange({ ...rule, triggers: [...rule.triggers, emptyTrigger()] })}
      >
        <IconPlus />
        {I.addTrigger}
      </Button>

      <h4 className="text-sm font-semibold">{I.action}</h4>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <SelectField
          label={I.action}
          value={a.type}
          options={keys(I.actions)}
          onChange={(type) => onChange({ ...rule, action: { ...a, type } })}
          isDisabled={ro}
        />
        {a.type !== "ignore" ? (
          <div className="flex flex-col gap-1">
            <SelectField
              label={I.actionRid}
              value={a.rid}
              options={
                rooms.some((r) => r.id === a.rid) || !a.rid
                  ? rooms
                  : [{ id: a.rid, label: a.rid }, ...rooms]
              }
              onChange={(rid) => onChange({ ...rule, action: { ...a, rid } })}
              isDisabled={ro}
            />
            {err[`${at}.action.rid`] ? (
              <p className="text-xs text-danger">{err[`${at}.action.rid`]}</p>
            ) : null}
          </div>
        ) : null}
        {a.type === "queue" ? (
          <>
            <SelectField
              label={I.actionLayout}
              value={a.layoutId ?? ""}
              options={[{ id: "", label: I.layoutNone }, ...layouts]}
              onChange={(layoutId) => {
                const { layoutId: _drop, ...rest } = a;
                onChange({ ...rule, action: layoutId ? { ...rest, layoutId } : rest });
              }}
              isDisabled={ro}
            />
            <SelectField
              label={I.actionLocale}
              value={a.locale ?? ""}
              options={[
                { id: "", label: I.localeNone },
                { id: "ar", label: t.fields.locales.ar },
                { id: "en", label: t.fields.locales.en },
              ]}
              onChange={(locale) => {
                const { locale: _drop, ...rest } = a;
                onChange({
                  ...rule,
                  action: locale ? { ...rest, locale: locale as "ar" | "en" } : rest,
                });
              }}
              isDisabled={ro}
            />
          </>
        ) : null}
      </div>
    </li>
  );
}

/** Ordered rules builder: first matching rule wins. Pure view: state lives in the editor. */
export function RulesBuilder({
  rules,
  onChange,
  err,
  ro,
  rooms,
  layouts,
}: {
  rules: IntegrationRule[];
  onChange: (r: IntegrationRule[]) => void;
  err: Record<string, string>;
  ro: boolean;
  rooms: RoomOption[];
  layouts: RoomOption[];
}) {
  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-muted">{t.integrations.rulesHelp}</p>
      <ol className="flex flex-col gap-4">
        {rules.map((r, i) => (
          <RuleCard
            // biome-ignore lint/suspicious/noArrayIndexKey: rules have no ids; order is the identity
            key={i}
            rule={r}
            index={i}
            total={rules.length}
            err={err}
            ro={ro}
            rooms={rooms}
            layouts={layouts}
            onChange={(nr) => onChange(rules.map((x, k) => (k === i ? nr : x)))}
            onMove={(to) => onChange(move(rules, i, to))}
            onRemove={() => onChange(rules.filter((_, k) => k !== i))}
          />
        ))}
      </ol>
      <Button
        variant="outline"
        className="self-start"
        isDisabled={ro}
        onPress={() => onChange([...rules, emptyRule(rooms[0]?.id ?? "")])}
      >
        <IconPlus />
        {t.integrations.addRule}
      </Button>
    </div>
  );
}
