/**
 * Polling schedule shared by every client (web queue page, native apps, reference client).
 * Pure functions: the caller supplies `random` (0 ≤ r < 1).
 */
export const MIN_POLL_SEC = 1;
export const MAX_BACKOFF_SEC = 30;

/**
 * Review H16 (ADR-0006): the poll interval is `min(pollAfterSec, max(1, etaSec / 2))`, so a visitor
 * whose turn is near polls faster than the server's default. `etaSec` null/unknown → `pollAfterSec`.
 */
export function pollIntervalSec(pollAfterSec: number, etaSec?: number | null): number {
  const base = Math.max(MIN_POLL_SEC, pollAfterSec);
  if (etaSec === null || etaSec === undefined || !Number.isFinite(etaSec)) return base;
  return Math.min(base, Math.max(MIN_POLL_SEC, etaSec / 2));
}

/** `pollIntervalSec` ±20 % jitter (spreads 2M clients), never below 1 s. */
export function nextPollDelayMs(
  pollAfterSec: number,
  random: () => number,
  etaSec?: number | null,
): number {
  const base = pollIntervalSec(pollAfterSec, etaSec) * 1000;
  return Math.round(base * (0.8 + 0.4 * random()));
}

/** What a client remembers about the room states it has seen (review H5). */
export interface StateWatermark {
  /** Highest accepted `v` (reset downwards when a newer-issued doc has a lower `v`). */
  v: number;
  /** `issuedAt` of the newest doc seen. */
  issuedAt: number;
}

/**
 * Review H5 staleness guard. A doc with a lower `v` than the watermark is dropped (a stale CDN edge
 * must not move θ backwards), UNLESS its `issuedAt` is newer than the newest doc seen: after a
 * disaster-recovery restore `v` can be lower, so such a doc is accepted and the `v` watermark reset.
 * Returns the new watermark and whether to accept the doc.
 */
export function acceptState(
  watermark: StateWatermark | null,
  doc: { v: number; issuedAt: number },
): { accept: boolean; watermark: StateWatermark } {
  const issued = Number.isFinite(doc.issuedAt) ? doc.issuedAt : Number.NEGATIVE_INFINITY;
  if (!watermark) return { accept: true, watermark: { v: doc.v, issuedAt: issued } };
  if (doc.v >= watermark.v || issued > watermark.issuedAt) {
    return {
      accept: true,
      watermark: { v: doc.v, issuedAt: Math.max(watermark.issuedAt, issued) },
    };
  }
  return { accept: false, watermark };
}

/** Exponential backoff after failures: 2 s, 4 s … capped at 30 s, with jitter. */
export function backoffDelayMs(failures: number, random: () => number): number {
  const sec = Math.min(MAX_BACKOFF_SEC, 2 ** Math.max(1, failures));
  return Math.round(sec * 1000 * (0.8 + 0.4 * random()));
}
