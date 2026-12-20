# 60 — Scalability, Infrastructure & Deployment (Proposed)

## 1. Deployment topology

```mermaid
flowchart TB
  DNS["DNS (queue.tazkarti.com → CDN)"] --> CDN["CDN + WAF<br/>(SPA, /state cache, rate limits)"]
  CDN --> LB["Regional L7 load balancer"]
  subgraph Region["Primary region (🔶 location) — 3 AZs"]
    LB --> FA1["Front API pods (HPA + scheduled pre-scale)<br/>AZ-a / AZ-b / AZ-c"]
    FC1["Controller pods ×3 (lease-based room ownership)"]
    subgraph RC["Redis Cluster (3–6 primaries + replicas across AZs)"]
      R1[(shard 1)]
      R2[(shard 2)]
      R3[(shard 3)]
    end
    FA1 --> RC
    FC1 --> RC
    subgraph CPN["Control plane namespace"]
      ADM["Admin API (NestJS)"]
      PUB[Publisher]
      ING[Ingester]
    end
    PG[("PostgreSQL HA<br/>(primary + sync standby)")]
    CH[("ClickHouse (or PG aggregates MVP)")]
    ADM --> PG
    ING --> CH
  end
  subgraph DR["DR region (warm standby) 🔶"]
    FA2["Front API (scaled to 0–2)"]
    RC2[("Redis (empty, ready)")]
    PGR[("PG async replica")]
  end
  PG -. async replication .-> PGR
```

### 1.1 Cells
- **Cell:** an independent stack made up of a Front API pool, controllers, and a Redis Cluster. Rooms are assigned to cells in their config.
- **v1:** one shared cell, plus the ability to put a **mega on-sale on a dedicated cell** with its own Redis Cluster and Front API pool. Queue-it runs "high-risk queues on dedicated hardware" (CONFIRMED-DOC).
- **Routing:**
  - path-based, `queue.tazkarti.com/c/{cell}/…`, embedded in the queue URL by the connector from the config; or
  - host-based, `c1.queue.tazkarti.com`.

  Host-based routing matches Queue-it's per-customer subdomains and gives cleaner DNS-level failover.
- **Blast radius:** a bot storm or Redis saturation in cell B cannot affect rooms in cell A.

### 1.2 Region
- 🔶 The primary region should be the one closest to Egyptian users. Options:
  - a cloud region in the Middle East (e.g. UAE or Bahrain);
  - Europe (Milan, Frankfurt);
  - Tazkarti's current data centre.

  Latency to Cairo matters for the enqueue burst UX, but the CDN absorbs most of the traffic.
- **Multi-region active-active is NOT proposed for v1.**
  - A waiting room is inherently a single ordered sequence per room.
  - Cross-region coordination adds latency and complexity. Queue-it itself appears to keep each room in one home region (INFERRED).
- **DR:** warm standby. On a region loss:
  1. Fail DNS over to the DR cell.
  2. Rooms restart from the last persisted θ (PostgreSQL, ≤ 5 s old).
  3. Visitors keep their **signed tickets**, so the DR cell rebuilds the queue lazily from tickets presented at redeem. A cohort ticket with `k ≤ θ` is valid without a Redis record.
  4. Identity dedupe is rebuilt from tickets, so there is a small double-enqueue window during the failover.
- Targets proposed: **RPO ≤ 5 s** for admission state; **RTO ≤ 15 min** for region loss; **≤ 30 s** for AZ loss (automatic).

## 2. Scaling strategy

| Tier | Scaling | Pre-scale for scheduled on-sale |
|---|---|---|
| CDN | Elastic | Warm the cache: prefetch the SPA; `/state` warms itself |
| Front API | HPA on CPU + RPS; `minReplicas` raised from schedule | Yes: T−30 min to a computed replica count (doc 20 §3.4); scale-in delayed until T+60 min |
| Controller | 3 replicas; rooms spread by lease | Not needed (light) |
| Redis | Fixed size per cell; resharding is offline | Choose the cell size per event; for mega events, a dedicated cell provisioned the day before |
| PostgreSQL | Vertical + read replica | Not on the hot path |
| Ingester | Consumer group, horizontal | Lag is tolerated (asynchronous) |

**Bottleneck analysis:**

| Bottleneck | Mitigation |
|---|---|
| Single Redis slot per room (sequence counter, cohort ZSET, state) | Range-leased `seq` (1 write per 1,000 visitors); cohort sharding (doc 40 §1.3); state reads served from the Front API's in-memory copy (pub/sub refresh), not Redis |
| Front API CPU (signatures, JSON) | Ed25519 sign ~30–60 µs; horizontal; Go fallback (ADR-0004) |
| Polling | CDN-cached `/state` (ADR-0006) |
| PoW verification | One hash; trivial |
| Connection churn at T0 | HTTP keep-alive at the CDN; the SPA is already loaded during the pre-queue |
| Hot "thundering herd" at redeem | Admission is rate-limited by θ by design; clients add jitter of 0–2 s after becoming eligible |

## 3. Load balancing
- CDN → regional L7 load balancer → Front API pods: round-robin with least-outstanding-requests. No stickiness is needed because the service is stateless.
- Controllers: room ownership comes from leases, with rendezvous hashing as the preferred owner and lease takeover after the TTL.

## 4. Failure modes & behaviour

| Failure | Effect | Behaviour |
|---|---|---|
| One Front API pod dies | In-flight requests fail | The client retries with jitter; idempotent enqueue (identity/qid) |
| Controller owner dies | θ frozen | Another replica takes the lease after ≤ 3 s; θ resumes (fencing epoch stops a stale writer) |
| Redis primary failover | ~1–10 s of errors; ≤ 1 s of writes lost | Front API retries; tickets carry authority (doc 40 §1.4); controller restores the θ floor |
| Whole Redis cluster down | Data plane cannot enqueue or redeem | Per-room fail policy: **open** (connectors pass with a short timeout session) or **closed** (static "high demand" page served from the CDN) |
| Control plane down | No admin changes | Running rooms are unaffected (last-known-good snapshots) |
| CDN down | The queue page cannot load | DNS failover to the origin load balancer (degraded); connectors are unaffected |
| Connector cannot fetch config | — | Uses the last-known-good config; if there has never been one, per-integration fail policy (default: **open** for normal browsing, **closed** for on-sale routes) |
| Booking back end degraded | Checkout slow | Dynamic outflow reduces θ speed; operator pause |

## 5. Observability
- **Metrics** (Prometheus/OpenTelemetry), per room and per cell:
  - inflow/s, enqueue/s;
  - θ velocity, target vs effective outflow;
  - redeemed/s, eligible-not-redeemed (no-show);
  - queue size, oldest waiting age;
  - p50/p95 actual wait;
  - PoW and CAPTCHA reject rates;
  - Redis ops/s and latency;
  - controller tick lag;
  - lease changes;
  - Front API p99.
- **SLO alerts:**
  - controller tick lag > 3 s;
  - effective outflow deviating from target by more than 15% for 2 minutes;
  - enqueue p99 > 300 ms;
  - Redis memory > 70%.
- **Live operator dashboard:** a Queue-it "Queue view" equivalent, fed by controller tick metrics at 1 s resolution.
- **Tracing:** enqueue and redeem paths sampled at 1%.

## 6. Load-testing plan (before any go-live)
- k6 or Gatling distributed (or Artillery). A synthetic population of 2M virtual waiters is simulated by **ticket holders polling the CDN**, which is cheap. The real stress is the **enqueue burst of 50–100k/s** and the **redeem rate**.
- Scenarios:
  1. Scheduled on-sale with a 2M pre-queue.
  2. Safety-net activation spike.
  3. Redis failover during the burst.
  4. Controller kill.
  5. Bot flood (PoW-less requests).
  6. Control-plane outage.
- Pass criteria: the NFRs in doc 20 §2.

## 7. Cost levers
- The CDN absorbs polling, which is the main cost driver.
- Pre-scale only for scheduled events; the baseline cell is small (e.g. 3 Front API pods, a 3-shard Redis with small nodes).
- Dedicated cells are temporary (created for the event and torn down after the archive).
