import type { LayoutDoc, LayoutLocale, QueueUiState } from "@flowgate/protocol";
import { Tabs, ToggleButton, ToggleButtonGroup } from "@heroui/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { QUEUE_PAGE_ORIGIN } from "../client/index.ts";
import { t } from "../i18n/index.ts";
import {
  layoutMessage,
  PREVIEW_STATES,
  previewUrl,
  stateLabel,
  stateMessage,
  targetOrigin,
} from "../layout/preview.ts";
import { IconDesktop, IconPhone } from "../ui/icons.tsx";

/**
 * Live preview: the real queue page (`?preview=1&mock=1`) in an iframe. The draft goes over
 * `postMessage` to the queue page's origin only. Language is a URL parameter (the queue page reads
 * it at load, so changing it reloads the frame); light/dark is forced through `theme.colorScheme`.
 */
export function Preview({
  doc,
  state,
  onState,
}: {
  doc: LayoutDoc;
  state: QueueUiState;
  onState: (s: QueueUiState) => void;
}) {
  const L = t.layoutEditor;
  const frame = useRef<HTMLIFrameElement>(null);
  const [lang, setLang] = useState<LayoutLocale>("en");
  const [scheme, setScheme] = useState<"auto" | "light" | "dark">("auto");
  const [width, setWidth] = useState<"mobile" | "desktop">("mobile");
  const [ready, setReady] = useState(false);
  const initial = useRef(state);
  const src = useMemo(
    () => previewUrl(QUEUE_PAGE_ORIGIN, { state: initial.current, lang }),
    [lang],
  );
  const origin = targetOrigin(src);

  // Send the draft (debounced) whenever it, the scheme or the frame's readiness changes.
  useEffect(() => {
    if (!ready) return;
    const id = setTimeout(() => {
      frame.current?.contentWindow?.postMessage(layoutMessage(doc, { scheme }), origin);
    }, 200);
    return () => clearTimeout(id);
  }, [doc, scheme, ready, origin]);
  useEffect(() => {
    if (ready) frame.current?.contentWindow?.postMessage(stateMessage(state), origin);
  }, [state, ready, origin]);

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-2">
        <h3 className="text-sm font-semibold">{L.preview}</h3>
        <div className="flex flex-wrap items-center gap-2">
          <ToggleButtonGroup
            selectionMode="single"
            disallowEmptySelection
            selectedKeys={[width]}
            onSelectionChange={(k) => setWidth([...k][0] as "mobile" | "desktop")}
            size="sm"
            aria-label={L.previewWidth}
          >
            <ToggleButton id="mobile" aria-label={L.mobile}>
              <IconPhone />
              {L.mobile}
            </ToggleButton>
            <ToggleButton id="desktop" aria-label={L.desktop}>
              <IconDesktop />
              {L.desktop}
            </ToggleButton>
          </ToggleButtonGroup>
          <ToggleButtonGroup
            selectionMode="single"
            disallowEmptySelection
            selectedKeys={[lang]}
            onSelectionChange={(k) => {
              setReady(false);
              setLang([...k][0] as LayoutLocale);
            }}
            size="sm"
            aria-label={L.previewLang}
          >
            <ToggleButton id="en">EN</ToggleButton>
            <ToggleButton id="ar">AR</ToggleButton>
          </ToggleButtonGroup>
          <ToggleButtonGroup
            selectionMode="single"
            disallowEmptySelection
            selectedKeys={[scheme]}
            onSelectionChange={(k) => setScheme([...k][0] as "auto" | "light" | "dark")}
            size="sm"
            aria-label={L.previewScheme}
          >
            <ToggleButton id="auto">{t.common.auto}</ToggleButton>
            <ToggleButton id="light">{t.common.lightMode}</ToggleButton>
            <ToggleButton id="dark">{t.common.darkMode}</ToggleButton>
          </ToggleButtonGroup>
        </div>
      </div>
      <Tabs
        selectedKey={state}
        onSelectionChange={(k) => onState(k as QueueUiState)}
        variant="secondary"
      >
        <Tabs.ListContainer>
          <Tabs.List aria-label={L.previewState}>
            {PREVIEW_STATES.map((s) => (
              <Tabs.Tab key={s.state} id={s.state} className="whitespace-nowrap">
                {stateLabel(s.state)}
                <Tabs.Indicator />
              </Tabs.Tab>
            ))}
          </Tabs.List>
        </Tabs.ListContainer>
      </Tabs>
      <div className="flex justify-center rounded-2xl border border-border bg-default/50 p-3">
        <iframe
          key={src}
          ref={frame}
          src={src}
          title={L.preview}
          onLoad={() => setReady(true)}
          className="h-[640px] rounded-xl border border-border bg-background shadow-sm transition-[width]"
          style={{ width: width === "mobile" ? 390 : "100%" }}
        />
      </div>
      <p className="text-xs text-muted">{L.previewNote}</p>
    </div>
  );
}
