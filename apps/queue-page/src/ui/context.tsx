import type { CopyKey, LayoutDoc } from "@flowgate/protocol";
import { createContext, type ReactNode, useCallback, useContext, useMemo } from "react";
import type { QueueController } from "../app/controller.ts";
import { etaMinutes, splitDuration } from "../domain/viewModel.ts";
import { COPY, type Copy, formatNumber, type Lang, LOCALE, pad2 } from "../i18n/index.ts";
import { type CopyVars, fillPlaceholders, pickLocalized, resolveCopy } from "../layout/copy.ts";

export interface Ui {
  lang: Lang;
  setLang(l: Lang): void;
  /** Built-in strings. */
  t: Copy;
  ctrl: QueueController;
  layout: LayoutDoc;
  /** Placeholder values for customer copy. */
  vars: CopyVars;
  /** Layout copy override → built-in string, with placeholders. */
  copy(key: CopyKey, extra?: CopyVars): string;
  /** Customer-written localized text with placeholders. */
  text(value: Partial<Record<Lang, string>> | undefined): string;
  fmt(n: number): string;
  mock: boolean;
}

const Ctx = createContext<Ui | null>(null);
export const useUi = (): Ui => {
  const v = useContext(Ctx);
  if (!v) throw new Error("UiProvider missing");
  return v;
};

/** Milliseconds until the room starts, from the pre-queue state or the state document. */
export function startsInMs(ctrl: QueueController): number | null {
  if (ctrl.vm.kind === "prequeue") return ctrl.vm.msUntilStart;
  const s = ctrl.state?.startsAt ? Date.parse(ctrl.state.startsAt) : Number.NaN;
  return Number.isFinite(s) ? Math.max(0, s - ctrl.nowMs) : null;
}

export function UiProvider(props: {
  lang: Lang;
  setLang(l: Lang): void;
  ctrl: QueueController;
  mock: boolean;
  children: ReactNode;
}) {
  const { lang, setLang, ctrl, mock } = props;
  const layout = ctrl.layout;
  const t = COPY[lang];

  const vars = useMemo<CopyVars>(() => {
    const fmt = (n: number) => formatNumber(lang, n);
    const vm = ctrl.vm;
    const ahead =
      vm.kind === "waiting" ? vm.usersAhead : vm.kind === "paused" ? vm.usersAhead : null;
    const eta = vm.kind === "waiting" ? etaMinutes(vm.etaSec) : null;
    const left = vm.kind === "your_turn" ? splitDuration(vm.msLeft) : null;
    const starts = ctrl.state?.startsAt ? new Date(ctrl.state.startsAt) : null;
    return {
      usersAhead: ahead === null || !ctrl.info.showUsersAhead ? "" : fmt(ahead),
      eta: eta === null ? "" : eta === 0 ? t.queue.etaSoon : t.queue.minutes(eta, fmt(eta)),
      eventName: pickLocalized(ctrl.info.title, lang, layout.defaultLocale) ?? "",
      startsAt: starts
        ? new Intl.DateTimeFormat(LOCALE[lang], {
            timeStyle: "short",
            timeZone: "Africa/Cairo",
          }).format(starts)
        : "",
      timeLeft: left ? `${pad2(lang, left.m + left.h * 60)}:${pad2(lang, left.s)}` : "",
      queueId: ctrl.queueId ?? "",
    };
  }, [
    ctrl.vm,
    ctrl.state?.startsAt,
    ctrl.info.title,
    ctrl.info.showUsersAhead,
    ctrl.queueId,
    lang,
    layout.defaultLocale,
    t,
  ]);

  const copy = useCallback(
    (key: CopyKey, extra?: CopyVars) =>
      resolveCopy(
        key,
        lang,
        { ...vars, ...extra },
        {
          overrides: layout.copy,
          defaultLocale: layout.defaultLocale,
          strings: COPY,
        },
      ),
    [lang, vars, layout],
  );
  const text = useCallback(
    (value: Partial<Record<Lang, string>> | undefined) =>
      fillPlaceholders(pickLocalized(value, lang, layout.defaultLocale) ?? "", vars),
    [lang, vars, layout.defaultLocale],
  );
  const fmt = useCallback((n: number) => formatNumber(lang, n), [lang]);

  const value = useMemo<Ui>(
    () => ({ lang, setLang, t, ctrl, layout, vars, copy, text, fmt, mock }),
    [lang, setLang, t, ctrl, layout, vars, copy, text, fmt, mock],
  );
  return <Ctx.Provider value={value}>{props.children}</Ctx.Provider>;
}
