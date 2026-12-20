# ADR-0009 — Flow controller: single writer per room via fenced leases
**Status:** Accepted (architecture revision 3 approved 2026-12-20) · **Date:** 2026-12-20

## Context
θ must be monotonic and advanced exactly once per tick, even across many replicas and through failures.

## What Queue-it does
**CONFIRMED-DOC (R4):** the flow managers are a load-balanced pool. Each node reports request counts. They aggregate in one of two ways:
- through a **shared DynamoDB or cache row, where "one of them" decides** the next ~10 s "open window";
- through an **SNS broadcast, where each node computes locally**.

How the deciding node is chosen was not described.

## Options
1. **Redis lease (`SET NX PX`) + fencing epoch checked in every Lua write.** ✅
2. PostgreSQL advisory lock.
3. Kubernetes Lease / etcd.
4. Every node advances θ from a shared clock, deterministically: θ(t) = f(start, outflow history). Elegant, but it fails with pause, dynamic outflow and compensation.

## Proposed decision (rev 2, review finding #10)
- Option 1. Lease TTL 3 s, renewed every 1 s.
- Lease, θ and bucket writes are acknowledged with **`WAIT 1`**, so a failover cannot silently roll them back without the controller noticing.
- The **epoch comes from a PostgreSQL sequence**, not from Redis, so a rolled-back Redis epoch can never be reissued.
- Every θ write is a Lua **compare-and-set**: it checks the epoch and that θ only increases.
- Time comes from `redis.call('TIME')`.
- The controller checkpoints `{θ, seqHWM, cohortN, admitted counters, epoch}` to PostgreSQL **every 1 s**. After a failover, values are restored as `max(Redis, checkpoint)`.

## Why we differ slightly from Queue-it
- Queue-it's "one node decides via a shared row" is effectively a single decider per room. We make that decider **explicit and fenced** with a lease, so two deciders can never both advance θ after a network partition.
- The SNS "everyone computes locally" variant needs deterministic inputs on every node. It breaks down with pause, dynamic outflow and no-show compensation unless those inputs are also broadcast. We keep that variant as a rejected alternative.

## Consequences
- **+** Simple; no new infrastructure.
- **−** Up to about 3 s of admission pause on controller failover, which is acceptable.
