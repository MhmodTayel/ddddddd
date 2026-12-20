import type { AssetRef, LayoutBlock, LocalizedText, QueueUiState } from "@flowgate/protocol";
import { Button, Checkbox, CheckboxGroup, Drawer } from "@heroui/react";
import { getLang, t } from "../i18n/index.ts";
import { blockLabel } from "../layout/draft.ts";
import { PREVIEW_STATES, stateLabel } from "../layout/preview.ts";
import { SelectField, SwitchRow, TextAreaInput, TextInput } from "../ui/controls.tsx";
import { AssetUpload } from "./AssetUpload.tsx";

function Bilingual({
  label,
  value,
  onChange,
  multiline,
}: {
  label: string;
  value: LocalizedText | undefined;
  onChange: (v: LocalizedText) => void;
  multiline?: boolean;
}) {
  const C = multiline ? TextAreaInput : TextInput;
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <C
        label={t.layoutEditor.bilingualEn(label)}
        value={value?.en ?? ""}
        onChange={(en) => onChange({ ...value, en })}
        dir="ltr"
      />
      <C
        label={t.layoutEditor.bilingualAr(label)}
        value={value?.ar ?? ""}
        onChange={(ar) => onChange({ ...value, ar })}
        dir="rtl"
      />
    </div>
  );
}

const opts = <K extends string>(ids: readonly K[], names?: Record<string, string>) =>
  ids.map((id) => ({ id, label: names?.[id] ?? id }));

function Fields({ b, onChange }: { b: LayoutBlock; onChange: (b: LayoutBlock) => void }) {
  const F = t.blocks.fields;
  switch (b.type) {
    case "queue-status":
      return (
        <div className="flex flex-col gap-3">
          {(Object.keys(b.show) as (keyof typeof b.show)[]).map((k) => (
            <SwitchRow
              key={k}
              label={t.blocks.show[k] ?? k}
              value={b.show[k]}
              onChange={(v) => onChange({ ...b, show: { ...b.show, [k]: v } })}
            />
          ))}
        </div>
      );
    case "logo":
    case "spacer":
      return (
        <SelectField
          label={F.size}
          value={b.size}
          options={opts(["sm", "md", "lg"] as const, t.blocks.sizes)}
          onChange={(size) => onChange({ ...b, size })}
        />
      );
    case "heading":
      return (
        <div className="flex flex-col gap-4">
          <Bilingual label={F.text} value={b.text} onChange={(text) => onChange({ ...b, text })} />
          <SelectField
            label={F.level}
            value={String(b.level) as "1" | "2" | "3"}
            options={opts(["1", "2", "3"] as const)}
            onChange={(l) => onChange({ ...b, level: Number(l) as 1 | 2 | 3 })}
          />
        </div>
      );
    case "text":
      return (
        <Bilingual
          label={F.markdown}
          multiline
          value={b.markdown}
          onChange={(markdown) => onChange({ ...b, markdown })}
        />
      );
    case "image":
      return (
        <div className="flex flex-col gap-4">
          <AssetUpload
            label={F.image}
            kind="image"
            value={b.asset}
            onChange={(a: AssetRef | undefined) => a && onChange({ ...b, asset: a })}
          />
          <TextInput
            label={F.link}
            value={b.href ?? ""}
            onChange={(href) => onChange({ ...b, ...(href ? { href } : { href: undefined }) })}
            dir="ltr"
          />
          <SwitchRow
            label={F.rounded}
            value={b.rounded}
            onChange={(rounded) => onChange({ ...b, rounded })}
          />
        </div>
      );
    case "notice":
      return (
        <div className="flex flex-col gap-4">
          <SelectField
            label={F.style}
            value={b.status}
            options={opts(
              ["default", "accent", "success", "warning", "danger"] as const,
              t.blocks.statuses,
            )}
            onChange={(status) => onChange({ ...b, status })}
          />
          <Bilingual
            label={F.title}
            value={b.title}
            onChange={(title) => onChange({ ...b, title })}
          />
          <Bilingual
            label={F.body}
            multiline
            value={b.body}
            onChange={(body) => onChange({ ...b, body })}
          />
        </div>
      );
    case "countdown":
      return <p className="text-sm text-muted">{F.countdownNote}</p>;
    case "faq":
      return (
        <div className="flex flex-col gap-4">
          {b.items.map((it, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: items have no ids; order is the identity
            <div key={i} className="flex flex-col gap-3 rounded-xl border border-border p-3">
              <Bilingual
                label={F.question(i + 1)}
                value={it.q}
                onChange={(q) =>
                  onChange({ ...b, items: b.items.map((x, j) => (j === i ? { ...x, q } : x)) })
                }
              />
              <Bilingual
                label={F.answer}
                multiline
                value={it.a}
                onChange={(a) =>
                  onChange({ ...b, items: b.items.map((x, j) => (j === i ? { ...x, a } : x)) })
                }
              />
              <Button
                size="sm"
                variant="ghost"
                className="self-start"
                onPress={() => onChange({ ...b, items: b.items.filter((_, j) => j !== i) })}
              >
                {F.removeQuestion}
              </Button>
            </div>
          ))}
          <Button
            size="sm"
            variant="outline"
            className="self-start"
            onPress={() =>
              onChange({
                ...b,
                items: [...b.items, { q: { en: "", ar: "" }, a: { en: "", ar: "" } }],
              })
            }
          >
            {F.addQuestion}
          </Button>
        </div>
      );
    case "link-button":
      return (
        <div className="flex flex-col gap-4">
          <Bilingual
            label={F.label}
            value={b.label}
            onChange={(label) => onChange({ ...b, label })}
          />
          <TextInput
            label={F.linkAllow}
            value={b.href}
            onChange={(href) => onChange({ ...b, href })}
            dir="ltr"
          />
          <SelectField
            label={F.style}
            value={b.variant}
            options={opts(
              ["primary", "secondary", "tertiary", "ghost"] as const,
              t.blocks.variants,
            )}
            onChange={(variant) => onChange({ ...b, variant })}
          />
        </div>
      );
    case "logo-strip":
      return (
        <div className="flex flex-col gap-4">
          <Bilingual
            label={F.title}
            value={b.title}
            onChange={(title) => onChange({ ...b, title })}
          />
          {b.assets.length === 0 ? (
            <p className="rounded-xl border border-dashed border-border p-3 text-sm text-muted">
              {t.layoutEditor.logoStripEmpty}
            </p>
          ) : null}
          {b.assets.map((a, i) => (
            <AssetUpload
              key={a.id}
              label={F.logoN(i + 1)}
              kind="image"
              value={a}
              onChange={(n) =>
                onChange({
                  ...b,
                  assets: n
                    ? b.assets.map((x, j) => (j === i ? n : x))
                    : b.assets.filter((_, j) => j !== i),
                })
              }
            />
          ))}
          <AssetUpload
            label={F.addLogo}
            kind="image"
            value={undefined}
            onChange={(n) => n && onChange({ ...b, assets: [...b.assets, n] })}
          />
        </div>
      );
    case "divider":
      return <p className="text-sm text-muted">{F.dividerNote}</p>;
  }
}

/** Right-hand `Drawer` editing one block. `queue-status` cannot be hidden in any state. */
export function BlockInspector({
  block,
  onChange,
  onClose,
}: {
  block: LayoutBlock | null;
  onChange: (b: LayoutBlock) => void;
  onClose: () => void;
}) {
  return (
    <Drawer>
      <Drawer.Backdrop isOpen={!!block} onOpenChange={(o) => !o && onClose()}>
        <Drawer.Content placement={getLang() === "ar" ? "left" : "right"}>
          <Drawer.Dialog>
            <Drawer.CloseTrigger />
            <Drawer.Header>
              <Drawer.Heading>
                {block ? `${t.layoutEditor.inspect}: ${blockLabel(block.type)}` : ""}
              </Drawer.Heading>
            </Drawer.Header>
            <Drawer.Body className="flex flex-col gap-6">
              {block ? <Fields b={block} onChange={onChange} /> : null}
              {block && block.type !== "queue-status" ? (
                <CheckboxGroup
                  value={block.visibleIn ?? []}
                  onChange={(v) =>
                    onChange({
                      ...block,
                      visibleIn: v.length ? (v as QueueUiState[]) : undefined,
                    } as LayoutBlock)
                  }
                  name="visible-in"
                >
                  <span className="text-sm font-medium">{t.layoutEditor.visibleIn}</span>
                  <span className="text-xs text-muted">{t.layoutEditor.visibleAll}</span>
                  <div className="grid grid-cols-2 gap-2">
                    {PREVIEW_STATES.map((s) => (
                      <Checkbox key={s.state} value={s.state} variant="secondary">
                        <Checkbox.Content>
                          <Checkbox.Control>
                            <Checkbox.Indicator />
                          </Checkbox.Control>
                          {stateLabel(s.state)}
                        </Checkbox.Content>
                      </Checkbox>
                    ))}
                  </div>
                </CheckboxGroup>
              ) : null}
            </Drawer.Body>
            <Drawer.Footer>
              <Button variant="primary" onPress={onClose}>
                {t.layoutEditor.blockSaved}
              </Button>
            </Drawer.Footer>
          </Drawer.Dialog>
        </Drawer.Content>
      </Drawer.Backdrop>
    </Drawer>
  );
}
