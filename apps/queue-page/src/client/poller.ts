import type { RoomStateDoc } from "@flowgate/protocol";
import type { SubscribeHandlers, Unsubscribe } from "./types.ts";

export interface PollOptions {
  fetchState: (signal: AbortSignal) => Promise<RoomStateDoc>;
  random?: () => number;
  /** Injectable for tests. */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (id: unknown) => void;
}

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

/** Shared by the real and the mock client. */
export function startPolling(options: PollOptions, handlers: SubscribeHandlers): Unsubscribe {
  const random = options.random ?? Math.random;
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((id) => clearTimeout(id as number));
  const controller = new AbortController();
  let timer: unknown;
  let failures = 0;
  let stopped = false;

  const tick = async () => {
    if (stopped) return;
    let delay: number;
    try {
      const state = await options.fetchState(controller.signal);
      if (stopped) return;
      failures = 0;
      handlers.onState(state);
      delay = nextPollDelayMs(state.pollAfterSec, random);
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
