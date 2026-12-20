import type { BackendHealth, DynamicOutflowConfig } from "@flowgate/protocol";

export type HealthVerdict = "ok" | "breach" | "stale" | "nodata";

export interface HealthView {
  verdict: HealthVerdict;
  /** The back end's latest report (null = none has arrived). */
  health: BackendHealth | null;
  ageSec: number | null;
  p95Ok: boolean | null;
  errorOk: boolean | null;
}

/**
 * Judges the named back end against the room's SLO, like the controller does (doc 30 §6.4):
 * older than `staleAfterSec` = stale (outflow is held, whatever the numbers say); otherwise
 * healthy = p95 ≤ sloP95Ms AND errorRate ≤ sloErrorRate.
 */
export function judgeBackend(
  list: readonly BackendHealth[] | null,
  cfg: Pick<DynamicOutflowConfig, "backend" | "sloP95Ms" | "sloErrorRate" | "staleAfterSec">,
  nowMs: number,
): HealthView {
  const health = list?.find((b) => b.backend === cfg.backend) ?? null;
  if (!health) return { verdict: "nodata", health: null, ageSec: null, p95Ok: null, errorOk: null };
  const at = Date.parse(health.at);
  const ageSec = Number.isNaN(at) ? null : Math.max(0, Math.round((nowMs - at) / 1000));
  const p95Ok = health.p95Ms <= cfg.sloP95Ms;
  const errorOk = health.errorRate <= cfg.sloErrorRate;
  const stale = ageSec === null || ageSec > cfg.staleAfterSec;
  const verdict: HealthVerdict = stale ? "stale" : p95Ok && errorOk ? "ok" : "breach";
  return { verdict, health, ageSec, p95Ok, errorOk };
}
