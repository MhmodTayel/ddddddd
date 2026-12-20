# ADR-0003 — Room-pinned Redis primaries for hot queue state; PostgreSQL as system of record (rev 3)
**Status:** Accepted (architecture revision 3 approved 2026-12-20) · **Date:** 2026-12-20

## Context
- Requirements: up to 50k atomic enqueues/s, sub-millisecond operations, sorted sets for the cohort, and per-room atomic scripts.
- Durability matters for admission order, but the hot state is short-lived (one room's lifetime).

## What Queue-it does
- Uses DynamoDB as the primary queue-state store, at "hundreds of thousands TPS". Nodes coordinate through DynamoDB, and eventual consistency is deliberately accepted. **CONFIRMED-DOC**.
- **RDS PostgreSQL** (writer + reader) holds waiting-room and theme configuration, with a cache layer in front. **CONFIRMED-DOC** (R4 #13).
- The cache technology is **unknown**: there is no public evidence for or against Redis (R4 #15).

## Options
- **Room-pinned Redis primaries** ✅ (rev 2).
- Redis Cluster (the rev 1 choice, rejected in the review because of CROSSSLOT).
- DynamoDB.
- PostgreSQL only.
- Scylla/Cassandra.
- FoundationDB.

See doc 30 §7.1 for the comparison.

## Proposed decision (rev 2, after review finding #1)
- **One Redis/Valkey primary (with a replica in another failure domain) per room**, drawn from a pool. **Rev 3 (D2):** there is no managed Redis on-prem, so the pool is **self-run Valkey + Sentinel on Kubernetes** (ADR-0015). Small rooms share an instance; mega rooms get a dedicated one. **Not Redis Cluster.**
  - All of a room's keys, visitor items included, are co-located, so enqueue and redeem are single atomic multi-key Lua calls.
  - In Redis Cluster, the same scripts would either raise CROSSSLOT errors or be forced onto a single slot anyway.
- **FIFO sequence:** a dense `INCR` inside the enqueue Lua. No range leasing, because leasing broke strict FIFO and stalled θ (review finding #3).
- **PostgreSQL** holds:
  - config;
  - audit;
  - **1 s checkpoints** of `{θ, seqHWM, cohortN, admitted counters, epoch}`;
  - an **outbox of outcomes** (redeemed, cancelled, completed);
  - archives.
- **Signed tickets** with deterministic `qid` and `k` let items be rebuilt after data loss.

## Consequences
- **+** Reuses team skills; lowest latency; no cloud lock-in; atomic multi-key scripts.
- **−** A per-room ceiling of one primary, about 25–40k enqueue/s (to be benchmarked). The pre-queue absorbs bursts with Retry-After at no fairness cost; a stateless pre-queue ticket is the documented escape hatch.
- **−** Replication is asynchronous, so a failover loses recent writes. This is mitigated by `WAIT 1` on control writes, the PostgreSQL checkpoint and outbox, and rebuilding from tickets. **This is not zero-loss**; see doc 40 §1.4 for the honest RPO.

## Open questions
- ✅ Resolved (rev 3): self-run Valkey/Redis + Sentinel on Kubernetes in the Huawei DC.
- Number of independent failure domains for the Sentinel quorum (D16).
- Durability beyond asynchronous replication (AOF on replicas) to be measured in spike 4.
