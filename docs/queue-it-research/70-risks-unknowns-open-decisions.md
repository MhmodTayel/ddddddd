# 70 — Risks, Unknowns & Open Decisions

## 1. Decisions needed from you (🔶)

| # | Question | Why it matters | My default if you have no preference |
|---|---|---|---|
| D1 | **Scale targets:** peak concurrent waiters, the largest on-sale so far (visitors, minutes to sell out), and checkout capacity (orders/min) | Sizes everything (doc 20) | 2M waiters, 50k/s enqueue burst, outflow 3–20k/min |
| D2 | **Hosting:** which cloud or data centre, which region, and whether Kubernetes is used | Redis managed offering, DR, latency to Egypt | Kubernetes in the cloud region nearest Cairo |
| D3 | **CDN/edge** in use today (Cloudflare, CloudFront, Akamai, none) | ADR-0006 (state caching), ADR-0008 (edge connector), Turnstile | Cloudflare |
| D4 | **Interception point** for v1: app middleware, gateway, or edge | ADR-0008 | Fastify/NestJS middleware on the booking flows |
| D5 | **Data-plane runtime:** Fastify with a benchmark gate, or Go from day one | ADR-0004 | Fastify with the gate |
| D6 | **Identity policy:** require login to queue for hot rooms? Are accounts KYC'd? | ADR-0014, strongest anti-bot lever | Optional by default, required for "hot" rooms |
| D7 | **Tenancy:** Tazkarti-only, or a future SaaS product | ADR-0012 | Tazkarti-only, SaaS-ready data model |
| D8 | **Analytics store:** ClickHouse now, or PostgreSQL aggregates first | ADR-0011 | PostgreSQL aggregates in the MVP, ClickHouse in phase 3 |
| D9 | **Fail policy defaults:** open (availability) vs closed (strictness) on on-sale routes | Determines behaviour during an outage | Closed for scheduled on-sales, open for safety-net |
| D10 | **Show position during pre-queue?** Queue-it does not | UX | Do not show it; show "you're in, order decided at T0" |
| D11 | **Queue domain:** `queue.tazkarti.com` or a path on the main domain | Cookies, CDN, CSP | `queue.tazkarti.com` |
| D12 | **Mobile apps:** do native Tazkarti apps exist, and are their APIs protected? | Mobile SDK scope | API header protocol plus a WebView queue |
| D13 | **Notifications:** SMS or push "your turn", using Tazkarti's existing notification service? | Phase 3 scope | Push or SMS through the existing service |
| D14 | **CAPTCHA provider** | Privacy, availability in Egypt | Turnstile |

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
- **Strict exactly-once admission accounting (e.g. regulatory):** synchronous replication (MemoryDB or a Raft-backed store) for the room slot.
