import type { DynamicOutflowConfig } from "@flowgate/protocol";
import type pg from "pg";
import type { Logger } from "pino";

/** Latest checkout health of one back end; `ageSec` is the age when it was read from PostgreSQL. */
export interface HealthSample {
  p95Ms: number;
  errorRate: number;
  ageSec: number;
}

export type AimdAction = "increase" | "decrease" | "hold" | "stale";

export const clampOutflow = (v: number, d: DynamicOutflowConfig): number =>
  Math.min(d.maxPerMin, Math.max(d.minPerMin, v));

/**
 * One AIMD step (doc 30 §6.4, contract `DynamicOutflowConfig`): fresh + healthy → ×(1+increasePct/100),
 * fresh + breach → ×decreaseFactor, stale or missing health → hold. Always clamped to [min, max].
 */
export function aimdStep(
  current: number,
  d: DynamicOutflowConfig,
  health: HealthSample | null,
): { value: number; action: AimdAction } {
  const base = clampOutflow(current, d);
  if (!health || health.ageSec > d.staleAfterSec) return { value: base, action: "stale" };
  const healthy = health.p95Ms <= d.sloP95Ms && health.errorRate <= d.sloErrorRate;
  if (healthy) {
    const value = clampOutflow(base * (1 + d.increasePct / 100), d);
    return { value, action: value > base ? "increase" : "hold" };
  }
  const value = clampOutflow(base * d.decreaseFactor, d);
  return { value, action: value < base ? "decrease" : "hold" };
}

export function isStale(d: DynamicOutflowConfig, health: HealthSample | null): boolean {
  return !health || health.ageSec > d.staleAfterSec;
}

interface Entry extends HealthSample {
  /** Monotonic ms when the row was read; `ageSec` grows with it. */
  readAt: number;
}

/**
 * `backend_health` reader shared by all rooms of a controller: ONE query for the whole (tiny) table at
 * most every `ttlMs`, always in the background. `peek` is synchronous and never waits for PostgreSQL, so
 * a slow or dead database can only make health go stale (→ AIMD holds), never delay a tick.
 * Ages are computed from PostgreSQL's own clock (`now() - at`) plus local monotonic time since the
 * read, so Node/PostgreSQL clock skew does not matter.
 */
export class HealthCache {
  private entries = new Map<string, Entry>();
  private inflight: Promise<void> | null = null;
  private lastAttempt = Number.NEGATIVE_INFINITY;
  queries = 0;

  constructor(
    private readonly pool: Pick<pg.Pool, "query">,
    private readonly log: Logger,
    private readonly ttlMs = 5000,
    private readonly mono: () => number = () => performance.now(),
  ) {}

  peek(backend: string): HealthSample | null {
    if (this.mono() - this.lastAttempt >= this.ttlMs) void this.refresh();
    const e = this.entries.get(backend);
    if (!e) return null;
    return {
      p95Ms: e.p95Ms,
      errorRate: e.errorRate,
      ageSec: e.ageSec + (this.mono() - e.readAt) / 1000,
    };
  }

  /** Test hook and internal: resolves when the (single) in-flight query finished. */
  refresh(): Promise<void> {
    this.inflight ??= this.load().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async load(): Promise<void> {
    this.lastAttempt = this.mono();
    this.queries++;
    try {
      const { rows } = await this.pool.query<{
        backend: string;
        p95_ms: number;
        error_rate: number;
        age_sec: string | number;
      }>(
        `SELECT backend, p95_ms, error_rate, EXTRACT(EPOCH FROM (now() - at)) AS age_sec
           FROM backend_health`,
      );
      const readAt = this.mono();
      this.entries = new Map(
        rows.map((r) => [
          r.backend,
          {
            p95Ms: r.p95_ms,
            errorRate: r.error_rate,
            ageSec: Math.max(0, Number(r.age_sec)),
            readAt,
          },
        ]),
      );
    } catch (err) {
      this.log.warn(
        { err },
        "backend_health read failed; health keeps ageing (AIMD holds when stale)",
      );
    }
  }
}
