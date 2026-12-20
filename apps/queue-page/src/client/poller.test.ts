import type { RoomStateDoc } from "@flowgate/protocol";
import { describe, expect, it, vi } from "vitest";
import { backoffDelayMs, nextPollDelayMs, startPolling } from "./poller.ts";

const doc = (pollAfterSec: number) => ({ pollAfterSec, v: 1 }) as unknown as RoomStateDoc;

describe("poll delays", () => {
  it("jitters ±20 % around pollAfterSec", () => {
    expect(nextPollDelayMs(5, () => 0)).toBe(4000);
    expect(nextPollDelayMs(5, () => 0.5)).toBe(5000);
    expect(nextPollDelayMs(5, () => 1)).toBe(6000);
  });
  it("never polls faster than once a second", () => {
    expect(nextPollDelayMs(0, () => 0.5)).toBe(1000);
  });
  it("backs off exponentially up to 30 s", () => {
    expect(backoffDelayMs(1, () => 0.5)).toBe(2000);
    expect(backoffDelayMs(2, () => 0.5)).toBe(4000);
    expect(backoffDelayMs(10, () => 0.5)).toBe(30000);
  });
});

describe("startPolling", () => {
  it("schedules the next poll from the state's pollAfterSec", async () => {
    const delays: number[] = [];
    const states: RoomStateDoc[] = [];
    const stop = startPolling(
      {
        fetchState: async () => doc(7),
        random: () => 0.5,
        setTimer: (_fn, ms) => {
          delays.push(ms);
          return 1;
        },
        clearTimer: () => {},
      },
      { onState: (s) => states.push(s), onError: () => {} },
    );
    await vi.waitFor(() => expect(delays).toEqual([7000]));
    expect(states).toHaveLength(1);
    stop();
  });

  it("reports failures with a growing counter and backs off", async () => {
    const delays: number[] = [];
    const failures: number[] = [];
    let timerFn: (() => void) | undefined;
    const stop = startPolling(
      {
        fetchState: async () => {
          throw new Error("down");
        },
        random: () => 0.5,
        setTimer: (fn, ms) => {
          delays.push(ms);
          timerFn = fn;
          return 1;
        },
        clearTimer: () => {},
      },
      { onState: () => {}, onError: (_e, n) => failures.push(n) },
    );
    await vi.waitFor(() => expect(failures).toEqual([1]));
    timerFn?.();
    await vi.waitFor(() => expect(failures).toEqual([1, 2]));
    expect(delays).toEqual([2000, 4000]);
    stop();
  });

  it("stops after unsubscribe", async () => {
    const setTimer = vi.fn();
    const stop = startPolling(
      { fetchState: async () => doc(5), setTimer, clearTimer: () => {} },
      { onState: () => {}, onError: () => {} },
    );
    stop();
    await new Promise((r) => setTimeout(r, 5));
    expect(setTimer).not.toHaveBeenCalled();
  });
});
