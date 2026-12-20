# 60 — Scalability, Infrastructure & Deployment (Proposed)

## 1. Deployment topology (rev 3: on-premises Huawei DC + Cloudflare, D2/D3)

```mermaid
flowchart TB
  DNS["DNS (queue.tazkarti.com → Cloudflare)"] --> CF["Cloudflare CDN + WAF + Turnstile<br/>(SPA, /state 1 s cache, rate limits)"]
  CF -- "Tunnel or allowlisted mTLS origin pulls" --> LB
  subgraph DC["Huawei data centre, Egypt (on-prem) — 3 failure domains 🔶 D16"]
    LB["Ingress / L7 load balancers (HA pair)"] --> FA1["Front API pods (dedicated node pool,<br/>pre-provisioned for peak)"]
    FC1["Controller pods ×3 (lease-based room ownership)"]
    subgraph RC["Valkey/Redis pool — operator + Sentinel (self-run)"]
      R1[(shared rooms)]
      R2[(dedicated: mega room)]
      R3[(analytics streams)]
    end
    FA1 --> RC
    FC1 --> RC
    subgraph CPN["Control plane namespace"]
      ADM["Admin API (NestJS)"]
      PUB[Publisher]
      ING[Ingester]
    end
    PG[("PostgreSQL HA (Patroni or CloudNativePG)<br/>primary + sync standby")]
    VLT["Vault (+ HSM if available)"]
    OBJ[("S3-compatible object storage")]
    ADM --> PG
  end
  subgraph DR["DR site — 🔶 D15 not decided"]
    PGR[("PG async replica")]
  end
  PG -. async replication (when D15 is decided) .-> PGR
```

### 1.1 Cells
- **Cell:** an independent stack made up of a Front API pool, controllers, and a pool of room Redis primaries. Rooms are assigned to a cell and a Redis instance in their config.
- **v1 simplification (review finding #20):** one region and one cell. Mega rooms get a **dedicated Redis primary** (and optionally a dedicated Front API node pool). Full multi-cell routing is deferred until volumes justify it; the data model keeps `cell_id` so it can be added later.
- **Later (v2+):** put a **mega on-sale on a dedicated cell** with its own Redis primaries and Front API pool. Queue-it runs "high-risk queues on dedicated hardware" (CONFIRMED-DOC).
- **Routing:**
  - path-based, `queue.tazkarti.com/c/{cell}/…`, embedded in the queue URL by the connector from the config; or
  - host-based, `c1.queue.tazkarti.com`.

  Host-based routing matches Queue-it's per-customer subdomains and gives cleaner DNS-level failover.
- **Blast radius:** a bot storm or Redis saturation in cell B cannot affect rooms in cell A.

### 1.2 Site and DR (rev 3)
- **Primary site:** Tazkarti's **on-premises Huawei data centre in Egypt**, on Kubernetes (D2). Latency to Egyptian users is good; Cloudflare's PoPs absorb the polling and static load (D3).
- **Failure domains:** the cloud "AZ" concept maps to **independent racks / halls / power feeds** inside the DC. Their number is still being checked (D16). Valkey Sentinel and PostgreSQL need three independent voters; with only two domains a third witness must live elsewhere.
- **Elasticity:** on-prem capacity does not autoscale beyond installed nodes. HPA still scales pods, but only inside a **dedicated, pre-provisioned data-plane node pool** sized from the expected peak (doc 20 §3.4) plus 50 % headroom (D18).
- **Multi-site active-active is NOT proposed.**
  - A waiting room is inherently a single ordered sequence per room.
  - Cross-site coordination adds latency and complexity. Queue-it itself appears to keep each room in one home region (INFERRED).
- **DR site: not decided (D15).** v1 ships single-site but **DR-ready**: everything below works as soon as a second site exists. Until then, a full DC outage means rooms fail closed behind a static Cloudflare page, and visitors keep their signed tickets (browser storage / app secure storage) so their places survive recovery.
- **DR procedure (once a DR site exists):** warm standby. On a site loss:
  1. Fail DNS over to the DR cell.
  2. Rooms restart from the PostgreSQL checkpoint (≤ 1 s old), which includes θ, `seqHWM`, `cohortN` and the admitted counters.
     - `seq` starts at `seqHWM + margin`, so new FIFO arrivals can **never** receive a key at or below the restored θ (review finding #4).
     - Rooms come back **paused**, and the operator resumes them.
  3. Visitors keep their **signed tickets**, so the DR cell rebuilds items lazily when tickets are presented.
     - Outcomes (redeemed, cancelled, completed, blocked) come from the PostgreSQL outbox, so they are not revived.
     - The cohort set is rebuilt lazily from tickets. θ is then computed from the checkpointed `admittedCohort` and the statistical estimate until the set is complete (doc 40 §1.3 Option B semantics).
  4. Anonymous dedupe is lost for the failover window, so there is a small double-enqueue window.
- Targets proposed:
  - **Room control state:** RPO ≤ 1 s (PostgreSQL checkpoint).
  - **Outcomes:** RPO ≤ 2 s (outbox lag).
  - **Waiting visitors:** recoverable from their tickets; no RPO in the usual sense.
  - **RTO:** ≤ 30 s for a failure-domain loss (Sentinel failover, target to be proven in game days); ≤ 15 min for a site loss **once D15 provides a DR site**. Without a DR site, a full DC outage has no RTO commitment.

### 1.3 On-prem platform components (rev 3)

| Need | Cloud design (rev 2) | On-prem choice (rev 3) | Notes |
|---|---|---|---|
| Room Redis | Managed Multi-AZ primaries | **Valkey (or Redis OSS) + Sentinel on Kubernetes**, via an operator; one primary + one replica per room instance (**two replicas for on-sale and mega-room instances**, wave 4 drill finding #83), in different failure domains; 3 Sentinels per pool | Dedicated nodes, no CPU limits (avoid throttling), `min-replicas-to-write 1`; AOF `everysec` on replicas only; anti-affinity by rack |
| PostgreSQL | Managed HA | **Patroni or CloudNativePG**: primary + synchronous standby + optional read replica | etcd/Kubernetes as the DCS; backups to object storage (WAL archiving) |
| Keys | Cloud KMS | **HashiCorp Vault** (transit), backed by an HSM if the DC has one (D18) | Ed25519 signing in the Front API with keys from Vault; rotation unchanged |
| Object storage | Cloud bucket | **S3-compatible on-prem** (MinIO or Huawei OceanStor) | Snapshot mirror, archives, PG backups |
| Edge | Generic CDN | **Cloudflare** (D3): SPA, `/state` 1 s cache, WAF, rate limits, Turnstile | Origin reachable only from Cloudflare: Cloudflare Tunnel, or IP allowlist + Authenticated Origin Pulls (D17) |
| Ingress | Cloud L7 LB | HA ingress pair (e.g. NGINX/Envoy) behind the DC's load balancers | Least-outstanding-requests |
| Messaging | — | Existing Tazkarti RabbitMQ cluster | Unchanged |
| Observability | — | Prometheus, Grafana, Loki/ELK, OpenTelemetry (on-prem) | Unchanged |

## 2. Scaling strategy

| Tier | Scaling | Pre-scale for scheduled on-sale |
|---|---|---|
| CDN | Elastic | Warm the cache: prefetch the SPA; `/state` warms itself |
| Front API | HPA on CPU + RPS **within the pre-provisioned node pool** (on-prem); `minReplicas` raised from schedule | Yes: T−30 min to a computed replica count (doc 20 §3.4); scale-in delayed until T+60 min |
| Controller | 3 replicas; rooms spread by lease | Not needed (light) |
| Redis | One Valkey primary + replica per room instance (Sentinel) | A dedicated primary for mega events on reserved nodes, deployed and failover-tested the day before |
| PostgreSQL | Vertical + read replica | Not on the hot path |
| Ingester | Consumer group, horizontal | Lag is tolerated (asynchronous) |

**Bottleneck analysis:**

| Bottleneck | Mitigation |
|---|---|
| One Redis primary per room (~25–40k enqueue/s) | Pre-queue smoothing with Retry-After (no fairness cost); room state served from the Front API's in-memory copy, not Redis; stateless pre-queue ticket option (doc 40 §1.3) if ever needed |
| Front API CPU (signatures, JSON) | Ed25519 sign ~30–60 µs; horizontal; Go fallback (ADR-0004) |
| Polling | CDN-cached `/state` (ADR-0006) |
| PoW verification | One hash; trivial |
| Connection churn at T0 | HTTP keep-alive at the CDN; the SPA is already loaded during the pre-queue |
| Hot "thundering herd" at redeem | The **redeem token bucket** hard-caps admissions; `425 Retry-After`; clients add jitter of 0–3 s |

## 3. Load balancing
- Cloudflare → DC ingress (Tunnel or allowlisted mTLS) → Front API pods: round-robin with least-outstanding-requests. No stickiness is needed because the service is stateless.
- Controllers: room ownership comes from leases, with rendezvous hashing as the preferred owner and lease takeover after the TTL.

## 4. Failure modes & behaviour

| Failure | Effect | Behaviour |
|---|---|---|
| One Front API pod dies | In-flight requests fail | The client retries with jitter; idempotent enqueue (identity/qid) |
| Controller owner dies | θ frozen | Another replica takes the lease after ≤ 3 s. The new epoch comes from a PostgreSQL sequence. θ writes are CAS in Lua with `WAIT 1`, so a stale or rolled-back writer is fenced. |
| Redis primary failover | ~1–10 s of errors; recent unreplicated writes lost (async replication) | Front API retries. Items are rebuilt from tickets plus the PostgreSQL outbox. θ and `seq` are restored from `max(redis, PG checkpoint)` plus a margin (doc 40 §1.4). |
| A room's Redis unavailable | Cannot enqueue or redeem in that room | **Active or scheduled rooms always fail closed**: the CDN's last-good state plus a static "keep this page open" message, with no early release (Queue-it's "wait more", R4). Only dormant safety-net `try-pass` may fail open (doc 30 §4.8). |
| Control plane down | No admin changes | Running rooms are unaffected (last-known-good snapshots) |
| CDN down | The queue page cannot load | DNS failover to the origin load balancer (degraded); connectors are unaffected |
| Connector cannot fetch config | — | Uses the last-known-good config, otherwise the **baked bootstrap config** shipped in its build. Never configless. |
| Booking back end degraded | Checkout slow | Dynamic outflow reduces θ speed; operator pause |

## 4a. Lessons adopted from Queue-it's real incidents (R4 #19)

| Queue-it incident lesson | Our measure |
|---|---|
| New instances crashed while warming an in-memory bot-score cache under load | **No blocking warm-up.** Pods are ready within 5 s. Caches warm lazily and the service makes degraded decisions meanwhile. Readiness probes do not depend on warm caches. Load tests cover cold starts during a burst. |
| Recovery came from a pre-warmed parallel environment brought up off the load balancer, then a traffic cut-over | A **standby cell** (or a dedicated cell, pre-warmed) and a **DNS or path cut-over runbook**, rehearsed in game days |
| A DDoS'd segment was pointed at a "sink" partition | A **sink route**: point a cell's DNS at a static CDN "high demand" page plus WAF challenge; isolate the attacked room in its own cell |
| An iPhone launch went from 0 to 1M in about 1 s while autoscaling took 3–4 min | **Mandatory pre-scaling for scheduled on-sales.** Room creation records the expected peak, which drives the pre-scale schedule. |
| Partition-by-partition canary deploys | Deploy **cell by cell**; freeze deploys during scheduled on-sales |
| The waiting room "waits more" rather than releasing early when the back end is degraded | Default policy: never speed up admission because of errors; dynamic outflow only slows down until health recovers |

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

### 5.1 Metric names (contract, wave 4)

Prometheus text format on `/metrics` (Front API on its own port `FRONT_METRICS_PORT`, default 9101, never
exposed through the ingress; Controller on `CONTROLLER_PORT`). Labels never contain visitor data; `rid`
only for rooms that exist (unknown ids are counted under `rid="_unknown"`).

| Metric | Type | Labels | Source |
|---|---|---|---|
| `flowgate_http_requests_total` | counter | `route`, `method`, `status` | Front API |
| `flowgate_http_request_duration_seconds` | histogram (5 ms … 2.5 s) | `route` | Front API |
| `flowgate_enqueue_total` | counter | `rid`, `result` (`ok`, `existing`, `challenge_failed`, `captcha_required`, `closed`, `blocked`) | Front API |
| `flowgate_redeem_total` | counter | `rid`, `result` (`ok`, `not_yet`, `throttled`, `expired`, `invalid`) | Front API |
| `flowgate_fail_closed_total` | counter | `rid`, `reason` (`no_state`, `redis_error`, `directory_unavailable`) | Front API |
| `flowgate_redis_command_duration_seconds` | histogram | `instance`, `script` | Front API, Controller |
| `flowgate_redis_errors_total` | counter | `instance`, `script` | Front API, Controller |
| `flowgate_room_theta` | gauge | `rid` | Controller |
| `flowgate_room_waiting` | gauge | `rid` | Controller |
| `flowgate_room_outflow_target_per_min` / `_effective_per_min` | gauge | `rid` | Controller |
| `flowgate_room_noshow_ratio` | gauge | `rid` | Controller |
| `flowgate_controller_tick_lag_seconds` | gauge | `rid` | Controller |
| `flowgate_controller_leading` | gauge (0/1) | `rid` | Controller |
| `flowgate_controller_lease_changes_total` | counter | `rid` | Controller |
| `flowgate_checkpoint_failures_total` | counter | — | Controller |
| `flowgate_safetynet_active` | gauge (0/1) | `rid` | Controller (safety-net rooms only: 1 = queue active, 0 = dormant) |
| `flowgate_safetynet_inflow` | gauge | `rid` | Controller (safety-net rooms: try-pass calls over the last 60 s, the activation signal) |
| `flowgate_safetynet_transitions_total` | counter | `rid`, `to` (`active`, `dormant`) | Controller |
| `flowgate_try_pass_total` | counter | `rid`, `decision` (`pass`, `queue`) | Front API |
| `flowgate_shed_total` | counter | `instance`, `route` (`enqueue`, `redeem`, `ticket_status`, `consume`) | Front API (data-plane script calls refused with 429 `TOO_MANY_REQUESTS` above `FRONT_REDIS_MAX_INFLIGHT`) |
| `flowgate_identity_total` | counter | `source` (`jwt`, `handoff`, `none`, `invalid`) | Front API (wave 7; enqueue in rooms with `identityPolicy` ≠ `none`: how the visitor was identified. `invalid` = a bearer JWT or `x-flowgate-identity` hand-off was presented but did not verify; a sustained rise means connector key drift, clock skew or abuse) |
| `flowgate_events_consumed_total` | counter | `type` (`tazkarti.order.completed`, `tazkarti.checkout.health`, `tazkarti.event.soldout`), `result` (`ok`, `duplicate`, `no_room`, `invalid`, `retry`, `dead`) | Event Bridge (`EVENT_BRIDGE_PORT`, default 9102) |
| `flowgate_outbox_published_total` | counter | — | Event Bridge (rows relayed from `event_outbox` to exchange `flowgate`) |
| `flowgate_outbox_lag_seconds` | gauge | — | Event Bridge (age of the oldest unsent `event_outbox` row; 0 when empty) |
| `flowgate_outbox_errors_total` | counter | — | Event Bridge (failed relay attempts: broker or PostgreSQL errors) |
| `flowgate_dynamic_outflow_per_min` | gauge | `rid` | Controller (wave 6; rooms with `dynamicOutflow` only: the effective AIMD outflow, also what `/state` reports as `rateTargetPerMin` and `flowgate_room_outflow_target_per_min`) |
| `flowgate_dynamic_outflow_stale` | gauge (0/1) | `rid` | Controller (wave 6; rooms with `dynamicOutflow` only: 1 while `backend_health` is missing or older than `staleAfterSec`, AIMD holds) |

Alerts (PrometheusRule in the Helm chart) implement the SLOs above: tick lag > 3 s for 30 s; effective
outflow off target by > 15 % for 2 min; enqueue p99 > 300 ms for 5 min; any `flowgate_fail_closed_total`
increase on an active room; `flowgate_outbox_lag_seconds` > 60 s for 2 min; any `dead`/`invalid` consumed event; Redis error rate > 1 %; Valkey memory > 70 % (from the Valkey exporter).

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
