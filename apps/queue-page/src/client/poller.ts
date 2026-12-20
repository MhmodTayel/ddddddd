import {
  acceptState,
  backoffDelayMs,
  MAX_BACKOFF_SEC,
  MIN_POLL_SEC,
  nextPollDelayMs,
  type RoomStateDoc,
  type StateWatermark,
} from "@flowgate/protocol";
import type { SubscribeHandlers, Unsubscribe } from "./types.ts";

// The schedule lives in the protocol package (shared with the native reference client).
export { backoffDelayMs, MAX_BACKOFF_SEC, MIN_POLL_SEC, nextPollDelayMs };

export interface PollOptions {
  fetchState: (signal: AbortSignal) => Promise<RoomStateDoc>;
  random?: () => number;
  /** Injectable for tests. */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (id: unknown) => void;
}

/** Shared by the real and the mock client. */
export function startPolling(options: PollOptions, handlers: SubscribeHandlers): Unsubscribe {
  const random = options.random ?? Math.random;
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((id) => clearTimeout(id as number));
  const controller = new AbortController();
  let timer: unknown;
  let failures = 0;
  let stopped = false;
  let watermark: StateWatermark | null = null;
  let lastEta: number | null = null;

  const tick = async () => {
    if (stopped) return;
    let delay: number;
    try {
      const state = await options.fetchState(controller.signal);
      if (stopped) return;
      failures = 0;
      // Review H5: a stale CDN edge must not move θ backwards on screen. A lower `v` is dropped
      // unless it was issued after the newest doc seen (restore); the poll cadence still advances.
      const verdict = acceptState(watermark, state);
      watermark = verdict.watermark;
      if (verdict.accept) {
        handlers.onState(state);
        lastEta = handlers.etaSec?.(state) ?? null;
      }
      delay = nextPollDelayMs(state.pollAfterSec, random, lastEta); // review H16
    } catch (error) {
      if (stopped) return;
      failures += 1;
      handlers.onError(error, failures);
      delay = backoffDelayMs(failures, random);
    }
    if (!stopped) timer = setTimer(() => void tick(), delay);
  };
  void tick();

  return () => {
    stopped = true;
    controller.abort();
    if (timer !== undefined) clearTimer(timer);
  };
}
