/**
 * Polling schedule shared by every client (web queue page, native apps, reference client).
 * Pure functions: the caller supplies `random` (0 ≤ r < 1).
 */
export const MIN_POLL_SEC = 1;
export const MAX_BACKOFF_SEC = 30;

/** `pollAfterSec` ±20 % jitter (spreads 2M clients), never below 1 s. */
export function nextPollDelayMs(pollAfterSec: number, random: () => number): number {
  const base = Math.max(MIN_POLL_SEC, pollAfterSec) * 1000;
  return Math.round(base * (0.8 + 0.4 * random()));
}

/** Exponential backoff after failures: 2 s, 4 s … capped at 30 s, with jitter. */
export function backoffDelayMs(failures: number, random: () => number): number {
  const sec = Math.min(MAX_BACKOFF_SEC, 2 ** Math.max(1, failures));
  return Math.round(sec * 1000 * (0.8 + 0.4 * random()));
}
