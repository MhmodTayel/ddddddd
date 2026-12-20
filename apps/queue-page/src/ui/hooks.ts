import { useEffect, useRef, useState } from "react";

export function prefersReducedMotion(): boolean {
  return (
    typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/** A4: counts to the new value with a rAF tween (≤ 600 ms). Jumps when reduced motion is on. */
export function useTween(target: number, durationMs = 600): number {
  const [value, setValue] = useState(target);
  const from = useRef(target);
  const current = useRef(target);
  useEffect(() => {
    if (prefersReducedMotion() || from.current === target) {
      current.current = target;
      from.current = target;
      setValue(target);
      return;
    }
    const start = performance.now();
    const origin = current.current;
    let raf = 0;
    const step = (now: number) => {
      const p = Math.min(1, (now - start) / durationMs);
      const eased = 1 - (1 - p) ** 3;
      current.current = Math.round(origin + (target - origin) * eased);
      setValue(current.current);
      if (p < 1) raf = requestAnimationFrame(step);
      else from.current = target;
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [target, durationMs]);
  return value;
}

/** Milliseconds to wait before `lastAt + minGap` allows the next emission (0 = emit now). */
export function nextEmitDelay(lastAt: number | null, now: number, minGap: number): number {
  if (lastAt === null) return 0;
  return Math.max(0, lastAt + minGap - now);
}

/** Leading + trailing throttle: at most one change per `minGapMs` (aria-live: 30 s). */
export function useThrottled<T>(value: T, minGapMs: number): T {
  const [out, setOut] = useState(value);
  const last = useRef<number | null>(null);
  useEffect(() => {
    if (Object.is(value, out)) return;
    const wait = nextEmitDelay(last.current, Date.now(), minGapMs);
    const emit = () => {
      last.current = Date.now();
      setOut(value);
    };
    if (wait === 0) {
      emit();
      return;
    }
    const id = setTimeout(emit, wait);
    return () => clearTimeout(id);
  }, [value, out, minGapMs]);
  return out;
}

export function useSystemDark(): boolean {
  const [dark, setDark] = useState(
    () => typeof matchMedia !== "undefined" && matchMedia("(prefers-color-scheme: dark)").matches,
  );
  useEffect(() => {
    const mq = matchMedia("(prefers-color-scheme: dark)");
    const on = () => setDark(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return dark;
}
