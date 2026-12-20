# ADR-0002 — Rate-based admission via a monotonic admission threshold
**Status:** Proposed · **Date:** 2026-12-20

## Context
We need predictable origin load and accurate wait estimates. Admission also has to tolerate slightly stale reads across many nodes.

## What Queue-it does
- Max outflow is set in visitors per minute. **CONFIRMED-DOC**.
- Queue-it argues against one-in-one-out admission. **CONFIRMED-DOC** (blog: rate-based queuing).
- The ETA changes when outflow changes, but the place in line does not. **CONFIRMED-DOC**.
- The statistics expose "old queue numbers" (no-shows). **CONFIRMED-CODE**.
- The likely mechanism is a serving pointer. **INFERRED (H)**.
- COMPARABLE: AWS VWR uses a serving counter with Periodic and MaxSize inlet strategies.

## Options
1. Concurrency-only admission (max active users). Needs reliable session-end signals.
2. **A rate-based monotonic threshold θ (serving pointer), with optional no-show compensation and an optional concurrency cap.** ✅
3. Probabilistic admission, Akamai Visitor Prioritization style. Not FIFO.
4. Shopify-style moving timestamp threshold. Stateless, but there is no identity dedupe and positions are coarse.

## Proposed decision
- Option 2: θ is advanced only by the room's controller (ADR-0009). Eligibility is `k ≤ θ`.
- Bounded no-show compensation and an optional `maxActiveSessions` cap are configured per room.
- Dynamic outflow (AIMD driven by checkout health) is a later phase.

## Consequences
- **+** O(1) eligibility checks, cacheable state, tolerant of staleness, auditable.
- **−** Pure rate control can overload a back end that slows down. This is mitigated by the cap and by dynamic outflow.
