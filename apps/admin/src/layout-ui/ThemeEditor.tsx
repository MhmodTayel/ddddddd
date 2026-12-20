import type { LayoutDoc, ThemeColors } from "@flowgate/protocol";
import { Chip, Label, Slider, Tabs } from "@heroui/react";
import { useState } from "react";
import { t } from "../i18n/index.ts";
import { THEME_DEFAULTS } from "../layout/contrast.ts";
import { setThemeColor } from "../layout/draft.ts";
import { SelectField, SwitchRow } from "../ui/controls.tsx";
import { AssetUpload } from "./AssetUpload.tsx";
import { ColorInput } from "./ColorInput.tsx";
import { ContrastChecker, failingPairs } from "./ContrastChecker.tsx";

const COLOR_KEYS: (keyof ThemeColors)[] = [
  "accent",
  "accentForeground",
  "background",
  "surface",
  "foreground",
  "muted",
  "success",
];
const opts = <K extends string>(m: Record<K, string>) =>
  (Object.keys(m) as K[]).map((id) => ({ id, label: m[id] }));

export function ThemeEditor({
  doc,
  onChange,
}: {
  doc: LayoutDoc;
  onChange: (d: LayoutDoc) => void;
}) {
  const [scheme, setScheme] = useState<"light" | "dark">("light");
  const colors = scheme === "light" ? doc.theme.light : (doc.theme.dark ?? doc.theme.light);
  const def = THEME_DEFAULTS[scheme];
  const L = t.layoutEditor;
  const b = doc.branding;
  const bgc = b.background ?? {
    fit: "cover" as const,
    position: "center" as const,
    overlay: 0,
    blur: 0,
  };
  const setBg = (patch: Partial<NonNullable<typeof b.background>>) =>
    onChange({ ...doc, branding: { ...b, background: { ...bgc, ...patch } } });
  const setBranding = (patch: Partial<typeof b>) =>
    onChange({ ...doc, branding: { ...b, ...patch } });

  return (
    <div className="flex flex-col gap-8">
      <section aria-labelledby="h-colors">
        <h3 id="h-colors" className="mb-3 text-sm font-semibold">
          {L.colors}
        </h3>
        <Tabs
          selectedKey={scheme}
          onSelectionChange={(k) => setScheme(k as "light" | "dark")}
          variant="secondary"
        >
          <Tabs.ListContainer>
            <Tabs.List aria-label={L.colors}>
              {(["light", "dark"] as const).map((k) => {
                const own = k === "light" ? doc.theme.light : doc.theme.dark;
                const bad = own ? failingPairs(own, k) : 0;
                return (
                  <Tabs.Tab key={k} id={k}>
                    {k === "light" ? L.light : L.dark}
                    {bad ? (
                      <Chip size="sm" variant="soft" color="warning" className="ms-1.5">
                        {L.contrastSchemeIssues(bad)}
                      </Chip>
                    ) : null}
                    <Tabs.Indicator />
                  </Tabs.Tab>
                );
              })}
            </Tabs.List>
          </Tabs.ListContainer>
        </Tabs>
        <div className="mt-4 grid gap-2 sm:grid-cols-2">
          {COLOR_KEYS.map((k) => (
            <ColorInput
              key={`${scheme}-${k}`}
              label={L[k]}
              value={colors[k] ?? (def as Record<string, string>)[k]}
              onChange={(hex) => onChange(setThemeColor(doc, scheme, k, hex))}
            />
          ))}
        </div>
        <ContrastChecker doc={doc} scheme={scheme} colors={colors} onChange={onChange} />
      </section>

      <section aria-labelledby="h-shape" className="grid gap-4 sm:grid-cols-3">
        <h3 id="h-shape" className="sr-only">
          {L.shapeAndType}
        </h3>
        <SelectField
          label={L.radius}
          value={doc.theme.radius}
          options={opts(L.radii)}
          onChange={(radius) => onChange({ ...doc, theme: { ...doc.theme, radius } })}
        />
        <SelectField
          label={L.font}
          value={doc.theme.font}
          options={opts(L.fonts)}
          onChange={(font) => onChange({ ...doc, theme: { ...doc.theme, font } })}
        />
        <SelectField
          label={L.colorScheme}
          value={doc.theme.colorScheme}
          options={opts(L.schemes)}
          onChange={(colorScheme) => onChange({ ...doc, theme: { ...doc.theme, colorScheme } })}
        />
      </section>

      <section aria-labelledby="h-brand" className="flex flex-col gap-4">
        <h3 id="h-brand" className="text-sm font-semibold">
          {L.branding}
        </h3>
        <p className="-mt-2 text-xs text-muted">{L.uploadNote}</p>
        <div className="grid gap-4 sm:grid-cols-2">
          <AssetUpload
            label={L.logo}
            kind="logo"
            value={b.logo}
            onChange={(logo) => setBranding({ logo })}
          />
          <AssetUpload
            label={L.logoDark}
            kind="logo"
            value={b.logoDark}
            onChange={(logoDark) => setBranding({ logoDark })}
          />
          <AssetUpload
            label={L.favicon}
            kind="favicon"
            value={b.favicon}
            onChange={(favicon) => setBranding({ favicon })}
          />
          <AssetUpload
            label={L.background_}
            kind="background"
            value={bgc.image}
            onChange={(image) => setBg({ image })}
          />
          <AssetUpload
            label={L.backgroundDark}
            kind="background"
            value={bgc.imageDark}
            onChange={(imageDark) => setBg({ imageDark })}
          />
        </div>
        <div className="grid gap-5 sm:grid-cols-2">
          <Slider
            value={Math.round(bgc.overlay * 100)}
            onChange={(v) => setBg({ overlay: (v as number) / 100 })}
            minValue={0}
            maxValue={90}
            step={5}
            aria-label={L.overlay}
          >
            <Label>{L.overlay}</Label>
            <Slider.Output>{({ state }) => `${state.values[0]} %`}</Slider.Output>
            <Slider.Track>
              <Slider.Fill />
              <Slider.Thumb />
            </Slider.Track>
          </Slider>
          <Slider
            value={bgc.blur}
            onChange={(v) => setBg({ blur: v as number })}
            minValue={0}
            maxValue={24}
            step={1}
            aria-label={L.blur}
          >
            <Label>{L.blur}</Label>
            <Slider.Output />
            <Slider.Track>
              <Slider.Fill />
              <Slider.Thumb />
            </Slider.Track>
          </Slider>
          <SelectField
            label={L.fit}
            value={bgc.fit}
            options={opts(L.fits)}
            onChange={(fit) => setBg({ fit })}
          />
          <SelectField
            label={L.position}
            value={bgc.position}
            options={opts(L.positions)}
            onChange={(position) => setBg({ position })}
          />
        </div>
        <SwitchRow
          label={L.showPoweredBy}
          value={b.showPoweredBy}
          onChange={(showPoweredBy) => setBranding({ showPoweredBy })}
        />
      </section>
    </div>
  );
}
