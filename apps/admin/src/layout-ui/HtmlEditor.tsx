import type {
  HtmlTemplate,
  LayoutDoc,
  LayoutLocale,
  LayoutValidationResult,
} from "@flowgate/protocol";
import { Alert, Button, Chip, Tabs, TextArea } from "@heroui/react";
import { useState } from "react";
import { FileTrigger } from "react-aria-components";
import { t } from "../i18n/index.ts";

/** Upload or paste HTML per locale + one CSS file; "Validate" shows what the sanitizer removed. */
export function HtmlEditor({
  doc,
  onChange,
  result,
  validating,
  onValidate,
  needsApproval,
  approvedBy,
}: {
  doc: LayoutDoc;
  onChange: (d: LayoutDoc) => void;
  result: LayoutValidationResult | null;
  validating: boolean;
  onValidate: () => void;
  needsApproval: boolean;
  approvedBy: string | null;
}) {
  const L = t.layoutEditor;
  const [locale, setLocale] = useState<LayoutLocale>("en");
  const tpl: HtmlTemplate = doc.template ?? { html: {}, css: "", slots: [] };
  const set = (patch: Partial<typeof tpl>) => onChange({ ...doc, template: { ...tpl, ...patch } });
  const read = async (files: FileList | null, apply: (text: string) => void) => {
    const f = files?.[0];
    if (f) apply(await f.text());
  };
  const slots = result?.doc?.template?.slots ?? tpl.slots;

  return (
    <div className="flex flex-col gap-5">
      <p className="text-sm text-muted">{L.html.note}</p>
      <Tabs
        selectedKey={locale}
        onSelectionChange={(k) => setLocale(k as LayoutLocale)}
        variant="secondary"
      >
        <Tabs.ListContainer>
          <Tabs.List aria-label={L.htmlLangAria}>
            <Tabs.Tab id="en">
              {t.fields.locales.en}
              <Tabs.Indicator />
            </Tabs.Tab>
            <Tabs.Tab id="ar">
              {t.fields.locales.ar}
              <Tabs.Indicator />
            </Tabs.Tab>
          </Tabs.List>
        </Tabs.ListContainer>
      </Tabs>
      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between">
          <label htmlFor={`html-${locale}`} className="text-sm font-medium">
            {L.html.htmlLabel} (<bdi>{locale}</bdi>)
          </label>
          <FileTrigger
            acceptedFileTypes={[".html", "text/html"]}
            onSelect={(f) => void read(f, (text) => set({ html: { ...tpl.html, [locale]: text } }))}
          >
            <Button size="sm" variant="outline">
              {L.html.upload}
            </Button>
          </FileTrigger>
        </div>
        <TextArea
          id={`html-${locale}`}
          fullWidth
          rows={12}
          dir="ltr"
          spellCheck={false}
          className="font-mono text-xs"
          value={tpl.html[locale] ?? ""}
          onChange={(e) => set({ html: { ...tpl.html, [locale]: e.target.value } })}
        />
      </div>
      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between">
          <label htmlFor="html-css" className="text-sm font-medium">
            {L.html.cssLabel}
          </label>
          <FileTrigger
            acceptedFileTypes={[".css", "text/css"]}
            onSelect={(f) => void read(f, (css) => set({ css }))}
          >
            <Button size="sm" variant="outline">
              {L.html.upload}
            </Button>
          </FileTrigger>
        </div>
        <TextArea
          id="html-css"
          fullWidth
          rows={8}
          dir="ltr"
          spellCheck={false}
          className="font-mono text-xs"
          value={tpl.css}
          onChange={(e) => set({ css: e.target.value })}
        />
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <Button variant="primary" isPending={validating} onPress={onValidate}>
          {L.validate}
        </Button>
        {needsApproval ? (
          <Chip color="warning" variant="soft">
            {L.needsApproval}
          </Chip>
        ) : approvedBy ? (
          <Chip color="success" variant="soft">
            {L.approved(approvedBy)}
          </Chip>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="font-medium">{L.html.slots}:</span>
        {slots.length ? (
          slots.map((s) => (
            <Chip
              key={s}
              size="sm"
              variant="soft"
              color={s === "queue-status" ? "success" : "default"}
            >
              {s}
            </Chip>
          ))
        ) : (
          <span className="text-muted">—</span>
        )}
        <span className="text-xs text-muted">({L.html.slotsRequired})</span>
      </div>

      {result ? (
        <Alert status={result.removed.length ? "warning" : "success"}>
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>{L.html.removed}</Alert.Title>
            <Alert.Description>
              {result.removed.length ? (
                <ul className="list-disc ps-5">
                  {result.removed.map((r) => (
                    <li key={r}>{r}</li>
                  ))}
                </ul>
              ) : (
                L.html.nothingRemoved
              )}
            </Alert.Description>
          </Alert.Content>
        </Alert>
      ) : null}
    </div>
  );
}
