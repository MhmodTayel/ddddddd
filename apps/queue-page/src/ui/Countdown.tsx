import { splitDuration } from "../domain/viewModel.ts";
import { pad2 } from "../i18n/index.ts";
import { useUi } from "./context.tsx";

/** A1: when a digit changes, the keyed span remounts and slides up 4 px while fading in. */
function Digits({ value }: { value: string }) {
  return (
    <span key={value} className="fg-digit tnum inline-block">
      {value}
    </span>
  );
}

function Cell({ value, label }: { value: string; label: string }) {
  return (
    <div className="flex min-w-[4.5rem] flex-1 flex-col items-center rounded-2xl bg-default px-3 py-3 sm:min-w-24 sm:flex-none sm:px-5 sm:py-4">
      <span className="text-4xl font-bold tracking-tight sm:text-5xl">
        <Digits value={value} />
      </span>
      <span className="mt-1 text-xs uppercase tracking-wider text-muted">{label}</span>
    </div>
  );
}

export function Countdown({ ms }: { ms: number }) {
  const { lang, t } = useUi();
  const { h, m, s } = splitDuration(ms);
  return (
    <div className="flex gap-2 sm:gap-3" role="timer" aria-label={t.pre.opensIn}>
      <Cell value={pad2(lang, h)} label={t.pre.h} />
      <Cell value={pad2(lang, m)} label={t.pre.m} />
      <Cell value={pad2(lang, s)} label={t.pre.s} />
    </div>
  );
}
