# ADR-0007 — Pre-queue randomization via random sort keys assigned at entry
**Status:** Accepted (architecture revision 3 approved 2026-12-20) · **Date:** 2026-12-20

## Context
At sale start, arriving early must not be an advantage, because bots win timing races.

## What Queue-it does
- The pre-queue is randomized "like a raffle" at start time; later arrivals are FIFO. **CONFIRMED-DOC**.
- The Queue ID is issued at entry. Consecutive queue numbers are assigned at the randomization event, under the API value `QueueOrderAlgorithm=RandomPreQueue`. **CONFIRMED-DOC** (R4 #6–7).
- How the numbers are generated is unknown.

## Options
1. A batch shuffle job at T0 that rewrites N positions.
2. **A CSPRNG key `k∈[0,1)` per entrant at entry; freeze the set at T0; post-T0 keys are `1+seq`.** ✅
3. Cloudflare-style re-draw on every refresh. This favours visitors who refresh more often.

## Proposed decision (rev 2)
- Option 2, with three hardening rules from the review:
  1. **Atomic phase check:** the enqueue Lua reads `phase` and assigns a cohort or FIFO key in the same atomic call, so a stale pod cannot issue a cohort key after T0. Redeem verifies cohort membership for any `k < 2^52` (review finding #2).
  2. **Commit-reveal:** cohort tickets carry `k` encrypted under a per-room reveal key (AES-256-GCM). `/state` publishes that key only at T0, so nobody can see, harvest or sell a good draw before the sale (review finding #6).
  3. **Integer keys:** cohort `k ∈ [0, 2^52)` and FIFO `k = 2^52 + seq`, stored as integers, so they are exactly representable.
- The cohort is held in one ZSET on the room instance. θ is found with a `ZRANGE` index lookup.

## Consequences
- **+** No batch spike at T0; O(log N) per tick; auditable; no early draw visibility.
- **−** The SPA must handle the reveal key (decrypting its own `k` locally).
- **−** Pre-T0 visitors see "you're in the draw", not a position. This matches Queue-it.
