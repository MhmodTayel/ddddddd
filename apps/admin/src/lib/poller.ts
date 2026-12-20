/**
 * Calls `fn` every `ms` (first call immediately), never overlapping: a slow request delays the
 * next tick instead of stacking. `stop()` is final. Pure timers, no React: tested with fake timers.
 */
export function startPoller(fn: () => Promise<void>, ms: number): { stop: () => void } {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = async () => {
    if (stopped) return;
    try {
      await fn();
    } catch {
      // the caller's fn reports errors itself; polling carries on
    }
    if (!stopped) timer = setTimeout(run, ms);
  };
  void run();
  return {
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}
