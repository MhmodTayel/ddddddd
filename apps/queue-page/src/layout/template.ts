import type { CopyKey } from "@flowgate/protocol";

const ESC: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
export const escapeHtml = (s: string): string => s.replace(/[&<>"']/g, (c) => ESC[c] ?? c);

export const DYNAMIC_VARS = ["usersAhead", "eta", "timeLeft"] as const;
export type DynamicVar = (typeof DYNAMIC_VARS)[number];

/** `{{copy.<key>}}` → escaped text from `resolve`. Unknown keys become empty. */
export function substituteCopy(html: string, resolve: (key: CopyKey) => string | null): string {
  return html.replace(/\{\{\s*copy\.([A-Za-z]+(?:\.[A-Za-z]+)?)\s*\}\}/g, (_m, key: string) =>
    escapeHtml(resolve(key as CopyKey) ?? ""),
  );
}

/** `{usersAhead}` etc. → `<span data-fg-var="usersAhead"></span>` (filled live, as text). */
export function markDynamicVars(html: string): string {
  return html.replace(/\{(usersAhead|eta|timeLeft)\}/g, '<span data-fg-var="$1"></span>');
}
