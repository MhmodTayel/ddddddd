# ADR-0009 — Flow controller: single writer per room via fenced leases
**Status:** Proposed · **Date:** 2026-12-20

## Context
θ must be monotonic and advanced exactly once per tick, even across many replicas and through failures.

## What Queue-it does
"Waiting room flow managers" coordinate through DynamoDB. **CONFIRMED-DOC**. Ownership is probably lease-based. **INFERRED (M)**.

## Options
1. **Redis lease (`SET NX PX`) + fencing epoch checked in every Lua write.** ✅
2. PostgreSQL advisory lock.
3. Kubernetes Lease / etcd.
4. Every node advances θ from a shared clock, deterministically: θ(t) = f(start, outflow history). Elegant, but it fails with pause, dynamic outflow and compensation.

## Proposed decision
- Option 1, with a lease TTL of 3 s renewed every 1 s.
- Every θ write is a Lua script that checks `controllerEpoch`.
- θ is checkpointed to PostgreSQL every 5 s as a floor.

## Consequences
- **+** Simple; no new infrastructure.
- **−** Up to about 3 s of admission pause on controller failover, which is acceptable.
