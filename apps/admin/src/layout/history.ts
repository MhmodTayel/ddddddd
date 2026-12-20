/** Undo/redo history of the layout draft (pure; the editor keeps one in React state). */
export interface History<T> {
  past: T[];
  present: T;
  future: T[];
  /** Time of the last recorded push, for coalescing bursts of edits (typing). */
  at: number;
}

export const HISTORY_LIMIT = 100;
/** Edits closer together than this merge into one undo step, unless pushed as `discrete`. */
export const COALESCE_MS = 700;

export const createHistory = <T>(present: T): History<T> => ({
  past: [],
  present,
  future: [],
  at: 0,
});

export function push<T>(
  h: History<T>,
  next: T,
  now: number,
  opts: { discrete?: boolean } = {},
): History<T> {
  if (JSON.stringify(next) === JSON.stringify(h.present)) return h;
  const merge = !opts.discrete && h.past.length > 0 && now - h.at < COALESCE_MS;
  const past = merge ? h.past : [...h.past, h.present].slice(-HISTORY_LIMIT);
  return { past, present: next, future: [], at: now };
}

export function undo<T>(h: History<T>): History<T> {
  const prev = h.past[h.past.length - 1];
  if (prev === undefined) return h;
  return { past: h.past.slice(0, -1), present: prev, future: [h.present, ...h.future], at: 0 };
}

export function redo<T>(h: History<T>): History<T> {
  const [next, ...rest] = h.future;
  if (next === undefined) return h;
  return { past: [...h.past, h.present], present: next, future: rest, at: 0 };
}

/** Replace the present without recording a step (e.g. the server returned the saved draft). */
export const replacePresent = <T>(h: History<T>, next: T): History<T> => ({ ...h, present: next });

export const canUndo = (h: History<unknown>) => h.past.length > 0;
export const canRedo = (h: History<unknown>) => h.future.length > 0;
