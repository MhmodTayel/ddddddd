/**
 * Pure core of the "unsaved changes" navigation guard for the hash router. A hash change while
 * `dirty` is undone (the URL goes back to `current`) and remembered as `pending`; the UI then asks
 * the user, and `confirm` replays the navigation.
 */
export interface GuardState {
  /** The hash the editor lives at. */
  current: string;
  /** The navigation the user asked for and we held back. */
  pending: string | null;
}

export function onHashChange(
  s: GuardState,
  next: string,
  dirty: boolean,
): { state: GuardState; revertTo: string | null } {
  if (next === s.current) return { state: s, revertTo: null };
  if (!dirty) return { state: { current: next, pending: null }, revertTo: null };
  return { state: { current: s.current, pending: next }, revertTo: s.current };
}
