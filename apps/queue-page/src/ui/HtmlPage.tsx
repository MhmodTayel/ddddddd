import type { CopyKey, SlotName } from "@flowgate/protocol";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { COPY } from "../i18n/index.ts";
import { DEFAULT_COPY, fillPlaceholders, pickLocalized } from "../layout/copy.ts";
import { sanitizeTemplateHtml } from "../layout/sanitize.ts";
import { markDynamicVars, substituteCopy } from "../layout/template.ts";
import { Countdown } from "./Countdown.tsx";
import { startsInMs, useUi } from "./context.tsx";
import { LazyLeaveButton as LeaveButton } from "./LazyLeave.tsx";
import { LangSwitch, OrganiserNotice, QueueId } from "./Small.tsx";
import { StatusView } from "./StatusView.tsx";

function SlotWidget({ name }: { name: SlotName }) {
  const { ctrl } = useUi();
  switch (name) {
    case "queue-status":
      return <StatusView includeLeave={false} includeMessage={false} />;
    case "countdown": {
      const ms = startsInMs(ctrl);
      return ms === null || ms <= 0 ? null : <Countdown ms={ms} />;
    }
    case "notice":
      return <OrganiserNotice />;
    case "language-switch":
      return <LangSwitch />;
    case "leave-button":
      return ctrl.vm.kind === "waiting" || ctrl.vm.kind === "paused" ? <LeaveButton /> : null;
    case "queue-id":
      return <QueueId />;
  }
}

/**
 * "html" mode: server-sanitized template (+ client DOMPurify) rendered into `.fg-custom`; scoped CSS in
 * a `<style>`; live React widgets mounted into `<flowgate-slot name>` elements through portals.
 */
export default function HtmlPage() {
  const { layout, lang, vars, ctrl, text } = useUi();
  const tpl = layout.template;
  const ref = useRef<HTMLDivElement>(null);
  const [slots, setSlots] = useState<[SlotName, Element][]>([]);

  const html = useMemo(() => {
    const raw = pickLocalized(tpl?.html, lang, layout.defaultLocale) ?? "";
    const staticVars = {
      eventName: vars.eventName,
      startsAt: vars.startsAt,
      queueId: vars.queueId,
    };
    const withCopy = substituteCopy(raw, (key: CopyKey) => {
      const o = pickLocalized(layout.copy[key], lang, layout.defaultLocale);
      const base = o?.trim() ? o : DEFAULT_COPY[key]?.(COPY[lang]);
      return base === undefined ? null : fillPlaceholders(base, staticVars, true);
    });
    return markDynamicVars(sanitizeTemplateHtml(withCopy));
  }, [tpl, lang, layout, vars.eventName, vars.startsAt, vars.queueId]);

  // (Re)build the DOM only when the template changes; React never manages these children.
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root) return;
    root.innerHTML = html;
    const allowed = new Set<string>(tpl?.slots ?? []);
    const found: [SlotName, Element][] = [];
    for (const el of root.querySelectorAll("flowgate-slot")) {
      const name = el.getAttribute("name") as SlotName | null;
      if (name && allowed.has(name)) found.push([name, el]);
    }
    setSlots(found);
  }, [html, tpl]);

  // Live text (data-fg-var spans), as textContent only.
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root) return;
    for (const el of root.querySelectorAll("[data-fg-var]")) {
      const v = el.getAttribute("data-fg-var") as "usersAhead" | "eta" | "timeLeft";
      el.textContent = vars[v] ?? "";
    }
  });

  if (!tpl) return null;
  const hasStatus = slots.some(([n]) => n === "queue-status");
  void text;
  return (
    <>
      <style>{tpl.css}</style>
      <div ref={ref} className="fg-custom" lang={lang} dir={lang === "ar" ? "rtl" : "ltr"} />
      {slots.map(([name, el], i) => createPortal(<SlotWidget name={name} />, el, `${name}-${i}`))}
      {/* Safety net: the status must always be visible. */}
      {slots.length > 0 && !hasStatus ? (
        <div className="mx-auto max-w-2xl px-5 pb-8">
          <StatusView />
        </div>
      ) : null}
      <span className="sr-only">{ctrl.vm.kind}</span>
    </>
  );
}
