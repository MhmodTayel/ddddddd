# 70 — Risks, Unknowns & Open Decisions

## 1. Decisions (rev 3: answered by you on 2026-12-20)

### 1.1 Decided

| # | Question | Your decision | Effect on the design |
|---|---|---|---|
| D1 | Scale target | **Up to 2M waiters in one room** | Design point unchanged (doc 20): 2M waiters, ~50k/s enqueue burst, outflow 3–20k/min |
| D2 | Hosting | **Kubernetes, on-premises, Huawei data centre in Egypt** | No managed cloud services: Redis, PostgreSQL, KMS and object storage are self-run (ADR-0015). No elastic autoscaling beyond installed capacity, so peak capacity must be pre-provisioned |
| D3 | CDN today | **None today → add Cloudflare** (your follow-up answer) | Cloudflare in front of `queue.tazkarti.com` for the SPA, the 1 s `/state` cache, WAF, rate limits and Turnstile; the origin stays in the Huawei DC (ADR-0006, ADR-0015) |
| D4 | Interception point | **App middleware** (Fastify/NestJS plugin on the booking flows) | ADR-0008: the middleware adapter is the only v1 adapter |
| D5 | Data-plane runtime | **Fastify + benchmark gate** (Go fallback) | ADR-0004 unchanged |
| D6 | Identity | **Login optional by default, required for hot rooms** | ADR-0014 unchanged |
| D7 | Tenancy | **Tazkarti-only, SaaS-ready data model** | ADR-0012 unchanged |
| D8 | Analytics | **PostgreSQL aggregates first**, ClickHouse later if needed | ADR-0011 unchanged |
| D9 | Fail policy | **Closed for scheduled on-sales, open only for idle safety-net rooms** | doc 30 §4.8 unchanged |
| D10 | Pre-queue position | **Not shown**; "you're in, your place is drawn at the start" | doc 30 §4 unchanged |
| D11 | Queue domain | **`queue.tazkarti.com`** | Unchanged |
| D12 | Mobile | **Native apps are in development; they will get native queue screens** (no WebView) | New ADR-0016: native mobile queue protocol over the same Front API |
| D13 | Notifications | **Push/SMS through the existing Tazkarti service, phase 3** | Unchanged |
| D14 | CAPTCHA | **Cloudflare Turnstile** (risk-based only) | Unchanged |
| D-R | Redis on-prem | **Valkey/Redis + Sentinel on Kubernetes** | ADR-0003 rev 3 and ADR-0015 |

### 1.2 Still open (🔶): new questions raised by the on-prem decision

| # | Question | Why it matters | My default until you decide |
|---|---|---|---|
| D15 | **DR site** (you answered "not decided yet") | Region-level RTO; where the PostgreSQL async replica lives | Design stays DR-ready (checkpoint + ticket rebuild, doc 60 §1.2) but v1 ships **single-site** with a documented RTO for a full DC outage |
| D16 | **Failure domains inside the Huawei DC** (racks / halls / power feeds; you will check) | Sentinel and PostgreSQL quorum need 3 independent failure domains; replicas must not share one | Assume **3 racks on separate power feeds** as "zones"; with only 2, put a third Sentinel / quorum witness in another building or site |
| D17 | **Cloudflare plan and origin connection** | A 1 s edge TTL for `/state` and advanced rate limiting depend on the plan tier (to verify with Cloudflare; my recollection is Business/Enterprise for TTLs under 1 h); the origin must accept traffic only from Cloudflare | Enterprise trial during spike 2; origin via **Cloudflare Tunnel** or IP allowlist + Authenticated Origin Pulls (mTLS) |
| D18 | **On-prem capacity and platform services** | No elastic scale: node headroom for 2M-waiter events, DC uplink bandwidth for the enqueue burst (estimate ≤ 1 Gbps at the origin, to be measured), and whether the DC has an HSM/KMS and S3-compatible object storage | Dedicated node pool sized for the peak + 50%; Vault (with HSM if available) for keys; MinIO or Huawei OceanStor (S3) for snapshot mirrors and archives |
| D19 | **Mobile abuse controls** | Memory-hard PoW is costly on low-end phones; native apps can prove they are genuine | App attestation (Google Play Integrity, Apple App Attest) plus login for hot rooms; lighter PoW for attested apps |

## 2. Architectural risks

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| A Redis failover during the enqueue burst loses recent writes (asynchronous replication) | M | L–M | Deterministic `qid` and `k`; rebuild from tickets plus the PostgreSQL outbox; `WAIT 1` on control writes; checkpoint plus `seq` margin; failover tested in Spike 4 |
| Per-room ceiling of one Redis primary (~25–40k enqueue/s) is below the 50k/s target | M | M | Pre-queue smoothing with Retry-After (no fairness cost); confirm real peaks (D1); stateless pre-queue ticket option |
| Commit-reveal adds complexity to the SPA (decrypting `k`) | L | L | Small, well-tested crypto helper (WebCrypto AES-GCM) |
| Node.js tail latency under burst | M | M | Benchmark gate; Go fallback (ADR-0004) |
| The CDN caches `/state` incorrectly (too long or per-user variance) | L | H | Single cache key per room; `max-age=1`; signed state with version; tests |
| Clock skew between controller and Front API nodes affects the validity window | L | M | Controller timestamps are used everywhere (thetalog); NTP; tolerance margins |
| Bots with valid Tazkarti accounts (account farms) | H | H | Account-creation hardening (outside TWR); PoW and CAPTCHA; analytics; per-identity limits |
| Over-admission | L | M | The redeem token bucket hard-caps admissions regardless of θ or compensation |
| Connector coverage gaps (an unprotected route lets visitors skip the queue) | M | H | Route-coverage test in CI; deny-by-default trigger on booking paths |
| Operational complexity (new controller, cells) | M | M | Runbooks, game days, phased rollout behind a feature flag |
| Legal/privacy (cookies, IP hashing) | L | M | Legal review; data minimisation |
| **(rev 3)** On-prem capacity cannot burst: an on-sale bigger than the installed capacity cannot be absorbed by autoscaling | M | H | Pre-provisioned dedicated node pool; room creation records the expected peak and blocks scheduling above tested capacity; the pre-queue + Retry-After smooths the T0 burst; Cloudflare absorbs polling (D18) |
| **(rev 3)** Self-run Valkey/Sentinel and PostgreSQL HA add operational load (no managed failover) | M | M | Kubernetes operators, failover game days before every major on-sale, runbooks, dedicated on-call |
| **(rev 3)** Sentinel split-brain or failover without 3 independent failure domains | M | H | D16; `min-replicas-to-write 1`; fencing epoch from PostgreSQL (ADR-0009) already rejects a stale primary's θ writes |
| **(rev 3)** Single site: a full DC outage stops all queues | L | H | D15; rooms fail closed with Cloudflare serving a static "high demand" page; signed tickets survive in the browser/app so visitors keep their place after recovery |
| **(rev 3)** Mobile apps still in development, so the native queue may not be ready for the first on-sales | M | M | v1 can protect mobile APIs with the header protocol and a "please wait" fallback; ADR-0016 gives the app teams a contract early |

## 3. Unknowns about Queue-it (research gaps)

See doc 10 §9 and [research/04](research/04-primary-source-transcripts.md).

**Resolved by R4:**
- the flow-manager mechanism;
- the polling interval;
- the regions;
- the API spec;
- the incident;
- configuration DR.

**Still open:**
- the DynamoDB schema;
- how numbers are generated;
- the exact safety-net formula;
- whether automatic outflow exists;
- queue-state DR.

None of these block our design: in each area we chose a mechanism on its own merits.

## 4. What would change the design
- **Waiters far above 10M, or multi-country active-active:** cell per room with hierarchical aggregation (Cloudflare-style), and Go or Rust on the data plane.
- **No CDN available:** per-visitor polling to origin (about 133k rps). Budget about 3× more data-plane compute and consider SSE.
- **Strict exactly-once admission accounting (e.g. regulatory):** synchronous replication (a Raft-backed store, e.g. etcd-style consensus, or Redis/Valkey with synchronous `WAIT` on every write) for the room slot.
