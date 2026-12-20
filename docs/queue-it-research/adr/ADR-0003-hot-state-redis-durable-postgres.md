# ADR-0003 — Redis Cluster for hot queue state; PostgreSQL as system of record
**Status:** Proposed · **Date:** 2026-12-20

## Context
- Requirements: up to 50k atomic enqueues/s, sub-millisecond operations, sorted sets for the cohort, and per-room atomic scripts.
- Durability matters for admission order, but the hot state is short-lived (one room's lifetime).

## What Queue-it does
- Uses DynamoDB as the primary queue-state store, at "hundreds of thousands TPS". Nodes coordinate through DynamoDB, and eventual consistency is deliberately accepted. **CONFIRMED-DOC**.
- Mentions no Redis. **CONFIRMED-DOC (absence)**.

## Options
- **Redis Cluster** ✅.
- DynamoDB.
- PostgreSQL only.
- Scylla/Cassandra.
- FoundationDB.

See doc 30 §7.1 for the comparison.

## Proposed decision
- **Redis Cluster** (managed if possible) with AOF `everysec` and cross-AZ replicas holds the hot state.
- **PostgreSQL** holds the config, audit, θ floor checkpoints and archives.
- **Signed tickets carry authority**, so a Redis data-loss window, at most about 1 s, can be recovered from the tickets visitors hold.

## Consequences
- **+** Reuses team skills; lowest latency; no cloud lock-in; rich primitives.
- **−** Memory-bound, but 2M visitors is only about 2 GB.
- **−** Cluster slot design needs care: hash tags, range leasing, cohort sharding.
- **−** Failover semantics must be tested: double-enqueue within the loss window, θ floor.

## Open questions
- 🔶 Managed Redis offering available in the target cloud (ElastiCache/MemoryDB, Azure Cache, Redis Enterprise, or self-run)?
- Is MemoryDB-like durability (multi-AZ transaction log) worth the cost for mega events?
