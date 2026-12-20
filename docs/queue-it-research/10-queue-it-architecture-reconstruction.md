# 10 — Queue-it Architecture Reconstruction

> Every claim below carries an evidence label (see [README](README.md#evidence-legend-used-throughout)). The detailed evidence, with file:line citations and URLs, is in [research/01](research/01-sdk-connector-source-analysis.md), [research/02](research/02-product-docs-and-apis.md) and [research/03](research/03-infrastructure-and-comparable-designs.md). Section references such as "R1 §2" point into those files.

---

## 1. The big picture

Queue-it is a **redirect-based, out-of-band waiting room**. It is **not a reverse proxy**: customer traffic never flows through Queue-it. Only visitors who must wait are sent to Queue-it's domain. Admission is proven by a **signed token**, which a lightweight **connector** on the customer's side checks locally. **CONFIRMED-DOC + CONFIRMED-CODE** (R1 §0, R2 §1.1)

### 1.1 High-level architecture (reconstructed)

```mermaid
flowchart LR
  subgraph Visitor
    B[Browser / Mobile app]
  end

  subgraph Customer["Customer side (customer-operated)"]
    C["Connector<br/>(server SDK or CDN edge worker)<br/>stateless, local HMAC check"]
    O[Origin website / APIs]
  end

  subgraph QIT["Queue-it platform (AWS, 4 regions, ≥3 AZs each)"]
    direction TB
    R53["Route 53<br/>{customerId}.queue-it.net → cell"]
    subgraph Cell["Cell / segment (≥3 per region)"]
      ALB[ALB entry point per customer]
      QF["QueueFront (.NET on ECS/EC2)<br/>queue page, status polling,<br/>enqueue, token issue, PoW/CAPTCHA,<br/>front-door try-pass, verify-qid"]
      FM["Waiting-room flow managers<br/>(outflow control)"]
      DDB[("DynamoDB<br/>queue state, positions, sessions")]
      MQ["SQS / SNS"]
    end
    KIN["Kinesis → OpenSearch<br/>real-time stats"]
    CP["Control plane: GO portal,<br/>api2 REST APIs (API Gateway),<br/>integration-config publishing"]
    CDNQ["static/assets.queue-it.net<br/>(themes, JS)"]
  end

  B -- "1 request" --> C
  C -- "2a valid cookie/token → pass" --> O
  C -- "2b 302 to waiting room" --> B
  B -- "3 queue page + polling" --> R53 --> ALB --> QF
  QF <--> DDB
  FM <--> DDB
  QF --> MQ
  QF --> KIN
  CP -- "published integration config<br/>(pull or push to edge KV)" --> C
  CP --> DDB
  B -- "4 302 back with ?queueittoken=" --> C
  B --- CDNQ
```

**Labels for the diagram:**
- Connector behaviour and token flow: **CONFIRMED-CODE**.
- Route 53, ALB, EC2/ECS, DynamoDB, SQS/SNS, Kinesis, OpenSearch, API Gateway, 4 regions, ≥3 AZs, ≥3 segments per region: **CONFIRMED-DOC** (R3 §2.1–2.3).
- The internal split of responsibilities between QueueFront and the flow managers: **INFERRED (M)**.

### 1.2 Architectural principles Queue-it states publicly

| Principle | Evidence | Label |
|---|---|---|
| "Simple is scalable": stateless servers plus the most scalable managed NoSQL store | Smooth Scaling ep002 (R3 S3) | CONFIRMED-DOC |
| Design for failure: multi-region, partitioned customers, dedicated hardware for high-risk queues | Blog "Design for failure" (R3 S11) | CONFIRMED-DOC |
| Hot path stays at the customer or edge; token validation needs no call home | Connector code; Akamai EdgeWorkers blog | CONFIRMED-CODE/DOC |
| Rate-based (visitors per minute) admission rather than one-in-one-out | Blog "rate-based queuing" (R2 §1.5) | CONFIRMED-DOC |
| Eventual consistency is deliberately accepted | SE Radio #700 show notes (R3 §2.2) | CONFIRMED-DOC (the reasoning itself not retrieved) |
| Fail open for the non-queue path (v5 "Direct Pass") | What's New Aug 2025; v5 npm source (R2 §1.1) | CONFIRMED-DOC/CODE |

---

## 2. Core architecture

### 2.1 Major services and responsibilities

| Component | Responsibility | Evidence | Label |
|---|---|---|---|
| **Connector (KnownUser)** | Matches requests against integration triggers. Validates the `queueittoken` and the `QueueITAccepted…` cookie with HMAC-SHA256. Issues a 302 to the queue. Handles Cancel and Ignore actions. Extends the session cookie. Fails open on error. | R1 §1–§8 | CONFIRMED-CODE |
| **QueueFront** | Queue-it's own name for the waiting-room server tier. Sets the waiting-room-domain cookies and serves the queue, pre-queue, post-queue and error pages. | Cookie statement; HA white paper (R3 §2.1) | CONFIRMED-DOC (name and role); internals INFERRED |
| **Front-door API** | v5 `POST /front-door/api/{c}/waiting-rooms/{wr}/try-pass`. A synchronous "queue or pass?" decision that returns a signed token when the visitor may pass. | v5 npm source (R2 §1.1) | CONFIRMED-CODE |
| **Mobile enqueue API** | `POST /api/mobileapp/queue/{c}/{e}/enqueue` returns `QueueId`, `QueueUrl`, a TTL and an optional `QueueitToken` | Android SDK (R2 §3.4) | CONFIRMED-CODE |
| **Verify-QID API** | `POST /api/queue/verifyqidusage/{c}/{wr}/{qid}/{limit}`. Counts uses of a queue ID server-side and fails closed. | v5 npm source | CONFIRMED-CODE |
| **Queue status polling** | `/spa-api/queue/{c}/{e}/{q}/status` (observed, undocumented) | THIRD-PARTY observation (R2 §1.4) | THIRD-PARTY |
| **Challenge API** | Proof-of-Work challenge (`/challengeapi/pow/...`) and CAPTCHA | R2 §4.2 | CONFIRMED-DOC (feature); paths THIRD-PARTY |
| **Flow managers** | "Waiting room flow managers" that coordinate through DynamoDB | Sarooghi, ep017 (R3 §2.2) | CONFIRMED-DOC (existence); behaviour INFERRED (M) |
| **DynamoDB** | Primary queue-state store: session states and positions, "hundreds of thousands TPS" | APN blog co-authored by Sarooghi (R3 S8) | CONFIRMED-DOC |
| **SQS / SNS** | Asynchronous messaging (exact use not stated) | ep017 | CONFIRMED-DOC (use INFERRED) |
| **Kinesis → OpenSearch** | Real-time traffic statistics for GO and the APIs | APN blog | CONFIRMED-DOC |
| **GO platform + api2** | Admin portal and the Management, Integration, Statistics and Visitor APIs at `{c}.api2.queue-it.net/2_0/...` with an `api-key` header | R2 §3 | CONFIRMED-DOC/CODE |
| **Integration-config endpoint** | `GET {c}.queue-it.net/status/integrationconfig/secure/{c}` with an `api-key` header. Also push to Cloudflare KV and Akamai EdgeKV. | R1 §5, §8 | CONFIRMED-CODE |
| **Static/asset CDN** | `static.queue-it.net` (queue client JS), `assets.queue-it.net` (themes) | R1 §6, R2 §2.4 | CONFIRMED-CODE/DOC |

### 2.2 Control plane vs data plane

**What Queue-it appears to do:** it keeps the planes strictly separate. **CONFIRMED-DOC** for the separation; the details are **INFERRED (M)**.
- **Control plane:** the GO portal, the Management, Integration and Statistics APIs (API Gateway), configuration publishing, and analytics (OpenSearch).
- **Data plane, two tiers:**
  - **Customer-side connectors**, which are stateless and cache configuration (5-minute poll in v3, 60 s TTL plus 60 s stale-while-revalidate in v5).
  - **Queue-it's QueueFront** plus the flow managers plus DynamoDB.
- Configuration flows one way, from control plane to data plane. Connectors keep working on cached or stale configuration if the control plane is unavailable. **CONFIRMED-CODE** (R1 §5).
- Management API rate limit: **10 requests per minute per active event**, which shields the control plane during peaks. **CONFIRMED-DOC (moderate certainty)** (R2 §3.2).

**Why it suits the problem:** the data plane has extreme, bursty, latency-sensitive load. The control plane has low volume and correctness-heavy operations. Mixing them would couple an admin outage to admission, or let an admission storm starve admin actions (such as "pause the room!") exactly when they are needed most.

### 2.3 Deployment and multi-tenancy

| Fact | Label |
|---|---|
| AWS-only today, expanding onto Akamai cloud compute ("multicloud strategy") | CONFIRMED-DOC |
| 4 AWS regions with customer data residency (US Oregon/N. Virginia, EU Ireland/Stockholm, Japan mentioned) | CONFIRMED-DOC (exact list partly unclear) |
| ≥3 AZs per region; survives the loss of 2 AZs | CONFIRMED-DOC |
| "Cell-based architecture": each customer has ≥1 dedicated subdomain and load-balancer entry point; customers are grouped into ≥3 segments per region by subdomain | CONFIRMED-DOC |
| High-risk queues run on dedicated hardware | CONFIRMED-DOC |
| Route 53 maps a customer subdomain to its cell, so a customer can be moved by a DNS change | INFERRED (H) |
| Each waiting room lives in one home region; no cross-region queue state | INFERRED (M) |
| Disaster recovery means DNS failover to another region, with fail-open connectors as the safety valve; RPO/RTO not published | INFERRED (M) |
| .NET microservices on ECS (EC2-backed); C#/.NET Core and TypeScript; Azure DevOps CI/CD | CONFIRMED-DOC (CTO statement, job postings) |
| Load-tested internally up to 1M virtual users per minute; claimed uptime > 99.99% | CONFIRMED-DOC (marketing-grade) |

---

## 3. Virtual waiting room behaviour

### 3.1 Waiting-room lifecycle (state machine)

```mermaid
stateDiagram-v2
  [*] --> Idle: created / scheduled
  Idle --> PreQueue: PreQueueStartTime
  Idle --> Queue: EventStartTime (no pre-queue)
  PreQueue --> Queue: EventStartTime<br/>(pre-queue randomized "like a raffle")
  Queue --> PostQueue: EventEndTime / End
  Queue --> Paused: operator Pause
  Paused --> Queue: Play
  Queue --> SafetyNetDormant: queue empty (Visible-at-Peak)
  SafetyNetDormant --> Queue: inflow > threshold
  PostQueue --> [*]
```

- **CONFIRMED-DOC:**
  - The phases Idle → Pre-queue → Queue → Post-queue, and the Pause, Play and End controls.
  - **While Paused, nobody is admitted.**
  - Per-state policies: `IdleQueueLogic` (show a before-page or redirect) and `AfterEventLogic` (redirect to the target or to a special page).
  - The "Always Visible" mode, and "Visible at Peak" (safety net) mode, which wakes when inflow exceeds a threshold and goes dormant when the queue empties (R2 §1.2–1.3).
- **CONFIRMED-CODE:** the redirect types written into the token are `queue, safetynet, afterevent, disabled, directLink, idle, debug, bypass` (and `timeout` in v5). They tell the connector *why* the visitor passed (R2 §1.2).
- **INFERRED (M):** the Visible-at-Peak trigger compares arrival rate with the configured outflow, but the exact rule is undocumented.

### 3.2 Entering the queue

1. The connector sees a protected URL, finds no valid cookie or token, and returns a 302 to `https://{c}.queue-it.net/?c={cid}&e={eventId}&t={encodedTargetUrl}&ver=…&cver={configVersion}&man={integrationName}[&cid={culture}][&l={layout}][&enqueuetoken=…]`. **CONFIRMED-CODE** (R1 §4).
2. QueueFront runs bot checks first: Traffic Access Rules (on Queue-it's side), a Proof-of-Work challenge and/or CAPTCHA (a "softblock" that runs *before* a queue ID is issued). It also checks the enqueue token or key when one is required. **CONFIRMED-DOC**; the ordering is **INFERRED (M)**.
3. QueueFront issues a **Queue ID** (a GUID) and backs it up in cookies on the waiting-room domain (`Queue-it-{queueId}`, `Queue-it-{c}________{e}`, `Queue-it-token`, `Queue-it-visitorsession`), "for fault tolerance". **CONFIRMED-DOC** (cookie statement).
4. **Position:**
   - **In the pre-queue**, no queue number is issued (only a countdown). At start time the whole pre-queue cohort is **randomized**.
   - **After start**, arrivals get a FIFO position behind that cohort. **CONFIRMED-DOC**.
   - How the position is stored: DynamoDB counters, range leases or timestamp ordering. **INFERRED (M)**; range/block leasing fits best with the stated burst numbers (R3 §3.1 item 4).

### 3.3 Waiting and status

- The queue page shows progress, estimated wait or arrival time, "users ahead" (which can be capped, e.g. "2,000+") and a last-updated time. **CONFIRMED-DOC**.
- It polls a status endpoint (`/spa-api/queue/.../status`). **THIRD-PARTY**. The interval is unknown; Cloudflare uses 20 s (COMPARABLE).
- **The ETA changes when the outflow changes, but the visitor's place does not.** **CONFIRMED-DOC**. This strongly suggests a **position vs. serving-pointer** model, with ETA ≈ (position − pointer) ÷ outflow. **INFERRED (H)**.
- Refresh, closing the browser or a sleeping phone keeps the place (cookies plus the Queue ID in the URL). The place can be moved to another device through a "copy my link" URL. **CONFIRMED-DOC**.
- Email "it's your turn" notification is available. **CONFIRMED-DOC**.

### 3.4 Admission and outflow control

- **Max outflow = visitors per minute.** It is changed live in GO or through the API (legacy `PUT …/queue/speed {MaxRedirectsPerMinute}`). **CONFIRMED-DOC/CODE**.
- No automatic, performance-driven outflow was found in the public docs. Operators lower it by hand during back-end trouble. **CONFIRMED-DOC (absence); may exist behind login**.
- Statistics fields reveal how admission is accounted for internally (R2 §1.5). **CONFIRMED-CODE** (API field names):
  - `queueoutflow` vs `queueuniqueoutflow`;
  - `oldqueuenumbers`: positions whose turn came but which were never used;
  - `exceededmaxredirectcount`;
  - `returningqueueitemsinlessthan30s`;
  - `queueexpectedwaittime` vs `queueactualwaittime`;
  - `redirectedpercentage`.
- **Reconstructed admission loop.** **INFERRED (M–H)**; it matches the AWS VWR "serving counter" model (COMPARABLE).

```mermaid
sequenceDiagram
  autonumber
  participant FM as Flow manager (single owner per room, INFERRED)
  participant DB as DynamoDB (room runtime state)
  participant QF as QueueFront nodes
  participant V as Visitor (queue page)
  loop every few seconds
    FM->>DB: read config (outflow/min, paused?), counters
    FM->>DB: servingPointer += outflow × Δt (+ reclaim unused "old queue numbers"?)
  end
  loop poll
    V->>QF: status(queueId)
    QF->>DB: read item(queueId).position (cacheable) + servingPointer (eventually consistent)
    alt position ≤ servingPointer and within validity window
      QF-->>V: redirect URL = target?queueittoken=e_..~q_..~ts_..~rt_queue~h_HMAC
    else
      QF-->>V: position, usersAhead, ETA
    end
  end
```

- **Queue-number validity:** a visitor whose turn has come must arrive within `QueueNumberValidityInMinutes` or rejoin. **CONFIRMED-DOC**.
- **Max redirects per Queue ID:** `MaxNoOfRedirectsPrQueueId`. **CONFIRMED-CODE** (API sample).

### 3.5 Return to the target website

```mermaid
sequenceDiagram
  autonumber
  participant B as Browser
  participant C as Connector (customer)
  participant Q as QueueFront
  B->>C: GET /tickets/123
  C->>C: match trigger (URL/cookie/UA/header/body) → Queue action
  C->>C: no QueueITAccepted cookie, no token
  C-->>B: 302 https://{c}.queue-it.net/?c=&e=&t=/tickets/123&cver=&man=
  B->>Q: GET waiting room (PoW/CAPTCHA if enabled)
  Q-->>B: queue page; polling…
  Q-->>B: 302 /tickets/123?queueittoken=e_ev~q_GUID~ts_EXP~ce_true~rt_queue~h_HEX
  B->>C: GET /tickets/123?queueittoken=…
  C->>C: verify HMAC-SHA256(secret, token-without-h), eventId, ts≥now, [ip hash]
  C-->>B: 302 /tickets/123 (token stripped) + Set-Cookie QueueITAccepted-SDFrts345E-V3_ev=…&hash
  B->>C: GET /tickets/123 (cookie)
  C->>C: verify cookie HMAC + IssueTime+validity
  C->>C: (optional) re-issue cookie = sliding session
  C-->>B: pass through to origin
```

Everything in this diagram is **CONFIRMED-CODE** (R1 §1–§3), except the queue-page internals.

### 3.6 Session and expiration semantics (CONFIRMED-CODE, R1 §3)

| Concept | Behaviour |
|---|---|
| Token expiry `ts_` | Absolute Unix seconds. The token is rejected if `ts < now`. There is no nonce, so the token is **replayable until `ts`**. |
| Cookie `QueueITAccepted-SDFrts345E-V3_{eventId}` | `EventId&QueueId[&FixedValidityMins]&RedirectType&IssueTime[&Hip]&Hash`, signed with HMAC. The browser keeps it for 24 h; the connector enforces `IssueTime + validity`. |
| Sliding vs fixed session | If the token carries `cv_` (fixed validity) the session is fixed. Otherwise, if `ExtendCookieValidity` is set, the cookie is re-issued on each request (sliding). |
| Cancel action | Deletes the cookie and redirects to `/cancel/{c}/{e}/{qid}`, which cancels the Queue ID server-side (counted as `queueidscanceled`). Typically used after checkout. |
| Ignore action | Lets matched requests (static assets, bots) skip the queue logic. |
| AJAX/SPA | The request carries `x-queueit-ajaxpageurl`. The connector answers **200 with an `x-queueit-redirect` header** instead of a 302, and client JS navigates. |
| Debug | A token with `rt_debug` sets a diagnostic `queueitdebug` cookie. |
| IP binding (JS ≥3.7) | `hip_` = HMAC of the client IP, stored in the token and the cookie. |

---

## 4. Traffic management

| Question | What Queue-it does | Label |
|---|---|---|
| How is traffic intercepted? | Connector integration rules (triggers on URL, cookie, user agent, header or body, with ANY/ALL logic), run in a server SDK, an edge worker or client JS. Client-side JS alone can be bypassed. | CONFIRMED-CODE/DOC |
| How are surges detected? | Visible-at-Peak: the room wakes when inflow per minute exceeds a threshold. v5 Direct Pass asks the front door synchronously. | CONFIRMED-DOC/CODE |
| How is throughput controlled? | Fixed max outflow (visitors per minute), set by the operator or the API | CONFIRMED-DOC |
| How is the origin protected? | Queued visitors put **zero** load on the origin (they hit Queue-it). Returning visitors are checked locally at the connector. The Cancel action ends the session after purchase. | CONFIRMED-DOC/CODE |
| How do multiple rooms coexist? | One cookie per event ID; ordered integration rules (first match wins); "Double Queue Exemption" across rooms; one flow manager per room (INFERRED) | CONFIRMED-CODE + INFERRED |
| How is traffic spread across regions? | Each customer is pinned to a home region by data residency; a subdomain maps to a cell; static assets come from a CDN | CONFIRMED-DOC + INFERRED (H) |

---

## 5. Distributed systems

| Area | What Queue-it appears to do | Label | Why it fits |
|---|---|---|---|
| Queue state | DynamoDB items per queue ID and per room | CONFIRMED-DOC (store); schema INFERRED | Managed, horizontally partitioned, high write throughput |
| Coordination | Flow managers "communicate through DynamoDB": shared counters, leases, pointers | CONFIRMED-DOC (phrase); mechanism INFERRED (M) | No separate consensus cluster to operate |
| Consistency | Eventual consistency accepted (SE Radio #700) | CONFIRMED-DOC (topic) | Admission is a *rate*, so a few seconds of staleness shifts timing slightly but does not break correctness |
| Race prevention | Probably conditional writes for queue-ID creation, dedupe by enqueue key, and a single writer per room's pointer | INFERRED (M) | — |
| Node state | Stateless QueueFront; visitor identity backed up in several cookies so any node can serve any visitor | CONFIRMED-DOC (cookies, stateless) | No sticky sessions; scale out freely |
| Caching | Integration config cached at connectors (5 min, or 60 s + 60 s SWR); themes on a CDN; room state probably cached on nodes | CONFIRMED-CODE + INFERRED | — |
| Failure recovery | Multi-AZ; segment isolation; fail-open connectors; retries with exponential backoff in mobile SDKs | CONFIRMED-DOC/CODE | — |
| HA/DR | 4 regions, ≥3 AZs; RPO/RTO not public | CONFIRMED-DOC / unknown | — |

---

## 6. Security

| Mechanism | Detail | Label |
|---|---|---|
| Admission token | `e_~q_~ts_~ce_~cv_~rt_[~hip_]~h_`, HMAC-SHA256 with a ~72-char customer secret over everything before `~h_` | CONFIRMED-CODE |
| Session cookie | HMAC-signed; `HttpOnly` and `Secure` are configurable and off by default; **SameSite not set** | CONFIRMED-CODE |
| Weaknesses seen | Non-constant-time comparisons; no key ID (so rotation is hard); one secret for everything; token replayable until expiry; cookie sharing possible (hence the later "Verify Action") | CONFIRMED-CODE (our analysis) |
| Enqueue token (QT1) | `header.payload.hash`: AES-256-CBC payload (key = SHA256(secret), IV = MD5(token ID)), signature = SHA256(token + secret). Fields `ti` (unique, against replay), `exp`, `ip`, `k` (unique key), `cd` (custom data). Default validity 4 min. | CONFIRMED-CODE |
| Bot defence | Proof-of-Work, CAPTCHA (own, reCAPTCHA, a third option), Traffic Access Rules (≤100: IP, ASN, user agent, datacenter, …; actions challenge, block or bypass), invite-only rooms, unique enqueue keys, IP binding, the visitor-session cookie, Verify Action (server-counted queue-ID use, fails closed), Akamai Bot Manager integration | CONFIRMED-DOC/CODE |
| Open-redirect protection | `TargetUrlValidationRegex` on dynamic target URLs | CONFIRMED-CODE (API sample) |
| Client vs server | Client-side-only integration is bypassable (as Queue-it admits); recommended setup is server or edge plus the JS connector for SPAs | CONFIRMED-DOC |

---

## 7. Scalability: why the design handles millions

1. **Asymmetric load placement.** The highest-volume path, returning visitors, is validated **locally** with an HMAC check that needs no I/O. Only first contact and queued visitors reach Queue-it. **CONFIRMED-CODE/DOC**.
2. **Queued visitors are cheap.** Each one is a polling client reading "my position vs. the pointer". **INFERRED (H)**.
3. **Burst writes happen only at enqueue.** This needs a scalable ID and position allocation. **INFERRED (M)**: range leasing or a sharded design.
4. **Cells limit the blast radius.** Large or risky events get dedicated hardware. **CONFIRMED-DOC**.
5. **Stateless nodes plus autoscaling, with pre-scaling for scheduled peaks.** **CONFIRMED-DOC**.
6. **Rate-based admission tolerates stale reads**, so there is no global lock on the hot path. **INFERRED (H)**.

---

## 8. Integration architecture

| Mechanism | Description | Label |
|---|---|---|
| Server-side SDKs | KnownUser V3 in .NET, Java, Node, Python, PHP, Ruby and Go. One function, `validateRequestByIntegrationConfig`, returns an action result (redirect or pass). | CONFIRMED-CODE |
| Edge connectors | Cloudflare Workers (KV), Akamai EdgeWorkers (EdgeKV, PMUSER variables), Fastly Compute, CloudFront Lambda@Edge (viewer request and response), Azure Front Door and others | CONFIRMED-CODE/DOC |
| Config distribution | Pull (`/status/integrationconfig/secure/{c}`) or push (`?__push_queueit_config` with HMAC-signed hex body → KV) | CONFIRMED-CODE |
| Client JS | `queueclient.min.js` plus a loader with `data-queueit-intercept`; also handles AJAX `x-queueit-redirect` | CONFIRMED-DOC/CODE |
| Mobile | A WebView SDK. `tryPass` hits the enqueue API, shows `QueueUrl`, intercepts the navigation back to the target and extracts `queueittoken`. Protected APIs use the AJAX header pattern. | CONFIRMED-CODE |
| v5 Direct Pass | A server-to-server `try-pass` call with a proxy key and client-IP header; 3 s timeout (0.8–5 s); fail-open with a 3-minute `timeout` session | CONFIRMED-CODE |
| "No major app changes" | The origin needs only a middleware or edge rule plus the secret key. No database or schema changes. The Cancel action is the only business hook (after purchase). | CONFIRMED-CODE/DOC |

**Lesson from the code (R1 §11):** features drifted between ports. IP binding and enqueue tokens exist only in JS ≥3.7, and several ports contain bugs. This argues for **one core implementation plus a conformance test suite** shared by every adapter.

---

## 9. What remains unknown about Queue-it

- DynamoDB schema, partition keys, and how positions are allocated (counter, range lease, or ordering by timestamp).
- The flow-manager ownership or election model, and its tick interval.
- The queue page's polling interval; whether WebSockets or SSE are used.
- The exact "Visible at Peak" activation rule; whether "dynamic outflow" exists.
- RPO/RTO; whether DynamoDB Global Tables are used; the exact regions.
- The current Management, Visitor and Integration API paths (the Swagger was unreachable).
- Details of the incident discussed on SE Radio #700.
