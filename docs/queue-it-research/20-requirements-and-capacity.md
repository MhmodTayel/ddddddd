# 20 — Requirements & Capacity Model

> The numbers marked **[ASSUMPTION]** are placeholders until you confirm them (see [70 – open decisions](70-risks-unknowns-open-decisions.md)). The whole design is sized from this page, so please challenge it first.

## 1. Functional requirements

### 1.1 Must have (parity with Queue-it's core)

| ID | Requirement | Queue-it equivalent |
|---|---|---|
| F1 | Create and configure waiting rooms (events) with schedule (pre-queue start, start, end), target URL(s), outflow, session validity, queue-number validity, max redirects per queue ID, theme and language | Event config (R2 §2.1) |
| F2 | Room lifecycle: Idle → PreQueue → Queue → PostQueue, plus Pause/Resume/End and per-state policies (show page, pass through, redirect) | §3.1 of doc 10 |
| F3 | Activation modes: **Always-on** (scheduled on-sale) and **Safety-net** (dormant until inflow exceeds a threshold, then FIFO) | Always Visible / Visible at Peak |
| F4 | **Pre-queue randomization** at start time; FIFO for anyone who arrives after the start | Raffle-style pre-queue |
| F5 | Rate-based admission (visitors per minute), changeable live; **optional concurrency cap** (max active sessions) | Max outflow |
| F6 | Stable position across refresh, browser restart, device sleep and reconnect; optional transfer of the place to another device via a link | Queue ID link |
| F7 | Queue page showing position or "users ahead" (with a cap), ETA, progress and last update; turn notification (in-page; email/SMS/push later) | Queue page |
| F8 | Signed admission token handed back to the target; local verification by a connector; session cookie (fixed or sliding) | queueittoken + QueueITAccepted cookie |
| F9 | Connector actions: **Queue**, **Cancel** (end the session after purchase), **Ignore**; trigger matching on URL/host/path, cookie, header, user agent, body | Integration rules |
| F10 | SPA, AJAX and mobile support: a 200 response with a redirect header instead of a 302; a mobile enqueue API | `x-queueit-redirect` / mobile SDK |
| F11 | Queue-number validity window, max redirects per queue ID, and reclaiming no-show capacity | Old queue numbers |
| F12 | Bot and abuse controls: Proof-of-Work, CAPTCHA/Turnstile, IP/ASN/user-agent access rules, **one place per identity** (enqueue key), invite-only rooms (signed enqueue tokens), IP binding (optional), anti-cookie-sharing | Bots & Abuse suite |
| F13 | Management API plus admin UI (RBAC, audit log); integration-config publishing with versioning and rollback | GO + api2 |
| F14 | Real-time and historical statistics: inflow, outflow, unique outflow, queue size, expected vs actual wait, no-shows, rejected visitors | Statistics API |
| F15 | Multiple concurrent rooms; one visitor may be in several rooms; double-queue exemption across linked rooms | Double Queue Exemption |

### 1.2 Tazkarti-specific (to confirm)

| ID | Requirement |
|---|---|
| T1 | **Identity-bound queueing**: a logged-in Tazkarti account (and optionally a verified ID / Fan ID) gets at most one place per room. This is the strongest available anti-bot measure if accounts are KYC'd. [ASSUMPTION: Tazkarti accounts are identity-verified for some events] |
| T2 | Inventory-aware lifecycle: when the ticketing domain reports an event as sold out, the room ends automatically (or switches to a "sold out" page). |
| T3 | Admission tied to checkout capacity: outflow is derived from booking/checkout service health (automatic back-pressure), with operator override. |
| T4 | Purchase completion triggers the Cancel action (frees the session) through a domain event from the booking service. |
| T5 | Arabic and English queue pages, RTL support, mobile-first. |
| T6 | Native mobile apps (if Tazkarti has them) protected through the API/AJAX pattern. |

### 1.3 Explicitly out of scope for v1 (proposed)

Multi-tenant SaaS for external customers, an AI theme generator, the full analytics explorer, and a marketplace of edge connectors for every CDN. See [ADR-0012](adr/ADR-0012-cells-and-tenancy.md) for why the design stays SaaS-ready without building SaaS features now.

## 2. Non-functional requirements

| ID | Requirement | Target [ASSUMPTION] |
|---|---|---|
| N1 | Peak concurrent waiting visitors (all rooms) | **2,000,000** at design point; tested to 5M |
| N2 | Enqueue burst (first contact) | **50,000/s** sustained for 60 s; 100k/s spike |
| N3 | Connector check latency (returning visitor) | p99 < 2 ms added (local, no I/O) |
| N4 | Enqueue API latency | p99 < 150 ms at the burst |
| N5 | Admission accuracy | Actual outflow within ±5% of target per minute; never more than 10% over target in any 10 s window |
| N6 | Fairness | Strict FIFO after start; uniformly random order for the pre-queue cohort; no position loss on reconnect |
| N7 | Availability (data plane) | 99.95% monthly; no single-AZ failure causes outage; configurable fail-open/fail-closed per room |
| N8 | Durability of positions | A Redis primary failure must not reorder or drop admitted positions; at most a few seconds of *pending* enqueues may need re-entry (see ADR-0003) |
| N9 | Control-plane isolation | An admin/API outage must not affect running rooms |
| N10 | Security | Tokens cannot be forged; replay limited to the session window; per-identity limits enforced server-side |
| N11 | Observability | Per-room metrics at 1 s resolution in real time; 13 months of history |
| N12 | Cost | Idle cost low; scale-up pre-provisioned for scheduled on-sales |

## 3. Capacity model

### 3.1 Traffic shape of a mega on-sale (example: a top-tier football match or concert)

```
visitors
  │        ┌─ T0 (sale start): pre-queue cohort randomized
  │   pre  │█
  │  queue │██▇▆▅▄▃▂▁▁▁▁▁▁▁   ← arrivals decay after T0
  │ ▁▂▃▅▆▇█│███
  └────────┴──────────────────────────► time
           outflow ───────────────────  (flat, e.g. 6,000/min)
```

### 3.2 Load per path at the design point (2M waiting)

| Path | Formula | Load | Where it lands |
|---|---|---|---|
| Returning-visitor validation | every protected request after admission | ≈ admitted users × request rate | **Connector, CPU only (signature check)**: no data-plane load |
| Enqueue | arrivals | 50k/s burst | Data-plane API → Redis |
| Status polling (naive) | 2M ÷ 15 s | **133k req/s** | Would land on the data plane |
| Status polling (**our design**: CDN-cached room state, client-side comparison) | rooms × 1 req/s per CDN PoP | **~ tens of req/s to origin**; 133k req/s served by CDN | CDN ([ADR-0006](adr/ADR-0006-cdn-cacheable-status-polling.md)) |
| Redeem (exchange position ticket for admission token) | outflow × (1 + retry factor) | e.g. 6,000/min ≈ 100/s (×3 worst case) | Data-plane API → Redis |
| Flow controller ticks | rooms × 1/s | negligible | Redis |
| Analytics events | enqueue + redeem + polls sampled | ~60k events/s peak | Stream → OLAP, asynchronous |

**Key insight.** With CDN-cached status, the data plane's peak load is dominated by the **enqueue burst**, not by polling. This sets the Redis sizing (doc 60 §2).

### 3.3 Redis sizing sketch (to be validated by load test)

- Per visitor state: about 200–300 bytes (queue item hash, identity dedupe key, position). 2M visitors ≈ **0.6 GB**, plus overhead, so roughly 2 GB. Memory is not the constraint.
- Throughput: an enqueue is a Lua script of about 3–5 commands. A single Redis shard does ~80–150k simple ops/s, so about 25–40k enqueues/s per shard. The 50k/s target therefore needs **≥3 primary shards** with the hot room counter **off** the per-visitor path (range leasing, [ADR-0003](adr/ADR-0003-hot-state-redis-durable-postgres.md)).
- Recommendation: Redis Cluster with 3–6 primaries and one replica each, AOF `everysec`, deployed across 3 AZs.

### 3.4 Data-plane API sizing sketch

- Node.js/Fastify handling enqueue (signature + one Redis round trip) at 3–6k req/s per vCPU [ASSUMPTION, to benchmark] means **~10–20 vCPU** for 50k/s, plus 2× headroom.
- Go handling the same would need roughly 0.4–0.6× those vCPUs. This is the main input to [ADR-0004](adr/ADR-0004-data-plane-runtime.md).
