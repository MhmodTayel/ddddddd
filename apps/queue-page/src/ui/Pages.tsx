import type { ReactNode } from "react";
import { lazy, Suspense } from "react";
import { hasBackground } from "../layout/theme.ts";
import { useUi } from "./context.tsx";
import { Brand } from "./Logo.tsx";
import { LangSwitch, QueueId } from "./Small.tsx";
import { StatusView } from "./StatusView.tsx";

const HtmlPage = lazy(() => import("./HtmlPage.tsx"));
const BlocksPage = lazy(() => import("./BlocksPage.tsx"));

/** Keeps the Latin product name in its own bidi run inside Arabic text. */
function LatinName({ text }: { text: string }) {
  const [before = "", ...rest] = text.split("FlowGate");
  if (rest.length === 0) return <>{before}</>;
  return (
    <>
      {before}
      <bdi>FlowGate</bdi>
      {rest.join("FlowGate")}
    </>
  );
}

export function Shell({ children }: { children: ReactNode }) {
  const { layout, t, mock } = useUi();
  const bg = hasBackground(layout);
  return (
    <div className={`relative min-h-dvh overflow-x-clip ${bg ? "fg-has-bg" : ""}`}>
      {bg ? (
        <>
          <div className="absolute inset-0 -z-20 overflow-hidden" aria-hidden="true">
            <div className="fg-bg absolute inset-0 bg-cover" />
          </div>
          <div className="fg-bg-scrim absolute inset-0 -z-10" aria-hidden="true" />
        </>
      ) : null}
      {children}
      {layout.branding.showPoweredBy || mock ? (
        <footer className="px-5 pb-6 text-center text-xs text-muted">
          {layout.branding.showPoweredBy ? <LatinName text={t.poweredBy} /> : null}
          {layout.branding.showPoweredBy && mock ? " · " : null}
          {mock ? t.footer.mock : null}
        </footer>
      ) : null}
    </div>
  );
}

export function ThemePage() {
  const { ctrl, copy, lang, t, fmt } = useUi();
  const vm = ctrl.vm;
  const title = copy("event.name");
  const venue = ctrl.info.venue?.[lang] ?? "";
  void fmt;
  return (
    <Shell>
      <header className="flex items-center justify-between px-5 py-4">
        <Brand />
        <LangSwitch />
      </header>
      <main className="mx-auto max-w-2xl space-y-5 px-5 pb-10 pt-2">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">{title}</h1>
          {venue ? <p className="mt-1 text-sm text-muted">{venue}</p> : null}
        </div>
        <StatusView />
        {vm.kind === "prequeue" ? <Steps /> : null}
        {vm.kind === "prequeue" || vm.kind === "waiting" ? <QueueId /> : null}
      </main>
      <span className="sr-only">{t.pageTitle}</span>
    </Shell>
  );
}

function Steps() {
  const { t, ctrl, fmt } = useUi();
  const min = Math.max(1, Math.round(ctrl.info.bookingWindowSec / 60));
  const steps = [
    { n: 1, title: t.pre.step1, desc: t.pre.step1d },
    { n: 2, title: t.pre.step2, desc: t.pre.step2d },
    { n: 3, title: t.pre.step3, desc: t.pre.step3d(t.queue.minutes(min, fmt(min))) },
  ];
  return (
    <div className="space-y-4 rounded-3xl bg-surface p-5">
      {steps.map((s) => (
        <div key={s.n} className="flex gap-3">
          <div
            className={`grid size-8 shrink-0 place-items-center rounded-full text-sm font-semibold ${s.n === 1 ? "bg-accent text-accent-foreground" : "bg-default text-muted"}`}
          >
            {fmt(s.n)}
          </div>
          <div>
            <div className="font-semibold">{s.title}</div>
            <div className="text-sm text-muted">{s.desc}</div>
          </div>
        </div>
      ))}
    </div>
  );
}

function Fallback() {
  return <StatusView />;
}

/** Picks the renderer for the layout's mode. */
export function Page() {
  const { layout, ctrl } = useUi();
  if (!ctrl.layoutReady) return <div className="min-h-dvh" aria-busy="true" />;
  if (layout.mode === "blocks" && layout.page) {
    return (
      <Suspense fallback={<div className="min-h-dvh" aria-busy="true" />}>
        <BlocksPage />
      </Suspense>
    );
  }
  if (layout.mode === "html" && layout.template) {
    return (
      <Shell>
        <Suspense
          fallback={
            <main className="mx-auto max-w-2xl px-5 py-8">
              <Fallback />
            </main>
          }
        >
          <HtmlPage />
        </Suspense>
      </Shell>
    );
  }
  return <ThemePage />;
}
