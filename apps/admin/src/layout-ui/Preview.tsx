import type { LayoutDoc, LayoutLocale, QueueUiState } from "@flowgate/protocol";
import { Tabs, ToggleButton, ToggleButtonGroup } from "@heroui/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { QUEUE_PAGE_ORIGIN } from "../client/index.ts";
import { t } from "../i18n/index.ts";
import {
  DEVICE_VIEWPORT,
  DEVICES,
  type Device,
  layoutMessage,
  PREVIEW_STATES,
  previewDir,
  previewScale,
  previewUrl,
  stateLabel,
  stateMessage,
  targetOrigin,
} from "../layout/preview.ts";
import { IconDesktop, IconPhone, IconTablet } from "../ui/icons.tsx";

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
  const [device, setDevice] = useState<Device>("mobile");
  const stage = useRef<HTMLDivElement>(null);
  const [avail, setAvail] = useState(0);
  const [ready, setReady] = useState(false);
  const initial = useRef(state);
  const src = useMemo(
    () => previewUrl(QUEUE_PAGE_ORIGIN, { state: initial.current, lang }),
    [lang],
  );
  const origin = targetOrigin(src);

  // The stage's width decides how much a tablet / desktop viewport is scaled down.
  useEffect(() => {
    const el = stage.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setAvail(el.clientWidth));
    ro.observe(el);
    setAvail(el.clientWidth);
    return () => ro.disconnect();
  }, []);
  const vp = DEVICE_VIEWPORT[device];
  const scale = previewScale(avail, device);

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
            selectedKeys={[device]}
            onSelectionChange={(k) => setDevice([...k][0] as Device)}
            size="sm"
            aria-label={L.previewWidth}
          >
            {DEVICES.map((d) => (
              <ToggleButton key={d} id={d} aria-label={`${L[d]} (${DEVICE_VIEWPORT[d].width}px)`}>
                {d === "mobile" ? <IconPhone /> : d === "tablet" ? <IconTablet /> : <IconDesktop />}
                {L[d]}
              </ToggleButton>
            ))}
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
            aria-label={L.previewDir}
          >
            <ToggleButton id="en" aria-label={`English, ${previewDir("en")}`}>
              <bdi dir="ltr">{L.dirLtr}</bdi>
            </ToggleButton>
            <ToggleButton id="ar" aria-label={`العربية, ${previewDir("ar")}`}>
              <bdi dir="ltr">{L.dirRtl}</bdi>
            </ToggleButton>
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
      <div
        ref={stage}
        className="relative flex justify-center overflow-hidden rounded-2xl border border-border bg-default/50 p-3"
      >
        {/* Layout box = scaled size, so the page below does not leave a gap. */}
        <div style={{ width: vp.width * scale, height: vp.height * scale }}>
          <iframe
            key={src}
            ref={frame}
            src={src}
            title={L.preview}
            dir={previewDir(lang)}
            onLoad={() => setReady(true)}
            className="rounded-xl border border-border bg-background shadow-sm"
            style={{
              width: vp.width,
              height: vp.height,
              transform: `scale(${scale})`,
              transformOrigin: "top left",
            }}
          />
        </div>
        {!ready ? (
          <div
            role="status"
            className="pointer-events-none absolute inset-3 grid place-items-center rounded-xl bg-background/70 text-sm text-muted motion-safe:animate-pulse"
          >
            {L.previewWaiting}
          </div>
        ) : null}
      </div>
      {scale < 1 ? (
        <p className="tnum text-xs text-muted">{L.previewScaled(Math.round(scale * 100))}</p>
      ) : null}
      <p className="text-xs text-muted">{L.previewNote}</p>
    </div>
  );
}
