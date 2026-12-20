import type { CopyKey, LayoutDoc, LayoutLocale, QueueUiState } from "@flowgate/protocol";
import { Chip, Input, Tabs, TextArea } from "@heroui/react";
import { useRef, useState } from "react";
import { t } from "../i18n/index.ts";
import {
  COPY_GROUPS,
  COPY_KEYS,
  COPY_STATE,
  copyLabel,
  groupLabel,
  PLACEHOLDERS,
} from "../layout/copyKeys.ts";
import { setCopy } from "../layout/draft.ts";

/** Copy overrides per `CopyKey`, one tab per locale, with click-to-insert placeholder chips. */
export function CopyEditor({
  doc,
  onChange,
  onFocusState,
}: {
  doc: LayoutDoc;
  onChange: (d: LayoutDoc) => void;
  onFocusState: (s: QueueUiState) => void;
}) {
  const [locale, setLocale] = useState<LayoutLocale>("en");
  const areas = useRef(new Map<CopyKey, HTMLTextAreaElement | HTMLInputElement>());

  const insert = (key: CopyKey, name: string) => {
    const el = areas.current.get(key);
    const cur = doc.copy[key]?.[locale] ?? "";
    const at = el?.selectionStart ?? cur.length;
    const to = el?.selectionEnd ?? at;
    onChange(setCopy(doc, key, locale, `${cur.slice(0, at)}{${name}}${cur.slice(to)}`));
    requestAnimationFrame(() => el?.focus());
  };

  return (
    <div className="flex flex-col gap-5">
      <p className="text-sm text-muted">{t.layoutEditor.copyHelp}</p>
      <Tabs
        selectedKey={locale}
        onSelectionChange={(k) => setLocale(k as LayoutLocale)}
        variant="secondary"
      >
        <Tabs.ListContainer>
          <Tabs.List aria-label={t.layoutEditor.copyLangAria}>
            <Tabs.Tab id="en">
              {t.layoutEditor.copyEn}
              <Tabs.Indicator />
            </Tabs.Tab>
            <Tabs.Tab id="ar">
              {t.layoutEditor.copyAr}
              <Tabs.Indicator />
            </Tabs.Tab>
          </Tabs.List>
        </Tabs.ListContainer>
      </Tabs>
      {COPY_GROUPS.map((g) => (
        <fieldset key={g} className="flex flex-col gap-4 rounded-2xl border border-border p-4">
          <legend className="px-1 text-sm font-semibold">{groupLabel(g)}</legend>
          {COPY_KEYS.filter((k) => k.group === g).map((k) => {
            const id = `copy-${k.key}-${locale}`;
            const value = doc.copy[k.key]?.[locale] ?? "";
            const props = {
              id,
              value,
              dir: locale === "ar" ? ("rtl" as const) : ("ltr" as const),
              lang: locale,
              fullWidth: true,
              onFocus: () => {
                const s = COPY_STATE[k.key];
                if (s) onFocusState(s);
              },
              onChange: (e: { target: { value: string } }) =>
                onChange(setCopy(doc, k.key, locale, e.target.value)),
            };
            return (
              <div key={k.key} className="flex flex-col gap-1.5">
                <label htmlFor={id} className="flex items-center gap-2 text-sm font-medium">
                  {copyLabel(k.key)}
                  <code className="text-xs font-normal text-muted">{k.key}</code>
                </label>
                {k.multiline ? (
                  <TextArea
                    rows={2}
                    ref={(el) =>
                      void (el ? areas.current.set(k.key, el) : areas.current.delete(k.key))
                    }
                    {...props}
                  />
                ) : (
                  <Input
                    type="text"
                    ref={(el) =>
                      void (el ? areas.current.set(k.key, el) : areas.current.delete(k.key))
                    }
                    {...props}
                  />
                )}
                <div className="flex flex-wrap items-center gap-1">
                  <span className="text-xs text-muted">{t.layoutEditor.placeholderChip}</span>
                  {PLACEHOLDERS.map((p) => (
                    <button
                      key={p}
                      type="button"
                      onClick={() => insert(k.key, p)}
                      className="rounded-full focus-visible:outline-2 focus-visible:outline-accent"
                      aria-label={t.layoutEditor.insertInto(p, copyLabel(k.key))}
                    >
                      <Chip size="sm" variant="tertiary">{`{${p}}`}</Chip>
                    </button>
                  ))}
                </div>
              </div>
            );
          })}
        </fieldset>
      ))}
    </div>
  );
}
