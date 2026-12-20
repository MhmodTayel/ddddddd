import { useEffect, useRef } from "react";
import { startPoller } from "../lib/poller.ts";

/** Poll `fn` every `ms` while mounted (and `enabled`). */
export function usePolling(fn: () => Promise<void>, ms: number, enabled = true): void {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    if (!enabled) return;
    const p = startPoller(() => ref.current(), ms);
    return p.stop;
  }, [ms, enabled]);
}
