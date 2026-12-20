import type { LayoutDoc, ThemeColors } from "@flowgate/protocol";
import { Button, Chip } from "@heroui/react";
import { useNotify } from "../hooks/admin.tsx";
import { t } from "../i18n/index.ts";
import { contrastPairs, type Scheme, suggestForeground } from "../layout/contrast.ts";
import { setThemeColor } from "../layout/draft.ts";
import { toHex } from "../lib/color.ts";
import { IconCheck, IconWarning } from "../ui/icons.tsx";

/** Number of failing text/background pairs of a scheme (for the scheme tab badge). */
export const failingPairs = (colors: ThemeColors, scheme: Scheme): number =>
  contrastPairs(colors, scheme).filter((p) => !p.pass).length;

/**
 * WCAG AA checker for the pairs the queue page actually draws (text on background and surface,
 * button text on accent, accent against the background), with a one-click "Fix" that nudges the
 * foreground colour to the nearest passing one.
 */
export function ContrastChecker({
  doc,
  scheme,
  colors,
  onChange,
}: {
  doc: LayoutDoc;
  scheme: Scheme;
  colors: ThemeColors;
  onChange: (d: LayoutDoc) => void;
}) {
  const L = t.layoutEditor;
  const notify = useNotify();
  const pairs = contrastPairs(colors, scheme);
  const failing = pairs.filter((p) => !p.pass).length;

  return (
    <section aria-labelledby="h-contrast" className="mt-5 flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 id="h-contrast" className="text-sm font-semibold">
          {L.contrastTitle}
        </h4>
        <Chip size="sm" variant="soft" color={failing ? "warning" : "success"}>
          {failing ? L.contrastSchemeIssues(failing) : L.contrastAllGood}
        </Chip>
      </div>
      <p className="text-xs text-muted">{L.contrastHelp}</p>
      <ul className="flex flex-col gap-1.5">
        {pairs.map((p) => {
          const name = L.pairs[p.id];
          const fixed = p.fixKey ? suggestForeground(p.fg, p.bg, p.min) : null;
          return (
            <li
              key={p.id}
              className="flex flex-wrap items-center gap-3 rounded-xl border border-border bg-surface px-3 py-2 text-sm"
            >
              <span
                aria-hidden="true"
                className="grid size-9 shrink-0 place-items-center rounded-lg border border-border text-base font-semibold"
                style={{ color: toHex(p.fg) ?? undefined, background: toHex(p.bg) ?? undefined }}
              >
                Aa
              </span>
              <span className="min-w-0 flex-1">
                <span className="block">{name}</span>
                <span className="tnum text-xs text-muted">
                  {p.ratio === null ? "—" : `${p.ratio.toFixed(1)}:1`} · {L.contrastNeeds(p.min)}
                </span>
              </span>
              <Chip size="sm" variant="soft" color={p.pass ? "success" : "warning"}>
                {p.pass ? <IconCheck /> : <IconWarning />}
                {p.pass ? L.contrastPass : L.contrastFail}
              </Chip>
              {!p.pass && p.fixKey && fixed ? (
                <Button
                  size="sm"
                  variant="outline"
                  aria-label={L.contrastFixAria(name)}
                  onPress={() => {
                    onChange(setThemeColor(doc, scheme, p.fixKey as keyof ThemeColors, fixed));
                    notify.ok(L.contrastFixed(name));
                  }}
                >
                  {L.contrastFix}
                </Button>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
