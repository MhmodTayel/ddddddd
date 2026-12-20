# ADR-0002 — Rate-based admission via a monotonic admission threshold
**Status:** Accepted (architecture revision 3 approved 2026-12-20) · **Date:** 2026-12-20

## Context
We need predictable origin load and accurate wait estimates. Admission also has to tolerate slightly stale reads across many nodes.

## What Queue-it does
- Max outflow is set in visitors per minute. **CONFIRMED-DOC**.
- Queue-it argues against one-in-one-out admission. **CONFIRMED-DOC** (blog: rate-based queuing).
- The ETA changes when outflow changes, but the place in line does not. **CONFIRMED-DOC**.
- The statistics expose "old queue numbers" (no-shows). **CONFIRMED-CODE**.
- **CONFIRMED-DOC (R4):** the flow managers compute an **"open window"** of consecutive queue numbers released over the next ~10 s.
- The window **widens up to about 2× outflow** when the previous minute under-delivered because of no-shows.
- The waiting room **does not release visitors early when the back end is degraded**.
- COMPARABLE: AWS VWR uses a serving counter with Periodic and MaxSize inlet strategies.

## Options
1. Concurrency-only admission (max active users). Needs reliable session-end signals.
2. **A rate-based monotonic threshold θ (serving pointer), with optional no-show compensation and an optional concurrency cap.** ✅
3. Probabilistic admission, Akamai Visitor Prioritization style. Not FIFO.
4. Shopify-style moving timestamp threshold. Stateless, but there is no identity dedupe and positions are coarse.

## Proposed decision (rev 2)
- Option 2. θ is advanced only by the room's controller (ADR-0009). Eligibility is `k ≤ θ`.
- **Admission = eligibility + a redeem token.** The controller refills a per-room token bucket at the target rate, and every redeem must take a token, otherwise it gets `425 Retry-After`. The bucket is the **hard cap**. θ (including no-show compensation) only ensures that enough visitors are eligible. Effects (review finding #5):
  - pause/resume, catch-up, slow pollers, or a forged or stale θ can never exceed the target admission rate;
  - "admit all" is implemented as disabling the room in the connector config, not θ=∞.
- Compensation is computed net of outstanding eligible-but-unredeemed tickets.
- Bounded no-show compensation is configured per room. The bound β defaults to 0.5× outflow and can go up to 1.0×, which is Queue-it's "up to 2×" outflow.
- An optional `maxActiveSessions` cap is also configured per room.
- Dynamic outflow (AIMD driven by checkout health) is a later phase.

## Consequences
- **+** O(1) eligibility checks, cacheable state, tolerant of staleness, auditable.
- **−** Pure rate control can overload a back end that slows down. This is mitigated by the cap and by dynamic outflow.
