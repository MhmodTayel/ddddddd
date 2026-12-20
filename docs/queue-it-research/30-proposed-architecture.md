# 30 — Proposed Architecture: Tazkarti Virtual Waiting Room ("TWR")

> **Status: PROPOSED, NOT APPROVED.** This is the first proposal for discussion. Decisions that need your input are marked **🔶 DECISION**. Each significant choice has an ADR in [adr/](adr/README.md).
> Working name: **TWR** (Tazkarti Waiting Room). Rename freely.

---

## 0. Design in one paragraph

We split the system into a **data plane** and a **control plane**.

**The data plane** sits on the hot path and is small, stateless and horizontally scaled. It has:
- connectors next to Tazkarti apps;
- a Front API;
- a Flow Controller;
- Redis.

**The control plane** handles admin and configuration and is correctness-first. It has:
- a NestJS Admin API;
- PostgreSQL;
- config publishing;
- analytics.

The design keeps Queue-it's proven principles:
- redirect-based, out of band;
- signed tokens verified locally at the connector;
- rate-based admission via a serving pointer;
- pre-queue randomization;
- cell isolation;
- fail-open connectors.

It improves on Queue-it where the evidence shows weaknesses:
1. Admission tokens use asymmetric signatures with key IDs, so the private key never leaves the issuing service and keys can be rotated.
2. The queue page compares its own signed ticket with a CDN-cached room state, so 2M pollers put almost no load on the origin.
3. Queue places can be bound to Tazkarti identities: one place per verified account.
4. Outflow can follow checkout health through closed-loop back-pressure.
5. A single connector core is shared by all adapters, with a conformance test suite.

---

## 1. Architectural requirements → design drivers

| Driver | Consequence |
|---|---|
| A 50k/s enqueue burst and 2M waiters (doc 20) | The hot path does at most one Redis round trip per request. No hot key on the per-visitor path. Polling is moved to the CDN. |
| Returning visitors must not touch the queue system | Connectors verify signatures locally (no I/O) |
| Admin outages must not stop running rooms | Separate control plane. The data plane runs on cached, versioned config snapshots. |
| Fairness (FIFO and randomized pre-queue) | Each visitor has one global sort key per room, and admission is a monotonically advancing threshold |
| Availability above strictness for normal browsing; strictness for on-sales | A fail-open or fail-closed policy per room, explicit at every failure point |
| Team skills (TypeScript/NestJS/Redis/PostgreSQL/RabbitMQ) | Reuse them where they fit. Challenge them only on the hot path (ADR-0004). |

---

## 2. High-level architecture

```mermaid
flowchart TB
  subgraph Clients
    WB[Web browser]
    MA[Mobile app]
  end

  subgraph Edge["CDN / Edge (🔶 which CDN?)"]
    CDNS["Static queue page SPA<br/>(AR/EN, themes)"]
    CDNR["Cached room state<br/>GET /v1/rooms/{id}/state<br/>TTL 1s"]
    EC["Edge connector (optional, phase 2)"]
  end

  subgraph Tazkarti["Tazkarti ecosystem (existing)"]
    GW["API gateway / NGINX / Fastify apps"]
    MC["Connector middleware<br/>(@tazkarti/twr-connector)"]
    BK["Booking / Checkout / Inventory services (NestJS)"]
    AUTH["Tazkarti Auth (JWT/JWKS)"]
    RMQ[(RabbitMQ)]
  end

  subgraph DP["TWR DATA PLANE (per region / cell)"]
    FA["Front API (stateless)<br/>enqueue · ticket · redeem · try-pass<br/>challenge · cancel"]
    FC["Flow Controller<br/>(leased single writer per room)"]
    RS[("Redis Cluster<br/>hot queue state")]
    SNAP["Config snapshot cache<br/>(in-memory, versioned)"]
  end

  subgraph CP["TWR CONTROL PLANE"]
    ADM["Admin API (NestJS) + Admin UI"]
    PG[("PostgreSQL<br/>rooms, config versions,<br/>audit, archives")]
    PUB["Config Publisher"]
    KMS["Key service (KMS/Vault)<br/>Ed25519 signing keys, JWKS"]
    ING["Analytics ingester"]
    OLAP[("ClickHouse 🔶<br/>time-series stats")]
  end

  WB --> GW --> MC
  MA --> GW
  MC -- "valid session → pass" --> BK
  MC -- "302 / 200+x-twr-redirect" --> WB
  WB --> CDNS
  WB -- "poll (CDN hit)" --> CDNR
  CDNR -- "miss ~1/s per PoP" --> FA
  WB -- "enqueue / redeem" --> FA
  MC -- "try-pass (safety-net rooms)" --> FA
  FA <--> RS
  FC <--> RS
  FA --- SNAP
  FC --- SNAP
  PUB -- "versioned snapshots + notify" --> SNAP
  PUB -- "connector config" --> MC
  ADM <--> PG
  ADM --> PUB
  KMS -- "signing key (enc.)" --> FA
  KMS -- "JWKS (public)" --> MC
  RS -- "Redis Streams events" --> ING --> OLAP
  ING --> PG
  BK -- "order.completed, event.soldout,<br/>checkout.health" --> RMQ --> ADM
  RMQ --> FC
  AUTH -- "JWKS" --> FA
```

### 2.1 Planes and boundaries

| Plane | Components | Properties |
|---|---|---|
| **Data plane** | Connector core and adapters, Front API, Flow Controller, Redis, room-state endpoint | Stateless compute; Redis is the only stateful dependency; must keep working with the control plane down; scaled for peaks |
| **Control plane** | Admin API/UI, PostgreSQL, Config Publisher, Key service, Analytics ingester, ClickHouse, RabbitMQ integration | Low volume; correctness and auditability; may be briefly unavailable without affecting running rooms |
| **Customer (Tazkarti apps)** | Connector middleware | No I/O on the hot path; config pulled from the publisher; JWKS cached |

---

## 3. Components and responsibilities

### 3.1 Connector Core (`@tazkarti/twr-connector-core`) — data plane, runs in Tazkarti apps
- **What:** a pure TypeScript library with no I/O and no framework dependencies. Input is a request abstraction plus a config snapshot plus keys. Output is a decision: `PASS`, `PASS_SET_COOKIE`, `REDIRECT_TO_QUEUE`, `AJAX_REDIRECT_HEADER`, `CANCEL`, `IGNORE`.
- **Responsibilities:**
  - trigger matching (host/path/URL/cookie/header/user agent/body; equals, contains, prefix, regex with safeguards; ANY/ALL);
  - verifying the admission token (Ed25519, `kid`, `exp`, room, optional IP/identity binding);
  - issuing and validating the session cookie (HMAC-SHA256 with a per-integration key ID; fixed or sliding);
  - the Cancel and Ignore actions;
  - the AJAX/SPA header protocol;
  - debug mode.
- **Adapters:**
  1. Fastify plugin and NestJS middleware/guard (phase 1).
  2. NGINX/OpenResty or gateway plugin (🔶 depends on the Tazkarti edge).
  3. Cloudflare Worker / CloudFront Function (phase 2, if a CDN is adopted).
- **Why:** Queue-it's ports drifted apart and picked up bugs (doc 10 §8). One core plus a **conformance test-vector suite** prevents that.
- **Config:** pulled from `GET /v1/integrations/{integrationId}/config` (ETag, 30 s poll, last-known-good kept on disk or in memory, signed snapshot). Optional push through Redis pub/sub for immediate invalidation.

### 3.2 Front API (`twr-front`) — data plane
A stateless HTTP service. Endpoints (full contracts in doc 40):

| Endpoint | Purpose |
|---|---|
| `POST /v1/rooms/{roomId}/challenge` | Issue a Proof-of-Work challenge (stateless, signed) |
| `POST /v1/rooms/{roomId}/enqueue` | Verify the challenge, CAPTCHA and identity; dedupe; assign a sort key; return a **signed queue ticket** |
| `GET  /v1/rooms/{roomId}/state` | Room snapshot (phase, admission threshold, rates, counts); **CDN-cached for 1 s** |
| `GET  /v1/rooms/{roomId}/tickets/{qid}` | Exact position (rate-limited, optional; for precise "users ahead") |
| `POST /v1/rooms/{roomId}/redeem` | Exchange an eligible ticket for an **admission token** (Ed25519); enforce validity window and max redirects |
| `POST /v1/rooms/{roomId}/try-pass` | Server-to-server for safety-net rooms: count inflow, then pass with a token or tell the caller to queue |
| `POST /v1/rooms/{roomId}/tickets/{qid}/cancel` | Leave the queue, or Cancel action after purchase |
| `GET  /.well-known/twr-jwks.json` | Public keys (also served by the control plane) |

Each request does at most **one Redis round trip** (a Lua script, or a pipeline to one slot). Room configuration is read from the in-memory snapshot.

### 3.3 Flow Controller (`twr-controller`) — data plane
- **One logical writer per room**, held by a **lease** (Redis `SET NX PX` with a fencing token; ADR-0009). Many controller replicas spread rooms among themselves through consistent hashing and leases.
- **Each tick** (default **1 s**; configurable from 250 ms to 5 s):
  1. Read the room config snapshot and runtime counters.
  2. Run the phase transitions from the schedule: Idle → PreQueue → Queue (**freeze and randomize the cohort**) → PostQueue. Apply pause, resume and end.
  3. Compute the **admission budget** for this tick: `outflowPerMin/60 × Δt`, plus a bounded **no-show compensation**, limited by an optional **max-active-sessions cap**. In dynamic mode, apply an **AIMD factor** driven by checkout health (§6.4).
  4. Advance the **admission threshold** monotonically. Append `(t, threshold)` to the threshold log, which is used to enforce the validity window.
  5. Safety-net rooms: compare the inflow rate (sharded per-second counters) with the threshold; activate or deactivate.
  6. Publish the room state (Redis key plus pub/sub to Front API caches) and emit metrics.
- **Why a single writer:** admission must be monotonic and auditable. With a leased single writer there are no distributed counters to reconcile, and failover takes about one lease TTL (~3 s), during which admission just pauses briefly. That is safe.

### 3.4 Redis Cluster — data plane state
The hot state is: room runtime state, per-visitor queue items, identity dedupe keys, the pre-queue sorted set, inflow counters, the threshold log, and the event streams. Key design and slot (hash-tag) strategy are in doc 40 §1. **Persistence:** AOF everysec plus replicas. The authoritative ordering is also *carried in the signed ticket*, which makes the system robust to a small amount of Redis data loss (ADR-0003).

### 3.5 Queue page (static SPA on the CDN)
- Arabic/English with RTL, themeable, light (< 50 KB).
- Stores the signed ticket in a first-party cookie on the queue domain (`HttpOnly` is not possible because the JS needs to read it; see doc 50) **and** in localStorage, which gives redundancy as Queue-it does.
- Polls `/state` every 5–15 s with jitter (adaptive: faster near the front). When the turn comes, it calls `/redeem` and navigates to `target?twr_token=…`.
- Shows position or "users ahead" (exact or estimated; doc 40 §3.4), ETA (from the threshold rate), progress, and a notify-me option (phase 3: SMS/push through Tazkarti's notification service).

### 3.6 Admin API & UI (`twr-admin`, NestJS) — control plane
- CRUD for rooms, integrations, triggers, themes, access rules and invite lists.
- Live operations: pause, resume, end, change outflow, set dynamic mode, emergency "admit all" or "block all".
- RBAC (operator, admin, viewer); **audit log** for every change; integration with Tazkarti SSO.
- Publishes **versioned, immutable config snapshots** through the Config Publisher.
- Consumes domain events from RabbitMQ: `event.soldout` ends the room (if the policy says so); `order.completed` triggers a ticket cancel (frees the session); `checkout.health` feeds the controller.

### 3.7 Config Publisher — control plane
- Builds snapshots: `RoomConfigSnapshot` for the data plane and `IntegrationConfigSnapshot` for connectors. Both are versioned, content-hashed and **Ed25519-signed**.
- Stores them in PostgreSQL. Writes the current pointer to Redis and to object storage or CDN (for connectors). Notifies through Redis pub/sub.
- The data plane keeps the **last-known-good snapshot**. A control-plane outage changes nothing for running rooms.

### 3.8 Key service
- Ed25519 signing keys for admission tokens, tickets and snapshots, each with a `kid`. Keys are stored in KMS or Vault and fetched encrypted by the Front API at boot. Rotation is overlapping: publish the new public key, wait one TTL, then switch signing.
- HMAC keys for connector session cookies are per integration, with a `kid`, distributed to the connector over its config channel or a secret store.

### 3.9 Analytics pipeline — control plane
- The Front API and Controller append events (enqueued, redeemed, rejected, cancelled, tick) to **Redis Streams**: sharded, capped and asynchronous. They never block on analytics.
- The ingester (Node) batches them into **ClickHouse** (🔶 alternatives in §7.6) for per-second and per-minute stats, and archives queue items to PostgreSQL after a room ends (for disputes and audit).
- Real-time dashboard numbers come straight from the controller's tick metrics (Redis) for the live view, and from ClickHouse for history.

---

## 4. Ordering, positions and admission — the core algorithm

### 4.1 One sort key per visitor per room

| Arrival | Sort key | Notes |
|---|---|---|
| During **PreQueue** | `k = random 53-bit float in [0,1)` (CSPRNG, server-side) | Order inside the cohort is uniformly random. Arriving early does not matter, so bots gain nothing from timing. |
| After **start** (Queue phase) | `k = 1 + seq`, where `seq` is a FIFO integer from a range-leased counter | Strict FIFO after start, always behind the whole cohort |

The sort key goes into the **signed ticket**, so the client knows its own key and cannot change it.

### 4.2 Admission threshold

The controller keeps a single monotonically increasing **admission threshold** `θ` per room, in the same key space. A ticket is **eligible** when `k ≤ θ`.
- **Cohort part (θ < 1):** at T0 the controller freezes the cohort ZSET (all keys). To admit the next `n` visitors it sets `θ = key at rank (admittedCount + n)` using `ZRANGE … BYINDEX`, an O(log N) lookup.
- **FIFO part (θ ≥ 1):** `θ = 1 + admittedSeq`. Pure arithmetic, no lookups.
- `θ` is published in `/state` (CDN-cached), so **every client checks its own eligibility locally**. No per-visitor polling reaches the origin.

### 4.3 Why this design (vs. Queue-it's probable per-visitor position lookup)

- **Polling:** status polling becomes a cacheable broadcast of a few hundred bytes per room per second. Load on the origin no longer grows with the number of waiters.
- **No batch shuffle at T0:** no visitor records need rewriting at T0. The randomization *is* the random key assigned at entry; T0 only freezes the set.
- **"Users ahead":**
  - FIFO tickets: exact, computed as `(k−1) − admittedSeq + cohortRemaining`.
  - Cohort tickets: estimated as `k × N − admittedCohort`. With N = 2M, the error is about ±0.1% (√N ≈ 1.4k), well within the "about 412,000 ahead" display precision. An exact rank is available from `/tickets/{qid}` (rate-limited) when needed.
- **Fairness is auditable:** the ZSET snapshot at T0 plus the threshold log fully determine admission order.

### 4.4 Redemption and validity

1. The client sees `k ≤ θ` and calls `/redeem` with its ticket.
2. The Front API verifies the ticket signature and room, then runs one Lua script on the room's slot that:
   - re-checks `k ≤ θ` against Redis;
   - finds `t_eligible` from the threshold log (the first tick where θ ≥ k) and rejects with `EXPIRED` if `now − t_eligible > queueNumberValidity`;
   - checks that the item status is not cancelled or blocked;
   - increments `redirectCount` (≤ `maxRedirectsPerQueueId`);
   - increments the room's `redeemed` counter (for no-show compensation and the concurrency cap).
3. It returns an **admission token**: Ed25519, ~250 B, carrying `kid, rid, qid, sub?(identity hash), iat, exp (short: 2–5 min to reach the target), sv (session validity), sm (fixed|sliding), rt (queue|safetynet|bypass|…), ipb?`.
4. The browser goes to `target?twr_token=…`. The connector verifies the token, strips it (302 to a clean URL), and sets the **session cookie**.

### 4.5 No-show compensation (Queue-it "old queue numbers")
- Problem: if 30% of eligible visitors never redeem, the effective outflow is only 70% of the target.
- Controller: `deficit = targetAdmittedInWindow − redeemedInWindow`. The budget is increased by `min(deficit × α, outflow × β)` with `α = 0.5`, `β = 0.5` (tunable). It is **bounded** so that a late burst of redeems cannot exceed `(1+β) × outflow`.
- It is optional per room, and off for rooms protecting fragile back ends.

### 4.6 Optional concurrency cap
- `activeSessions ≈ redeemed − cancelled − expired(sessionValidity)`. The controller does not advance θ while `activeSessions ≥ cap`.
- Use this for checkout flows where the real constraint is concurrent seat locks. It works best when the booking service sends `order.completed` or abandon events.

### 4.7 Safety-net (visible at peak)
- For a room in **safety-net mode**, the connector calls `try-pass` for visitors who have no session (server-to-server, ~1 Redis round trip; timeout 300–800 ms; 🔶 fail policy).
- The Front API increments a per-second inflow counter, sharded into 16 keys. If the room is dormant and the rate is below the threshold, it returns `PASS` with an admission token (`rt=safetynet`). Otherwise it returns `QUEUE`.
- The controller activates the room when `inflow/min > activationThreshold` and deactivates it when the queue is empty and inflow stays below `deactivationThreshold` for X minutes (hysteresis). Queue-it documents the "goes dormant when empty" behaviour; the hysteresis is our addition.

---

## 5. Core workflows (sequence diagrams)

### 5.1 First visit → queue → admission (scheduled on-sale)

```mermaid
sequenceDiagram
  autonumber
  participant B as Browser
  participant C as Connector (Tazkarti app)
  participant CDN as CDN
  participant F as Front API
  participant R as Redis
  participant FC as Flow Controller
  B->>C: GET /events/123/book
  C->>C: trigger match → Queue action (room R1); no session/token
  C-->>B: 302 https://queue.tazkarti.com/r/R1?t=<signed target ref>
  B->>CDN: GET queue page SPA (cached)
  B->>F: POST /challenge → PoW (+ Turnstile if enabled)
  B->>F: POST /enqueue {pow, captcha?, tazkartiJWT?}
  F->>R: Lua: dedupe(identity) · assign k (random if PreQueue / leased seq) · create item · XADD event
  F-->>B: ticket = Ed25519{rid,qid,k,iat,idh,…} (+cookie)
  loop every 5–15 s (jittered)
    B->>CDN: GET /rooms/R1/state (TTL 1s)
    CDN->>F: (miss ≈1/s/PoP)
    F-->>CDN: {phase, θ, outflow, N, admitted, eta params, v}
    CDN-->>B: state
    B->>B: eligible? k ≤ θ ; usersAhead, ETA (local)
  end
  FC->>R: each tick: advance θ, log (t,θ)
  B->>F: POST /redeem {ticket}
  F->>R: Lua: check θ, validity window, redirects, status → mark redeemed
  F-->>B: {redirectUrl: target?twr_token=<Ed25519 admission token>}
  B->>C: GET /events/123/book?twr_token=…
  C->>C: verify sig (cached JWKS), rid, exp, [idh vs logged-in user]
  C-->>B: 302 clean URL + Set-Cookie twr_s_R1 (HMAC, validity)
  B->>C: GET /events/123/book (cookie) → PASS to booking service
```

### 5.2 Pre-queue → T0 randomization

```mermaid
sequenceDiagram
  autonumber
  participant B as Visitors (pre-queue)
  participant F as Front API
  participant R as Redis
  participant FC as Flow Controller
  B->>F: enqueue during PreQueue
  F->>R: ZADD R1:cohort k=rand() qid ; INCR cohort count
  F-->>B: ticket{k (random), phase=pre}
  Note over B: countdown; no position shown (Queue-it parity) or "you're in the draw"
  FC->>R: T0 reached → SET R1:phase=Queue, R1:cohortFrozen=1, N=ZCARD
  FC->>R: tick: θ = ZRANGE R1:cohort (admitted+n) BYINDEX → key
  Note over F,R: arrivals after T0 get k = 1+seq (FIFO, behind cohort)
```

### 5.3 Purchase completion → Cancel (free the session)

```mermaid
sequenceDiagram
  participant BK as Booking service
  participant MQ as RabbitMQ
  participant ADM as TWR admin/integration worker
  participant F as Front API
  participant R as Redis
  BK->>MQ: order.completed {userId, eventId, twrQid?}
  MQ->>ADM: consume (idempotent by orderId)
  ADM->>F: internal cancel(qid) or (rid, identity)
  F->>R: status=completed; activeSessions--
  Note over BK: Alternatively the connector's Cancel action on the<br/>"order confirmed" URL deletes the session cookie (Queue-it parity)
```

### 5.4 Safety-net try-pass with fail-open

```mermaid
sequenceDiagram
  participant C as Connector
  participant F as Front API
  participant R as Redis
  C->>F: POST /try-pass {rid, ip, ua} (timeout 500 ms)
  alt room dormant and inflow < threshold
    F->>R: INCR inflow shard
    F-->>C: PASS + admission token (rt=safetynet)
    C->>C: set session cookie → pass
  else room active
    F-->>C: QUEUE → connector 302 to queue
  else timeout / 5xx
    C->>C: room policy: fail-open → short "timeout" session (3 min, rt=timeout)<br/>fail-closed → show static "busy" page
  end
```

### 5.5 Data flow summary

```mermaid
flowchart LR
  A[Admin change] -->|REST| ADM --> PG[(PostgreSQL)]
  ADM --> PUB[Publisher] -->|signed snapshot| RS[(Redis current ptr)]
  PUB -->|signed integration config| CONN[Connectors]
  RS -->|pub/sub notify| FA[Front API cache]
  RS --> FC[Controller]
  V[Visitors] --> FA --> RS
  FC --> RS
  RS -->|Streams| ING[Ingester] --> CH[(ClickHouse)]
  ING -->|archive after room end| PG
  DOM[Tazkarti domain events] --> MQ[(RabbitMQ)] --> ADM
```

---

## 6. Integration with the Tazkarti ecosystem

### 6.1 Where to intercept (🔶 DECISION — depends on your current edge)

| Option | Pros | Cons |
|---|---|---|
| **A. Fastify/NestJS middleware in each protected service** (connector adapter) | Easiest to start; full request context (logged-in user) | Each service must adopt it; origin still receives the first request |
| **B. Gateway/NGINX layer in front of the Tazkarti apps** | One place; protects every app; no app changes | Needs Lua/plugin work or a small Node gateway; must be HA |
| **C. CDN edge worker** (Cloudflare/CloudFront/Akamai) | Origin never sees queued traffic; best surge protection | CDN-specific adapter; vendor dependency; costs |

**Recommendation:** start with **A** for the booking flows (fastest to deliver, uses existing skills). Move to **C** (or B) for mega on-sales. The connector core is identical across all three.

### 6.2 Identity binding
- If the visitor is logged in, the Front API verifies the Tazkarti JWT (JWKS) at enqueue. The dedupe key is then `hash(userId)`: **one place per account per room**.
- The admission token carries `idh` (identity hash). The connector checks that the logged-in user on the target matches, which defeats token and cookie sharing without Queue-it's server-side "Verify Action" calls.
- 🔶 Should high-demand rooms *require* login before queueing? That is stronger anti-bot protection but changes the UX.

### 6.3 Domain events (RabbitMQ)

| Event (from Tazkarti) | TWR reaction |
|---|---|
| `event.soldout` / `event.inventory.low` | End the room or show a sold-out page; optionally lower the outflow |
| `order.completed` | Cancel the queue item and free the session (concurrency cap) |
| `checkout.health` (or Prometheus) | Input to dynamic outflow (AIMD) |
| `event.published` / `event.onsale.scheduled` | Optionally auto-create a room from a template |

TWR emits (for Tazkarti analytics and notifications): `twr.room.phase_changed`, `twr.visitor.admitted` (sampled or aggregated), `twr.room.stats.minute`.

### 6.4 Dynamic outflow (phase 3)
- The operator sets `[minOutflow, maxOutflow]` and a health SLO (e.g. checkout p95 < 800 ms, error rate < 1%).
- The controller applies AIMD: +X%/min while healthy, ×0.7 on breach, and never above max.
- This closes the loop that Queue-it (publicly) leaves to humans.

---

## 7. Technology choices & comparisons

> The question asked first is *what the component needs*. The answer is *which technology* only after that. Existing Tazkarti technologies are kept unless there is a strong reason not to.

### 7.1 Hot queue state store → **Redis Cluster** (ADR-0003)

| Option | Fit | Trade-offs |
|---|---|---|
| **Redis Cluster** (or Valkey) ✅ | Sub-ms latency; atomic Lua; sorted sets for the cohort; streams; the team knows it | In-memory, so durability needs AOF and replicas; failover can lose about 1 s of writes (mitigated by signed tickets); cluster hash-tag design matters |
| DynamoDB (Queue-it's choice) | Managed, durable, effectively unlimited scale | AWS lock-in; hot-partition limits (~1k WCU per partition) force sharding or range leasing; ~5–10 ms latency; no sorted-set primitive; cost at burst |
| PostgreSQL | Durable, transactional, known | A 50k/s single-row-counter write burst is a bad fit (hot row, WAL, vacuum); possible with heavy sharding and batching but operationally risky |
| ScyllaDB/Cassandra | Massive write throughput, durable | New operational skill set; no atomic counters with good semantics; overkill |
| FoundationDB | Strong consistency at scale | Steep operations; small community |
| Dragonfly/KeyDB | Redis-compatible, multithreaded | Less mature cluster and HA story |

### 7.2 System of record → **PostgreSQL** (existing) — no reason to change.

### 7.3 Data-plane runtime → 🔶 **TypeScript/Fastify (lean, no NestJS) with a benchmark gate; Go as the alternative** (ADR-0004)

| Option | Pros | Cons |
|---|---|---|
| **Node.js + Fastify (plain)** ✅ (proposed) | Team skills; shares the connector core and types; Fastify is among the fastest Node frameworks | Single-threaded per process; GC pauses; ~2–3× less throughput per core than Go for crypto plus I/O; needs cluster mode or many pods |
| NestJS on Fastify | Consistency with the control plane | DI and decorator overhead on the hottest path; little benefit for ~8 endpoints |
| **Go** | Excellent per-core throughput, low tail latency, small memory, simple concurrency | New language for the team; the connector core still needs TypeScript for Node apps and edge, so two implementations plus conformance tests |
| Rust | Best performance | Steep learning curve; slower development |
| .NET (Queue-it's choice) | Proven by Queue-it | Not in Tazkarti's stack |

**Proposal:** build the Front API in **Fastify** first. Its surface is small (about 8 endpoints, all thin over Redis Lua). The Phase 0 benchmark gate is: p99 < 50 ms at 50k enqueue/s on ≤ 40 vCPU. If it fails, rewrite only the Front API in Go (about 2 weeks of work) — the Lua scripts, contracts and tests carry over.

### 7.4 Control plane → **NestJS + PostgreSQL** (existing). A good fit: CRUD, RBAC, validation, RabbitMQ integration.

### 7.5 Messaging (ADR-0013)

| Need | Choice | Why |
|---|---|---|
| Hot-path analytics events | **Redis Streams** (already in the data plane) | No new dependency on the hot path; capped; asynchronous |
| Domain integration with Tazkarti | **RabbitMQ** (existing) | Already the integration bus; durable, routing |
| Scheduled/background jobs (reports, notifications, archive) | **BullMQ** (existing) | Fine for non-real-time jobs |
| Room phase transitions and admission ticks | **Flow Controller** (not BullMQ) | Needs 1 s precision and single-writer semantics; BullMQ delays are not a precise clock |
| Alternatives considered | Kafka/Redpanda, NATS JetStream | Kafka would be better for high-volume analytics replay but adds a new cluster; revisit if analytics volume grows |

### 7.6 Analytics store → 🔶 **ClickHouse** (ADR-0011)

| Option | Pros | Cons |
|---|---|---|
| **ClickHouse** ✅ | Ingests millions of rows/s; fast aggregations; cheap storage | New component to operate (or ClickHouse Cloud) |
| TimescaleDB | It's PostgreSQL; known | Lower ingest at peak; heavier tuning |
| PostgreSQL only (pre-aggregated per minute) | No new component | Loses per-event detail; fine for an MVP |
| OpenSearch (Queue-it's choice) | Search plus dashboards | Expensive to run; weaker for numeric OLAP |

**MVP fallback:** the controller writes per-second and per-minute aggregates to PostgreSQL. Add ClickHouse when per-visitor analytics are needed.

### 7.7 Token format → **Ed25519-signed compact tokens (JWS/EdDSA)** (ADR-0005)

| Option | Pros | Cons |
|---|---|---|
| HMAC-SHA256 shared secret (Queue-it) | Fast, simple | Every connector holds a key that can *forge* admissions; rotation is hard without `kid` |
| **Ed25519 (EdDSA JWS) with `kid`** ✅ | Connectors hold only public keys; easy rotation; standard libraries (`jose`); verify cost ~50–100 µs | Slightly larger tokens; sign cost on the Front API (~30–60 µs, negligible) |
| RS256 JWT (AWS VWR) | Ubiquitous | Larger and slower than Ed25519 |
| PASETO v4.public | Safer by design (no alg confusion) | Smaller ecosystem |

The connector *session cookie* stays HMAC: the connector must mint and extend it locally, so it needs a symmetric key, but one scoped per integration and with a `kid`.

### 7.8 Status delivery → **HTTP polling of a CDN-cached room state** (ADR-0006)

| Option | Pros | Cons |
|---|---|---|
| **CDN-cached polling** ✅ | Origin load independent of waiters; trivially scalable; works on poor mobile networks | Up to 1 s staleness plus the poll interval (acceptable) |
| WebSockets / SSE | Push, instant | 2M long-lived connections = a large stateful fleet; reconnect storms; poor fit for the burst |
| Per-visitor polling to origin (Queue-it probable) | Exact per-user info | 133k req/s to the origin at 2M waiters |

### 7.9 CDN / edge → 🔶 **depends on the current Tazkarti setup** (ADR-0006/0008)
Cloudflare offers Workers, Turnstile, cheap egress and strong DDoS protection. CloudFront fits if Tazkarti is on AWS. Akamai is enterprise-grade and expensive. A CDN is **strongly recommended** for the queue page and state endpoint even if connectors run in the apps.

### 7.10 Bot defence (ADR-0014)
Layered:
1. CDN/WAF rate limits and reputation.
2. **In-house PoW** (adaptive difficulty) before enqueue.
3. **Cloudflare Turnstile** (privacy-friendly; 🔶 vs reCAPTCHA/hCaptcha) for high-risk rooms.
4. **Identity binding** (one place per account), the strongest layer.
5. IP/ASN/user-agent access rules.
6. Abuse analytics (many tickets per IP or ASN; fast re-entries).

### 7.11 Runtime platform → 🔶 **Kubernetes** (if Tazkarti already runs it) with HPA plus **scheduled pre-scaling**; Redis via a managed service (ElastiCache/MemoryDB/Redis Enterprise) or an operator. Details in doc 60.

---

## 8. What we deliberately do differently from Queue-it (and why)

| Area | Queue-it (evidence) | TWR | Reason |
|---|---|---|---|
| Token crypto | Shared HMAC secret, no `kid`, non-constant-time compare (CONFIRMED-CODE) | Ed25519 + `kid`, constant-time, short `exp` | Least privilege; rotation |
| Status polling | Per-visitor status calls (THIRD-PARTY observation) | Broadcast threshold via CDN; client-side eligibility | Origin load independent of waiters |
| Pre-queue shuffle | Batch randomization at T0 (INFERRED) | Random key at entry; freeze at T0 | No T0 batch job; O(1) per visitor |
| Anti-sharing | Server-side "Verify Action" (fails closed) | Identity hash in the token, checked locally by the connector | No extra hot-path calls |
| Outflow | Manual or API (public docs) | Manual + dynamic AIMD from checkout health | Back-pressure from the real bottleneck |
| Store | DynamoDB | Redis (hot) + PostgreSQL (durable) | Team skills, latency, sorted sets, no lock-in |
| Connectors | Many divergent ports | One core plus adapters plus conformance vectors | Avoid drift and bugs |
