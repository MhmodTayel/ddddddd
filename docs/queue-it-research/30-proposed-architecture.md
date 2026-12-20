# 30 — Proposed Architecture: Tazkarti Virtual Waiting Room ("FlowGate")

> **Revision 3.** Revision 2 included the fixes from the independent architecture review (see [90-review-log](90-review-log.md)). Revision 3 applies your decisions D1–D14 (doc 70 §1): on-premises Huawei DC on Kubernetes, Cloudflare at the edge, self-run Valkey + Sentinel, app-middleware connector, and native mobile queue screens (ADR-0015, ADR-0016).
>
> **Status: PROPOSED, NOT APPROVED.** This is the first proposal for discussion. Decisions that need your input are marked **🔶 DECISION**. Each significant choice has an ADR in [adr/](adr/README.md).
> Working name: **FlowGate** (FlowGate). Rename freely.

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
6. A redeem token bucket hard-caps admissions, so a jump in θ can never cause a stampede, and pre-queue draws stay encrypted until the sale starts (commit-reveal).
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
    MA["Mobile app (native queue screen)"]
  end

  subgraph Edge["Cloudflare CDN / WAF (D3)"]
    CDNS["Static queue page SPA<br/>(AR/EN, themes)"]
    CDNR["Cached room state<br/>GET /v1/rooms/{id}/state<br/>TTL 1s"]
    EC["Edge connector (optional, phase 4)"]
  end

  subgraph Tazkarti["Tazkarti ecosystem (existing)"]
    GW["API gateway / NGINX / Fastify apps"]
    MC["Connector middleware<br/>(@tazkarti/flowgate-connector)"]
    BK["Booking / Checkout / Inventory services (NestJS)"]
    AUTH["Tazkarti Auth (JWT/JWKS)"]
    RMQ[(RabbitMQ)]
  end

  subgraph DP["FlowGate DATA PLANE (per region / cell)"]
    FA["Front API (stateless)<br/>enqueue · ticket · redeem · try-pass<br/>challenge · cancel"]
    FC["Flow Controller<br/>(leased single writer per room)"]
    RS[("Valkey primaries + Sentinel (room-pinned,<br/>replica in another failure domain) — hot queue state")]
    SNAP["Config snapshot cache<br/>(in-memory, versioned)"]
  end

  subgraph CP["FlowGate CONTROL PLANE"]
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
  MC -- "302 / 200+x-flowgate-redirect" --> WB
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
  PUB -- "connector config (HTTP/ETag)" --> MC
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

### 3.1 Connector Core (`@tazkarti/flowgate-connector-core`) — data plane, runs in Tazkarti apps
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
- **Config:** pulled from `GET /v1/integrations/{integrationId}/config` (ETag, 30 s poll, last-known-good kept on disk or in memory, signed snapshot). Optional SSE notification from the publisher over HTTP. Connectors never get Redis access. A baked bootstrap config ships in each build.

### 3.2 Front API (`flowgate-front`) — data plane
A stateless HTTP service. Endpoints (full contracts in doc 40):

| Endpoint | Purpose |
|---|---|
| `POST /v1/rooms/{roomId}/challenge` | Issue a Proof-of-Work challenge: stateless, signed, bound to an IP prefix |
| `POST /v1/rooms/{roomId}/enqueue` | Verify the challenge, risk-based CAPTCHA and identity. Then, in **one atomic Lua call on the room's Redis**, check the phase, dedupe, assign the sort key `k`, and create the item. Returns a **signed queue ticket** (in pre-queue, `k` is encrypted until T0). |
| `GET  /v1/rooms/{roomId}/state` | Signed room snapshot (phase, θ, rates, counts, `pollAfterSec`, and the T0 reveal key once T0 has passed). **CDN-cached for 1 s, cache key = path only.** |
| `GET  /v1/rooms/{roomId}/tickets/{qid}` | Exact position. Rate-limited, optional. |
| `POST /v1/rooms/{roomId}/redeem` | One atomic Lua call. Checks eligibility (`k ≤ θ`, cohort membership), validity window, status, redirect limit, and takes a **redeem token** from the room's bucket (hard rate cap). Returns an **admission token** (Ed25519). |
| `POST /v1/admissions/{jti}/consume` | Connector, first use only. Single-use enforcement of an admission token (anti-sharing) at roughly the outflow rate. Optional per room. |
| `POST /v1/rooms/{roomId}/try-pass` | Server-to-server, for safety-net rooms in the dormant state |
| `POST /v1/rooms/{roomId}/tickets/{qid}/cancel` | Leave the queue, or the Cancel action after purchase |
| `GET  /.well-known/flowgate-jwks.json` | Public keys (also served by the control plane) |

- Each request makes at most **one Redis round trip**. This is possible because **all keys of a room live on the same Redis primary** (ADR-0003 rev 2): the room is pinned to a non-cluster Redis instance, so multi-key Lua scripts are legal and atomic.
- Room configuration is read from the in-memory snapshot.
- Analytics events go to a separate, best-effort Redis Stream instance (asynchronous, never awaited).

### 3.3 Flow Controller (`flowgate-controller`) — data plane
**One logical writer per room**, held by a **fenced lease** (ADR-0009):
- The lease is `SET NX PX` on the room's Redis, acknowledged by `WAIT 1`.
- The epoch comes from a PostgreSQL sequence.
- Every θ write is a Lua compare-and-set that checks the epoch.
- Many controller replicas spread rooms among themselves.

Queue-it's equivalent (R4) is a load-balanced pool of flow managers where "one of them" decides through a shared row. Our lease makes that decider explicit.

**Each tick** (default **1 s**, configurable from 250 ms to 5 s):
1. Read the config snapshot and runtime counters. Time comes from `redis.call('TIME')`, not from the node clocks.
2. Phase transitions from the schedule:
   - Idle → PreQueue → Queue. At T0 the Lua script sets `phase=queue` atomically with the freeze. From that moment the enqueue Lua can only issue FIFO keys, and the room's **reveal key** is published.
   - → PostQueue.
   - Pause, resume and end. Pause/resume is recorded so that validity windows stretch across pauses (§4.4).
3. Compute the **eligibility advance**. This is the equivalent of Queue-it's "open window", where their flow managers release the next ~10 s of consecutive numbers (R4). Inputs:
   - the base rate: `outflowPerMin/60 × Δt`;
   - plus no-show compensation (§4.5);
   - in dynamic mode, scaled by an AIMD factor from checkout health (§6.4).
4. **Refill the redeem bucket** with `outflowPerMin/60 × Δt` tokens, with a burst capacity of about 10 s. The **bucket**, not θ, is what hard-caps admissions per second.
5. Advance θ monotonically (CAS) and append `(t, θ)` to the thetalog. Checkpoint `{θ, seqHWM, cohortN, epoch}` to PostgreSQL **every 1 s** (DR floor).
6. Safety-net rooms: aggregate the per-pod inflow counts, which pods flush every second to a room hash. Then activate or deactivate, with hysteresis.
7. Publish the signed room state (Redis key plus pub/sub to Front API caches) and emit metrics.

### 3.4 Redis — data plane state (rev 2: room-pinned instances, not one big cluster)
- **Topology:**
  - A **pool of independent Valkey/Redis primaries**, each with a replica in another failure domain and **Sentinel** for failover, run on Kubernetes in the on-prem DC (rev 3, ADR-0015).
  - The control plane **assigns each room to one instance** (`room.redis_instance`).
  - Rooms are small (2M visitors ≈ 1–2 GB), so a mega on-sale gets a **dedicated instance**. Smaller rooms share.
  - Analytics streams go to a separate instance, so they never compete with admission.
- **Why not Redis Cluster** (review finding #1):
  - Enqueue and redeem must atomically touch room keys *and* visitor keys. In Redis Cluster that is a CROSSSLOT error unless everything carries the room hash tag, and that puts the room on one slot anyway.
  - Pinning gives the same per-room ceiling with simpler operations and no cross-slot traps.
- **Per-room ceiling:** one primary handles about 80–150k simple ops/s, which is about **25–40k enqueue Lua calls/s** [to be validated by the Phase 0 benchmark]. Pre-queue arrivals are not time-critical (order is random), so clients that get `429 + Retry-After` lose nothing. After T0, FIFO arrivals beyond the ceiling are shaped by the CDN or WAF and by client retries.
- **Durability:**
  - AOF everysec plus an async replica.
  - θ, the lease and checkpoint writes use `WAIT 1`.
  - Per-visitor waiting state can be **recovered from signed tickets**.
  - Redeemed and cancelled qids are persisted to PostgreSQL at roughly the outflow rate.

  See §4.8 and doc 60 for what is and isn't lost on failover.

### 3.5 Queue page (static SPA on the CDN)
- Arabic/English with RTL, themeable, light (< 50 KB). Strict CSP.
- Stores the signed ticket in a cookie on the queue domain **and** in localStorage, for redundancy as Queue-it does. It also keeps a **"token already issued" fallback**: if the admission token is lost (e.g. a login redirect drops the query string), the page can call `/redeem` again within the redirect limit.
- **Verifies the signature on `/state`** (pinned public key) before acting on θ.
- Polls at the **server-directed interval `pollAfterSec`**, as Queue-it does (R4). The client uses `min(pollAfterSec, ETA/2, validity/3)`, adds jitter, and keeps the last good state on errors. The control plane rejects room configs where `queueNumberValidity < maxPollInterval + CDN TTL + margin`.
- When eligible, it waits a random 0–3 s, then calls `/redeem` (honouring `425 Retry-After`), then navigates to `target?flowgate_token=…`.
- Shows position or "users ahead" (exact or estimated, doc 40 §3.4), ETA, progress, and notify-me (phase 3).

### 3.6 Admin API & UI (`flowgate-admin`, NestJS) — control plane
- CRUD for rooms, integrations, triggers, themes, access rules and invite lists.
- Live operations: pause, resume, end, change outflow, dynamic mode, broadcast messages.
  - **"Admit all" is a connector-config switch** (room disabled, so the connector passes visitors with `rt=disabled`). It is not θ=∞, which would cause a redeem stampede.
  - "Block new" stops enqueue.
- RBAC; audit log for every change; Tazkarti SSO with MFA; optional two-person approval for destructive actions.
- Publishes **versioned, immutable, signed config snapshots** through the Config Publisher.
- Consumes domain events from RabbitMQ (§6.3).

### 3.7 Config Publisher — control plane
- Builds snapshots for the data plane (`RoomConfigSnapshot`) and for connectors (`IntegrationConfigSnapshot`). Both are versioned, content-hashed and **Ed25519-signed**.
- **Data plane delivery:** written to Redis plus pub/sub.
- **Connector delivery:** over **HTTP only** (ETag pull plus optional SSE notify from the publisher). Connectors, which run on semi-trusted app hosts, never get Redis access.
- Each connector ships a **baked bootstrap config** in its build artefact. It is used until the first successful fetch, so "never had config" never happens.
- Last-known-good is kept everywhere, and rollback is by version.

### 3.8 Key service
- Ed25519 signing keys for: tickets, admission tokens, room state, snapshots and challenges. Each has a separate purpose and a `kid`.
- Per-room **reveal keys** (AES-256-GCM) encrypt the pre-queue sort keys until T0.
- Keys live in KMS or Vault and are loaded at boot. Rotation overlaps (publish the next key at least 24 h ahead).
- HMAC keys for connector session cookies are per integration, carry a `kid`, and are distributed through the connector's secret store.

### 3.9 Analytics pipeline — control plane
- The Front API and the controller emit events (enqueued, redeemed, rejected, cancelled, tick) to a **separate Redis Streams instance**. Emission is fire-and-forget and is dropped under pressure. Admission never depends on it.
- The ingester batches events into **PostgreSQL per-minute aggregates (MVP)**, with ClickHouse later (🔶 ADR-0011).
- **Redeemed, cancelled and completed qids** use a reliable path instead: written by the Front API's outbox, at roughly the outflow rate, to PostgreSQL. They are needed for DR and disputes.

---

## 4. Ordering, positions and admission — the core algorithm (rev 2)

### 4.1 One sort key per visitor per room, assigned atomically with the phase check

| Arrival | Sort key `k` (stored as a 64-bit integer) | Notes |
|---|---|---|
| During **PreQueue** | `k = random integer in [0, 2^52)` (CSPRNG in the Front API, passed into Lua) | Order within the cohort is uniformly random. The key is stored in the item and in the cohort ZSET (on the same instance). The ticket carries `k` **encrypted** under the room's reveal key (commit-reveal), so nobody, bots included, can see or sell their draw before T0 (ADR-0007). |
| After **start** | `k = 2^52 + INCR(seq)`, a **dense** counter with no leasing | Strict FIFO after start, always behind the entire cohort |

- The enqueue Lua reads `phase` **inside the same atomic call** that assigns `k` (review finding #2). A pod with a stale cached phase therefore cannot issue a cohort key after T0.
- Redeem also rejects any ticket whose item is not in the cohort ZSET but has `k < 2^52`.
- **Idempotency:**
  - For identified visitors, `qid = HMAC(roomSecret, rid‖idh)` and the dedupe key equals the item key (`HSETNX`), so retries return the same ticket.
  - For anonymous visitors, a client-generated idempotency key is bound to the PoW challenge.

### 4.2 Admission threshold θ and the redeem bucket
- θ increases monotonically in the same integer key space. A ticket is **eligible** when `k ≤ θ`.
  - **Cohort part:** to make `n` more visitors eligible, the controller sets `θ = ZRANGE cohort (admittedCohort+n−1) (admittedCohort+n−1) WITHSCORES` (index mode), an O(log N) operation.
  - **FIFO part:** `θ = 2^52 + admittedSeq`.
- **Eligibility is not admission.** Admission also requires a **redeem token** from the room's bucket, which the controller refills at the target rate. So even if θ jumps (resume after a pause, catch-up, slow pollers redeeming together), **actual admissions per second stay capped**. Excess redeemers get `425 Retry-After` with jitter (review finding #5).
- θ is published in the signed `/state` document. Every client checks its own eligibility locally, so per-visitor polling never reaches the origin.

### 4.3 Why this design
- **Status polling** becomes a cacheable broadcast. Queue-it uses a per-Queue-ID status API (CONFIRMED-DOC, R4), so its origin load grows with the number of waiters. Ours does not.
- **No batch rewrite at T0.** Queue-it assigns consecutive numbers at T0 (CONFIRMED-DOC, R4 #7). We only flip the phase and publish the reveal key.
- **"Users ahead":**
  - FIFO tickets: exact.
  - Cohort tickets: estimated as `(k / 2^52) × cohortN − admittedCohort`. The standard error is about √N ≈ 1.4k at N = 2M, i.e. ±0.07%. The exact rank is available from `/tickets/{qid}` (rate-limited).
- **Auditable fairness:** the frozen cohort plus the thetalog fully determine eligibility order.

### 4.4 Redemption and validity (one Lua call on the room's instance)
1. Verify the ticket signature and room (in the Front API, no I/O).
2. The Lua script, using `redis.call('TIME')`:
   - checks `phase ∉ {paused, ended}`;
   - checks that the item exists and is consistent with its ticket (`k`, and cohort membership if `k < 2^52`);
   - checks `k ≤ θ`;
   - finds `t_eligible` from the thetalog;
   - computes the validity clock as `(now − t_eligible) − (pausedTotalMs_now − pausedTotalMs_at_t_eligible)` (elapsed queue time; pauses and outages do not count, and a resume never re-opens an expired window; review H6) and rejects with `410 ELIGIBILITY_EXPIRED` once it exceeds `queueNumberValidity`;
   - checks status (not cancelled, blocked or completed);
   - checks `redirects < maxRedirects`;
   - **takes one token from the redeem bucket**, or returns `425 + Retry-After`;
   - increments `redirects` and `redeemed`;
   - records a `jti`.
3. The Front API returns an **admission token**: Ed25519, about 250 B, claims `kid, rid, qid, jti, tgt (signed target from the ticket, re-checked against the room's target allowlist), sub?/idh?, iat, exp (≤ 120 s), sv, sm, rt`. It also writes the qid to the PostgreSQL outbox (redeemed).
4. The browser goes to `target?flowgate_token=…` with `Referrer-Policy: no-referrer`. The connector then:
   - verifies the token;
   - **optionally consumes the `jti`** (`/admissions/{jti}/consume`, a `SET NX`; on by default for anonymous on-sale rooms);
   - checks `idh` against the logged-in user if the room requires it;
   - strips the token and sets the **session cookie**.

### 4.5 No-show compensation (Queue-it's "old queue numbers")
- Queue-it widens its open window up to about 2× when no-shows made the previous minute under-deliver (CONFIRMED-DOC, R4).
- Ours: `deficit = target(window) − redeemed(window) − outstandingEligible(window)`, where *outstandingEligible* are tickets that are eligible, not yet redeemed, and still inside the validity window. **θ** advances by an extra `min(deficit × α, outflow × β)`, with α = 0.5, β ≤ 1.0 (default 0.5).
- The **redeem bucket remains the hard cap**, so compensation can never push admissions above target. It only makes sure enough people are *eligible* to use the budget.
- Included in Phase 1 (needed for N5).

### 4.6 Optional concurrency cap
- Allowed **only** with **fixed** session validity (active = redeems in the last `sv` minutes, counted server-side), **or** when the booking service reports active seat locks or checkouts over RabbitMQ.
- With sliding sessions the server cannot observe expiry, so the cap is disabled (review finding #11).

### 4.7 Safety-net (visible at peak)
- When a room is **dormant**, the connector calls `try-pass` for visitors without a session (server-to-server, timeout 300–800 ms).
  - The Front API counts inflow **in memory per pod**; pods flush every 1 s to the room hash.
  - It returns `PASS` with an admission token (`rt=safetynet`) while dormant, otherwise `QUEUE`.
- The controller activates the room when inflow per minute exceeds the activation threshold, and deactivates it when the queue is empty and inflow stays below the deactivation threshold for X minutes.
- **This is the only path allowed to fail open:** on a timeout the connector issues a 3-minute session with `rt=timeout`, which is Queue-it v5 parity.

### 4.8 Fail policy (rev 2, review finding #7)

| Situation | Policy |
|---|---|
| Room **active** (queueing) or scheduled, and the data plane is unavailable | **Always fail closed.** The queue page shows the last good state or a static "high demand, keep this page open" message from the CDN. Tickets are kept. **No early releases**, matching Queue-it's "wait more" (R4). |
| Safety-net room **dormant**, `try-pass` times out | Fail open (configurable): a short `timeout` session |
| Connector cannot refresh config | Last-known-good config, or the baked bootstrap config |
| JWKS unavailable at the connector | Cached JWKS plus a pinned fallback key set; tokens already verified keep their sessions |
| `jti` consume endpoint unavailable | Per room: closed (strict on-sale) or open (log and continue) |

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
  participant R as Room Redis (pinned)
  participant FC as Flow Controller
  B->>C: GET /events/123/book
  C->>C: trigger match → Queue action (room R1); no session/token
  C-->>B: 302 https://queue.tazkarti.com/r/R1?t=<signed target ref>
  B->>CDN: GET queue page SPA (cached)
  B->>F: POST /challenge → PoW (+ CAPTCHA only if risk-based policy says so)
  B->>F: POST /enqueue {pow, tazkartiJWT?, target}
  F->>R: Lua (atomic): read phase · dedupe · k = rand (pre) or 2^52+INCR seq · HSET item · ZADD cohort (pre)
  F-->>B: ticket = Ed25519{rid,qid,enc(k) or k,tgt,iat,idh?}
  loop at pollAfterSec (jittered)
    B->>CDN: GET /rooms/R1/state (TTL 1s, path-only cache key)
    CDN->>F: (miss ≈1/s/PoP)
    F-->>CDN: signed {phase, θ, revealKey?, rates, counts, pollAfterSec, v}
    CDN-->>B: state
    B->>B: verify sig; decrypt k at T0; eligible? k ≤ θ ; usersAhead, ETA
  end
  FC->>R: each tick: refill redeem bucket · CAS θ · thetalog · checkpoint→PG
  B->>F: POST /redeem {ticket} (after 0–3 s jitter)
  F->>R: Lua: phase, item/cohort check, k ≤ θ, validity, status, redirects, take bucket token
  alt bucket empty
    F-->>B: 425 Retry-After
  else ok
    F-->>B: {redirectUrl: tgt?flowgate_token=<Ed25519 admission token, exp ≤120s>}
  end
  B->>C: GET /events/123/book?flowgate_token=…
  C->>C: verify sig (cached JWKS), rid, exp, tgt, [idh vs logged-in user]
  C->>F: (optional) POST /admissions/{jti}/consume (once)
  C-->>B: 302 clean URL + Set-Cookie flowgate_s_R1 (HMAC, validity)
  B->>C: GET /events/123/book (cookie) → PASS to booking service
```

### 5.2 Pre-queue → T0

```mermaid
sequenceDiagram
  autonumber
  participant B as Visitors (pre-queue)
  participant F as Front API
  participant R as Room Redis
  participant FC as Flow Controller
  B->>F: enqueue during PreQueue
  F->>R: Lua: phase==pre ✓ → ZADD cohort k=rand qid ; HSET item
  F-->>B: ticket{enc_k (AES-GCM under room reveal key), ph=pre}
  Note over B: countdown; "you're in — order is drawn at sale start"
  FC->>R: T0: Lua sets phase=queue (atomic freeze), N=ZCARD; publish revealKey in /state
  B->>B: decrypt own k with revealKey → usersAhead estimate
  FC->>R: ticks: θ = cohort key at index (admitted+n−1); bucket refill
  Note over F,R: post-T0 arrivals: same Lua sees phase=queue → k = 2^52+INCR seq (behind cohort)
```

### 5.3 Purchase completion → Cancel (free the session)

```mermaid
sequenceDiagram
  participant BK as Booking service
  participant MQ as RabbitMQ
  participant ADM as FlowGate integration worker
  participant F as Front API
  participant R as Room Redis
  BK->>MQ: order.completed {userId, eventId, flowgateQid?}
  MQ->>ADM: consume (idempotent by orderId)
  ADM->>F: internal cancel(qid) or (rid, identity)
  F->>R: status=completed (+ outbox → PG)
  Note over BK: Alternatively, the connector's Cancel action on the<br/>"order confirmed" URL deletes the session cookie (Queue-it parity)
```

### 5.4 Safety-net try-pass (the only fail-open path)

```mermaid
sequenceDiagram
  participant C as Connector
  participant F as Front API
  participant R as Room Redis
  C->>F: POST /try-pass {rid, ipHash, ua} (timeout 500 ms)
  alt room dormant
    F->>F: count inflow in memory (flushed to R each second)
    F-->>C: PASS + admission token (rt=safetynet)
    C->>C: set session cookie → pass
  else room active
    F-->>C: QUEUE → connector 302 to queue
  else timeout / 5xx
    C->>C: policy fail-open → 3-min session rt=timeout (or fail-closed busy page)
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

| Event (from Tazkarti) | FlowGate reaction |
|---|---|
| `event.soldout` / `event.inventory.low` | End the room or show a sold-out page; optionally lower the outflow |
| `order.completed` | Cancel the queue item and free the session (concurrency cap) |
| `checkout.health` (or Prometheus) | Input to dynamic outflow (AIMD) |
| `event.published` / `event.onsale.scheduled` | Optionally auto-create a room from a template |

FlowGate emits (for Tazkarti analytics and notifications): `flowgate.room.phase_changed`, `flowgate.visitor.admitted` (sampled or aggregated), `flowgate.room.stats.minute`.

### 6.4 Dynamic outflow (phase 3)
- The operator sets `[minOutflow, maxOutflow]` and a health SLO (e.g. checkout p95 < 800 ms, error rate < 1%).
- The controller applies AIMD: +X%/min while healthy, ×0.7 on breach, and never above max.
- This closes the loop that Queue-it (publicly) leaves to humans.

---

## 7. Technology choices & comparisons

> The question asked first is *what the component needs*. The answer is *which technology* only after that. Existing Tazkarti technologies are kept unless there is a strong reason not to.

### 7.1 Hot queue state store → **room-pinned Redis primaries** (ADR-0003 rev 2)

| Option | Fit | Trade-offs |
|---|---|---|
| **Redis/Valkey, one primary + replica (Sentinel) per room instance, self-run on-prem (pool of instances)** ✅ | Sub-ms latency; multi-key atomic Lua (no CROSSSLOT); sorted sets for the cohort; the team knows it | In-memory. Replication is asynchronous, so failover can lose recent writes; mitigated by `WAIT 1` on control writes, signed tickets and a PostgreSQL outbox. Per-room ceiling is one primary (~25–40k enqueue/s, to be benchmarked). |
| Redis Cluster | Scales out total throughput | Room-atomic scripts force a single slot per room anyway; CROSSSLOT traps; more operations. Revisit only for many simultaneous mega rooms. |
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
2. **In-house PoW**, used as a cost and rate limiter rather than a bot detector. It is memory-hard (scrypt or Argon2id, small parameters) so GPUs gain little, has adaptive difficulty, and is bound to an IP prefix.
3. **Cloudflare Turnstile** (privacy-friendly; 🔶 vs reCAPTCHA/hCaptcha), **risk-based only**. It is never called on every enqueue: it has an explicit timeout and fail policy, and it is included in the benchmark.
4. **Identity binding** (one place per account), the strongest layer.
5. IP/ASN/user-agent access rules.
6. Abuse analytics (many tickets per IP or ASN; fast re-entries).

### 7.11 Runtime platform → **Kubernetes in Tazkarti's on-prem Huawei DC** (D2, ADR-0015) with HPA inside a **pre-provisioned** data-plane node pool plus **scheduled pre-scaling**; Valkey + Sentinel and PostgreSQL (Patroni/CloudNativePG) run via operators; Cloudflare in front. Details in doc 60 §1.3.

---

## 8. What we deliberately do differently from Queue-it (and why)

| Area | Queue-it (evidence) | FlowGate | Reason |
|---|---|---|---|
| Token crypto | Shared HMAC secret, no `kid`, non-constant-time compare (CONFIRMED-CODE) | Ed25519 + `kid`, constant-time, short `exp` | Least privilege; rotation |
| Status polling | Per-visitor status API with a server-directed interval of 30 s to 5 min (CONFIRMED-DOC, R4) | A broadcast threshold through the CDN, client-side eligibility checks, and the same server-directed interval | Origin load no longer depends on the number of waiters |
| Flow control | Load-balanced flow-manager pool; shared row (one decides) or SNS broadcast; ~10 s open window (CONFIRMED-DOC, R4) | A fenced single writer per room; 1 s ticks | The same idea made explicit; finer granularity smooths the outflow |
| Degraded back end | Never releases queued visitors early, "wait more" (R4) | The same, plus automatic AIMD slow-down | Order preserved; closed loop |
| Pre-queue shuffle | Consecutive queue numbers assigned at T0 (CONFIRMED-DOC, R4); mechanism unknown | Random key at entry, encrypted until T0 (commit-reveal); atomic freeze at T0 | No T0 batch job; draws cannot be seen or sold early |
| Anti-sharing | Server-side "Verify Action" (fails closed) | Identity hash checked locally by the connector (identified rooms), plus a single-use `jti` consume at first use (anonymous rooms) | Calls happen at the outflow rate, not per request |
| Outflow | Manual or API (public docs) | Manual + dynamic AIMD from checkout health | Back-pressure from the real bottleneck |
| Store | DynamoDB for queue state, RDS PostgreSQL for config (R4) | Room-pinned Redis (hot) + PostgreSQL (config, checkpoints, outbox) | Team skills, latency, atomic multi-key Lua, no lock-in |
| Connectors | Many divergent ports | One core plus adapters plus conformance vectors | Avoid drift and bugs |
