# ADR-0007 — Pre-queue randomization via random sort keys assigned at entry
**Status:** Proposed · **Date:** 2026-12-20

## Context
At sale start, arriving early must not be an advantage, because bots win timing races.

## What Queue-it does
- The pre-queue is randomized "like a raffle" at start time; later arrivals are FIFO. **CONFIRMED-DOC**.
- The mechanism is probably a batch shuffle at T0. **INFERRED (M)**.

## Options
1. A batch shuffle job at T0 that rewrites N positions.
2. **A CSPRNG key `k∈[0,1)` per entrant at entry; freeze the set at T0; post-T0 keys are `1+seq`.** ✅
3. Cloudflare-style re-draw on every refresh. This favours visitors who refresh more often.

## Proposed decision
Option 2. The cohort is held in one or more ZSETs; θ in the cohort zone is the key at rank `admitted`.

## Consequences
- **+** No T0 batch spike; O(log N) per tick; auditable.
- **−** The order is fixed at entry, but the visitor cannot see it until T0.
- **−** A position shown during the pre-queue would reveal luck early. Recommendation: do not show it before T0, which matches Queue-it.
