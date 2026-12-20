/** Pure flow maths for one tick (doc 30 §4.2, §4.5). No I/O, no clocks. */

export interface NoShowParams {
  enabled: boolean;
  alpha: number;
  beta: number;
}

export interface ComputeTickInput {
  /** Milliseconds of queue-phase time to account for in this tick (from Redis TIME deltas). */
  advanceDtMs: number;
  /** Milliseconds to refill the redeem bucket for (not gated by phase). */
  refillDtMs: number;
  tickMs: number;
  outflowPerMin: number;
  bucketBurstSec: number;
  /** Fractional positions carried over from the previous tick, in [0, 1). */
  carry: number;
  noShow: NoShowParams;
  /** Sliding 60 s window: expected admissions (sum of base outflow). */
  windowTarget: number;
  /** Sliding 60 s window: redeemed count. */
  windowRedeemed: number;
  /** Eligible, not yet redeemed, still inside the validity window. */
  outstandingEligible: number;
  /** False until the tracker has seen a full validity window; compensation is skipped while cold. */
  warm: boolean;
}

export interface ComputeTickOutput {
  advanceN: number;
  carry: number;
  refillTokens: number;
  bucketCap: number;
  ratePerMs: number;
  /** Unrounded base outflow for this tick (feeds the target window). */
  baseTarget: number;
  deficit: number;
  extra: number;
}

const finite = (n: number) => (Number.isFinite(n) ? n : 0);

export function computeTick(input: ComputeTickInput): ComputeTickOutput {
  const ratePerMs = Math.max(0, finite(input.outflowPerMin)) / 60_000;
  const bucketCap = ratePerMs * 1000 * Math.max(0, input.bucketBurstSec);
  const refillTokens = ratePerMs * Math.max(0, input.refillDtMs);
  const baseTarget = ratePerMs * Math.max(0, input.advanceDtMs);

  const baseSum = baseTarget + Math.max(0, input.carry);
  const baseN = Math.floor(baseSum);

  let deficit = 0;
  let extra = 0;
  if (input.noShow.enabled && input.warm && input.advanceDtMs > 0) {
    deficit = Math.max(
      0,
      input.windowTarget - input.windowRedeemed - Math.max(0, input.outstandingEligible),
    );
    const perTick = ratePerMs * input.tickMs;
    extra = Math.min(deficit * input.noShow.alpha, perTick * input.noShow.beta);
    // The bucket stays the hard cap: compensation never pushes eligibility past one full bucket.
    const room = Math.max(0, Math.ceil(bucketCap) - baseN);
    extra = Math.max(0, Math.min(extra, room));
  }

  const total = baseSum + extra;
  const advanceN = Math.floor(total);
  return {
    advanceN,
    carry: total - advanceN,
    refillTokens,
    bucketCap,
    ratePerMs,
    baseTarget,
    deficit,
    extra,
  };
}

interface Sample {
  at: number;
  target: number;
  advanced: number;
  redeemed: number;
}

/** Sliding-window bookkeeping for no-show compensation. `at` values are Redis-TIME ms. */
export class FlowTracker {
  private samples: Sample[] = [];
  private firstAt: number | null = null;

  constructor(
    private readonly windowMs = 60_000,
    private validityMs = 600_000,
  ) {}

  setValidityMs(ms: number): void {
    this.validityMs = ms;
  }

  /** Forget history (pause, restore, takeover). */
  reset(): void {
    this.samples = [];
    this.firstAt = null;
  }

  record(s: Sample): void {
    if (this.firstAt === null) this.firstAt = s.at;
    this.samples.push(s);
    const horizon = s.at - Math.max(this.windowMs, this.validityMs);
    let i = 0;
    while (i < this.samples.length && (this.samples[i] as Sample).at <= horizon) i++;
    if (i > 0) this.samples.splice(0, i);
  }

  private sum(now: number, spanMs: number, f: (s: Sample) => number): number {
    let t = 0;
    for (const s of this.samples) if (s.at > now - spanMs) t += f(s);
    return t;
  }

  /** Summary used as `computeTick` input. */
  summary(now: number): {
    windowTarget: number;
    windowRedeemed: number;
    outstandingEligible: number;
    warm: boolean;
  } {
    const advancedV = this.sum(now, this.validityMs, (s) => s.advanced);
    const redeemedV = this.sum(now, this.validityMs, (s) => s.redeemed);
    return {
      windowTarget: this.sum(now, this.windowMs, (s) => s.target),
      windowRedeemed: this.sum(now, this.windowMs, (s) => s.redeemed),
      outstandingEligible: Math.max(0, advancedV - redeemedV),
      warm: this.firstAt !== null && now - this.firstAt >= this.validityMs,
    };
  }
}

/** EWMA of a per-minute rate with a time constant of `tauMs`. */
export function ewmaRate(prev: number, deltaCount: number, dtMs: number, tauMs = 30_000): number {
  if (dtMs <= 0) return prev;
  const instant = (deltaCount / dtMs) * 60_000;
  const a = 1 - Math.exp(-dtMs / tauMs);
  return prev + a * (instant - prev);
}
