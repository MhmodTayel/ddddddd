import { I18nProvider } from "@heroui/react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { captureHandoffFromLocation } from "../client/identity.ts";
import { createClient, loadRuntimeConfig, type QueueClient } from "../client/index.ts";
import { DIR, detectLang, type Lang, LOCALE } from "../i18n/index.ts";
import { DEFAULT_LAYOUT } from "../layout/defaults.ts";
import { blocksSample, htmlSample } from "../layout/samples/index.ts";
import { allowLocalAssets, applyTheme } from "../layout/theme.ts";
import { safeLayout } from "../layout/validate.ts";
import { UiProvider } from "../ui/context.tsx";
import { useSystemDark } from "../ui/hooks.ts";
import { Page } from "../ui/Pages.tsx";
import type { QueueController } from "./controller.ts";
import { isUiState, parsePreviewMessage, previewController } from "./preview.ts";
import { parseRoute } from "./route.ts";
import { useQueue } from "./useQueue.ts";

const params = new URLSearchParams(location.search);
// Take the login hand-off (`#idt=…`) out of the URL as soon as the page starts, before any fetch.
if (params.get("mock") !== "1" && params.get("preview") !== "1") {
  const { rid } = parseRoute(location.pathname, params, { mock: false, origin: location.origin });
  if (rid) captureHandoffFromLocation(rid);
}
const ADMIN_ORIGIN = (import.meta.env.VITE_ADMIN_ORIGIN as string | undefined) ?? location.origin;

function useLang(): [Lang, (l: Lang) => void] {
  const [lang, setLang] = useState<Lang>(() => {
    let stored: string | null = null;
    try {
      stored = localStorage.getItem("flowgate:lang");
    } catch {}
    return detectLang(params, stored, navigator.language);
  });
  const set = useCallback((l: Lang) => {
    setLang(l);
    try {
      localStorage.setItem("flowgate:lang", l);
    } catch {}
  }, []);
  return [lang, set];
}

/** Applies <html lang/dir>, the layout's theme and the document title. */
function Root({
  ctrl,
  lang,
  setLang,
  mock,
}: {
  ctrl: QueueController;
  lang: Lang;
  setLang(l: Lang): void;
  mock: boolean;
}) {
  const systemDark = useSystemDark();
  useEffect(() => {
    const root = document.documentElement;
    root.lang = LOCALE[lang];
    root.dir = DIR[lang];
  }, [lang]);
  useEffect(() => {
    applyTheme(ctrl.layout, systemDark);
  }, [ctrl.layout, systemDark]);
  return (
    <I18nProvider locale={LOCALE[lang]}>
      <UiProvider lang={lang} setLang={setLang} ctrl={ctrl} mock={mock}>
        <TitleSync />
        <Page />
      </UiProvider>
    </I18nProvider>
  );
}

import { useUi } from "../ui/context.tsx";

function TitleSync() {
  const { copy } = useUi();
  const title = copy("page.title");
  useEffect(() => {
    document.title = title;
  }, [title]);
  return null;
}

/** Created once `/config.json` has been read (see `App`), so one image serves every environment. */
function makeClient(config: Awaited<ReturnType<typeof loadRuntimeConfig>>) {
  const created = createClient(params, config);
  if (created.mock)
    allowLocalAssets([`${location.origin}/samples/`, `${location.origin}/presets/`]);
  return created;
}

function LiveRoot({ client, mock }: { client: QueueClient; mock: boolean }) {
  const [lang, setLang] = useLang();
  const { rid, target } = parseRoute(location.pathname, params, {
    mock,
    origin: location.origin,
  });
  const ctrl = useQueue(client, rid, target, params.get("inv"));
  return <Root ctrl={ctrl} lang={lang} setLang={setLang} mock={mock} />;
}

function initialPreviewLayout() {
  const l = params.get("layout");
  if (l === "blocks") return blocksSample(location.origin);
  if (l === "html") return htmlSample(location.origin);
  return DEFAULT_LAYOUT;
}

function PreviewRoot() {
  const [lang, setLang] = useLang();
  const [layout, setLayout] = useState(() => safeLayout(initialPreviewLayout()));
  const requested = params.get("state");
  const [uiState, setUiState] = useState(isUiState(requested) ? requested : "waiting");
  const [nowMs, setNowMs] = useState(Date.now());
  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  useEffect(() => {
    const on = (e: MessageEvent) => {
      const msg = parsePreviewMessage(e.origin, e.data, ADMIN_ORIGIN);
      if (!msg) return;
      if (msg.kind === "layout") setLayout(msg.layout);
      else setUiState(msg.state);
    };
    window.addEventListener("message", on);
    return () => window.removeEventListener("message", on);
  }, []);
  const ctrl = useMemo(() => previewController(uiState, layout, nowMs), [uiState, layout, nowMs]);
  return <Root ctrl={ctrl} lang={lang} setLang={setLang} mock />;
}

const configPromise = loadRuntimeConfig();

export function App() {
  const [created, setCreated] = useState<ReturnType<typeof makeClient> | null>(null);
  useEffect(() => {
    let live = true;
    void configPromise.then((c) => live && setCreated(makeClient(c)));
    return () => {
      live = false;
    };
  }, []);
  if (params.get("preview") === "1") return <PreviewRoot />;
  return created ? <LiveRoot client={created.client} mock={created.mock} /> : null;
}
