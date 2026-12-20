# Queue-it: Internal Architecture and Infrastructure Reconstruction (Research Report)

Scope: Queue-it's internal architecture, infrastructure and operations, rebuilt from public talks, podcasts, white papers, blogs, job postings and partner material. It also covers comparable public designs (AWS, Cloudflare, SeatGeek, Shopify, Fastly, Akamai) that support the inferences.
Out of scope (covered by other agents): connector/SDK source code and product/API documentation. They appear here only where needed for context.
Date of research: 2026-12-20.

> **Superseded in part by [research/04](04-primary-source-transcripts.md)** (full transcripts). Corrections:
> - the region list;
> - flow managers are a pool, not a single owner;
> - RDS PostgreSQL is used;
> - polling is about 30 s and server-directed;
> - range leasing is not confirmed;
> - the Cloudflare "20 s refresh" could not be verified in the Cloudflare posts R4 read.
>
> Where this file and R4 disagree, R4 wins.

## 0. Method, limitations and labels

**Labels used for every claim**
- **CONFIRMED**: stated by Queue-it or one of its engineers (blog, podcast, white paper, cookie statement, FAQ, APN blog co-authored by Queue-it staff, job postings).
- **THIRD-PARTY**: stated by a non-Queue-it source, such as AWS listings, podcast directories, reverse-engineering blogs or aggregators.
- **INFERRED**: my own reasoning from the evidence. A confidence level is given where useful.

**Research limitations (important)**
- In this session, WebFetch could not reach **queue-it.com, se-radio.net, aws.amazon.com, docs.aws.amazon.com, blog.cloudflare.com, blog.crawlex.net or pocketcasts.com** (DNS blocked). Only **github.com** could be fetched. Everything else comes from search-engine snippets and summaries of those pages, often transcript excerpts. Exact wording may therefore differ slightly from the originals.
- **I could not read the SE Radio 700 transcript.** Only its show-notes topics are confirmed (ELB, DynamoDB, SNS, why eventual consistency fits, a traffic-spike incident, bots, edge workers). The full transcript at se-radio.net and the full transcripts of Smooth Scaling ep001, ep002, ep017 and ep023 on queue-it.com are the highest-value **follow-up reads**. The ep017 video is also on YouTube (https://www.youtube.com/watch?v=vgneUcaiiGU).
- **I could not read the High Availability white paper PDF** (https://queue-it.com/media/vm3ol1li/queue-it-high-availability-white-paper.pdf) in full. Several sentences from it surfaced in search snippets and are quoted below.
- To read these sources directly, the session network allowlist needs se-radio.net, queue-it.com, aws.amazon.com, docs.aws.amazon.com and blog.cloudflare.com.

---

## 1. Primary-source inventory (what Queue-it has said publicly about internals)

| # | Source | Speaker / author | Relevance |
|---|---|---|---|
| S1 | SE Radio 700, "Mojtaba Sarooghi on Waiting Rooms for High-Traffic Events" (23 Dec 2025) https://se-radio.net/2025/12/se-radio-700-mojtaba-sarooghi-on-waiting-rooms-for-high-traffic-events/ | Mojtaba (Moji) Sarooghi, Distinguished Product Architect; host Jeremy Jung | AWS services (ELB, DynamoDB, SNS), eventual consistency, an incident, bots, edge workers |
| S2 | Smooth Scaling ep017 "Queue-it's Virtual Waiting Room System Design" (2 Dec 2025) https://queue-it.com/smooth-scaling-podcast/ep017-virtual-waiting-room-architecture/ | Sarooghi | "flow managers" coordinating via DynamoDB; ALB/EC2/ECS; SQS/SNS; 302 flow; Safety Net; edge vs server-side connectors |
| S3 | Smooth Scaling ep002 "Simple is Scalable" https://queue-it.com/smooth-scaling-podcast/ep002-simple-is-scalable/ | Sarooghi | Stateless servers, "most scalable NoSQL DB", simplicity |
| S4 | Smooth Scaling ep001 "Design for Failure" https://queue-it.com/smooth-scaling-podcast/ep001-design-for-failure/ | Martin Larsen, Distinguished Product Architect | Design-for-failure principles (transcript not retrieved) |
| S5 | Smooth Scaling ep023 "Autoscaling in Production" https://queue-it.com/smooth-scaling-podcast/ep023-autoscaling-in-production/ | Zaigham Sarfaraz (Eng. Manager), Šimon Bučko (Sr. SWE) | Stateless scale-out, pre-scaling, wrong-metric pitfalls |
| S6 | Smooth Scaling ep006 "Cost of Scaling for Peak Demand" https://queue-it.com/smooth-scaling-podcast/ep006-costs-of-scaling-for-peak-traffic/ | Martin (Nørskov) Jensen, Head of Engineering | Pre-scaling for predictable peaks |
| S7 | Smooth Scaling, Usman Mir on hybrid/multi-cloud (Jul 2025) https://share.transistor.fm/s/8b514524 | Usman Mir, Sr. Eng. Manager | Cold vs hot-hot, portability |
| S8 | AWS APN blog "How to manage peak traffic on AWS using Queue-it's virtual waiting room" (Feb 2026) https://aws.amazon.com/blogs/apn/how-to-manage-peak-traffic-on-aws-using-queue-its-virtual-waiting-room (mirror: https://aws-news.com/article/2026-02-19-how-to-manage-peak-traffic-on-aws-using-queue-its-virtual-waiting-room) | Co-authored by Sarooghi | DynamoDB is the primary queue-state store; Kinesis + OpenSearch; API Gateway; Route 53; CloudWatch; Shield Advanced; Lambda@Edge; multi-region/AZ |
| S9 | High Availability white paper https://queue-it.com/media/vm3ol1li/queue-it-high-availability-white-paper.pdf | Queue-it | Scaling groups for "QueueFront" EC2; multi-region; ≥3 segments per region by subdomain |
| S10 | Blog "FAQs About Security, Privacy & Availability" https://queue-it.com/blog/security-privacy-availability-faqs/ | Queue-it | 4 AWS regions; ≥3 AZs per region; cell-based architecture; dedicated subdomain + LB entry point; load tests up to 1M virtual users/min |
| S11 | Blog "How to Design for Failure AND Success: 7 Key Steps We Take" https://queue-it.com/blog/design-for-failure-developer-perspective/ | Queue-it developers (~2019) | Multi-region; partitioned customers; dedicated hardware for high-risk queues; linear horizontal scaling |
| S12 | COVID-19 preparedness statement https://queue-it.com/news/covid-19-preparedness-statement/ | Queue-it CTO | ".NET microservices", AWS ECS + DynamoDB, global |
| S13 | Cookie statement for end-users https://queue-it.com/cookie-statement-user/ (PDF https://queue-it.com/media/ok2fqdoj/cookie-statement-users.pdf) | Queue-it | Names internal "Waiting Room QueueFront servers"; cookie inventory |
| S14 | Blog "What's New: August 2025" https://www.queue-it.com/blog/whats-new-august-2025/ | Queue-it | Fail-open "Direct Pass" in v5 connectors; uptime >99.99% |
| S15 | Trust center https://queue-it.com/trust-center/security/ | Queue-it | Multi-region/AZ in NA, EU, LATAM, APAC; VPC; LBs + autoscalers; Pingdom; ISO 27001/27017/27018 |
| S16 | Job postings (relocate.me, thehub.io, meetfrank, careers.queue-it.com) | Queue-it | C#/.NET Core, TypeScript, AWS DynamoDB; Azure DevOps; "runs entirely on AWS" |
| S17 | Akamai partner story https://www.akamai.com/resources/partner-story/queue-it | Akamai / Queue-it CEO | Expanding the SaaS platform onto Akamai cloud compute; "multicloud strategy" |
| S18 | Blog "Pre-queue" / "FIFO randomization" https://queue-it.com/pre-queue , https://www.queue-it.com/blog/first-in-first-out-randomization | Queue-it | Randomization at sale start, then FIFO |
| S19 | Load Test white paper v6.0 (Feb 2026) https://queue-it.com/media/dscpm3ih/queue-it-load-test-white-paper.pdf | Queue-it | Dedicated load-test environment booked via GO platform |
| S20 | GitHub org https://github.com/queueit | Queue-it | 46 public repos, all connectors/SDKs (C#, PHP, TS, Lua, Java, Swift, ...). No backend code is public |

---

## 2. Findings by topic (with labels)

### 2.1 Languages, runtime and compute
- **The platform is a "Microsoft .NET microservices architecture" deployed globally on AWS, using ECS and DynamoDB among other services.** CONFIRMED (CTO statement, S12, quoted in search summary: "Our internally built system, based on a Microsoft .NET microservices architecture, is deployed globally in the Amazon AWS Compute Cloud utilizing several AWS services including the Elastic Container Service (ECS) and DynamoDB.")
- **Compute stack: Application Load Balancer → EC2 instances → ECS as container orchestration.** CONFIRMED (Sarooghi, S2: "From the AWS perspective, they use Application Load Balancer, EC2 instances as compute, and ECS as container hosting orchestration.") SE Radio show notes also list Elastic Load Balancing (S1). THIRD-PARTY listing of the episode content.
- **Backend jobs require C#/.NET Core, TypeScript and AWS DynamoDB. The platform "runs entirely on Amazon AWS". SRE roles mention AWS, Azure and Azure DevOps (CI/CD).** CONFIRMED (S16: https://relocate.me/denmark/copenhagen/queue-it/backend-developer-8022 , https://meetfrank.com/jobs/queueit/software-engineer , https://thehub.io/jobs/611f715de707123e51064766 , https://careers.queue-it.com/jobs/5410804-platform-engineer)
- **"QueueFront" is the internal name of the waiting-room front-end server tier (EC2-hosted). It sets cookies on `.queue-it.net` or on the customer's CNAME waiting-room domain.** CONFIRMED (S13 cookie statement: "cookies set by the Waiting Room QueueFront servers"; S9 white paper: "AWS scaling groups to scale up / down resources (like EC2 instances running QueueFront)")
- INFERRED (high): QueueFront is an ASP.NET Core service that serves the queue page, the queue-status polling API and the redirect/token issuance, running as ECS tasks on EC2-backed capacity providers behind ALBs.
- **Engineering practices: Extreme Programming, distributed systems experience.** CONFIRMED (job ads, S16)

### 2.2 Data stores and messaging
- **DynamoDB is the primary datastore for queue state. It tracks session states and user positions in real time and is said to handle "hundreds of thousands of transactions per second".** CONFIRMED (S8 APN blog co-authored by Sarooghi)
- **DynamoDB is how the "waiting room flow managers" (nodes) communicate with each other.** CONFIRMED (S2: "we use a fast database like Dynamo to allow different nodes, the waiting room flow managers, to communicate with each other". Sarooghi also calls DynamoDB the component "we use heavily" and says it "can handle a couple hundred thousand TPS".)
- **Eventual consistency of DynamoDB is a deliberate fit for the domain.** CONFIRMED as a topic (S1 show notes: "explains why DynamoDB's eventual consistency is a good fit for their domain"). The reasoning itself was not retrieved. Sarooghi also recalls moving from strict consistency at an insurer to embracing eventual consistency at Queue-it (S3/S2 transcript snippet).
- **SQS and SNS are used.** CONFIRMED (S2 transcript: "we use SQS and SNS"; S1 lists Simple Notification Service)
- **Kinesis + Amazon OpenSearch Service power real-time traffic monitoring and control (admin UI and REST APIs).** CONFIRMED (S8)
- **API Gateway (API security), Route 53 (DNS routing), CloudWatch (monitoring), AWS Shield Advanced (DDoS), CloudFront + Lambda@Edge (connector path), "10+ AWS services".** CONFIRMED (S8)
- ep002: "we try to use the most scalable NoSQL database, which is pretty good at scaling fast and very reliable"; "make the server stateless". CONFIRMED (S3)
- **There is no public evidence of Redis, Kafka, PostgreSQL or SQL Server in the data plane.** INFERRED (medium): a relational store (e.g. SQL Server/RDS) probably backs the GO admin platform, billing and accounts, but this is unconfirmed.

### 2.3 Topology: regions, AZs, cells and isolation
- **Four AWS regions. The customer chooses where its data lives (options mentioned: EU, US, Brazil, South Korea, Japan).** CONFIRMED (S10). The exact region IDs were not found. INFERRED: likely eu-west-1/eu-central-1, us-east-1, sa-east-1 and ap-northeast-1/-2. Five location names against four regions suggests the list grew or one region serves two markets. UNKNOWN.
- **In each region, deployment spans at least three AZs and survives the loss of two AZs at once.** CONFIRMED (S10)
- **Cell-based architecture: "Each Queue-it customer has at least one dedicated subdomain and load balancer entry point which handles traffic and distributes load."** CONFIRMED (S10, which includes a cell diagram)
- **Customers are grouped into "at least three segments per region based on their subdomains".** CONFIRMED (S9 white-paper snippet)
- **"We partition customers on our hardware so that if we run low on resources because of a specific queue, it will only affect a subset of customers. ... if we have a high-risk queue, we execute that on dedicated hardware."** CONFIRMED (S11)
- **"Every component or service is deployed to several regional data centers, eliminating single points of failure", and "our services are designed for linear horizontal scaling".** CONFIRMED (S11)
- Customer-facing hostname pattern `{customerId}.queue-it.net`, with an optional CNAME custom domain. CONFIRMED in the cookie statement (custom domain) and SDK docs. Per-customer subdomain → per-cell routing. INFERRED (high): Route 53 maps each customer subdomain to the ALB of its assigned cell, so moving a customer between cells (or onto dedicated hardware) is a DNS change.

### 2.4 Scaling and capacity
- **AWS Auto Scaling groups scale QueueFront EC2 capacity up and down.** CONFIRMED (S9)
- **Load balancers and auto-scalers spread load and prevent overload. Hosted in an AWS VPC.** CONFIRMED (S15)
- **Queue-it load tests its own platform regularly "at very high volumes, up to a million virtual users per minute".** CONFIRMED (S10)
- **Pre-scaling for predictable peaks combines vertical scaling with some reliance on autoscaling. Stateless design is the enabler of scale-out. The engineers warn about scaling on metrics that don't match the real bottleneck.** CONFIRMED (S5, S6)
- **Customer-scale figures: eBay Japan "Megawari" campaign ~700,000 concurrent users/min. Rock in Rio >10,000/min arriving pre-sale.** CONFIRMED (Queue-it news/success stories, via search; https://queue-it.com/success-stories/ingresso/). Queue-it describes "billions of visitors" over 10+ years (https://queue-it.com/blog/virtual-waiting-room-best-practices/).
- INFERRED (high): the bulk of the load is cheap and read-mostly. Polling clients ask "what's my position / am I through?". The scaling challenge is the write burst at queue opening (every visitor gets a queue ID plus a position) and the per-waiting-room "serving pointer" hot key. A design that uses DynamoDB as the coordination medium must avoid one hot item per waiting room. See §4.

### 2.5 Availability, failure handling and DR
- **Uptime "exceeds 99.99%" (blog claim). Strict availability SLAs. Self-reported 100% availability Jul 2018–Jul 2019.** CONFIRMED (S14, S10, S11)
- **Fail-open: with v5 connectors, "Direct Pass ... fails open". During a disruption visitors continue to the site with a time-out cookie while the connector retries in the background. Older v4 redirect flows carried a rare fail-closed risk.** CONFIRMED (S14)
- **Edge validation of tokens/cookies happens locally inside the edge worker, without calling the Queue-it backend.** CONFIRMED (Akamai EdgeWorkers connector blog, https://queue-it.com/blog/akamai-edgeworkers-waiting-room/)
- **Redundant cookies on the waiting-room domain (`Queue-it-{queueId}`, `Queue-it-{customerId}________{eventId}`, `Queue-it-token`, `Queue-it-visitorsession`) back up the queue ID and connector token "for fault tolerance". For example, they let QueueFront re-identify a visitor if the query string is lost.** CONFIRMED (S13). The connector-domain cookie is `QueueITAccepted-SDFrts345E-V3_{eventId}`.
- **An incident in which a traffic spike overloaded their services, and how it was resolved.** CONFIRMED as a topic (S1). Details NOT retrieved.
- **24/7 monitoring and an incident response team. Twice-yearly external penetration tests. ISO 27001/27017/27018.** CONFIRMED (S10, S15)
- **Multi-cloud direction: the SaaS platform is being expanded to run on Akamai cloud compute (Linode), and the CEO cites a "multicloud strategy".** CONFIRMED (S17). The engineering podcast with Usman Mir discusses "cold vs hot-hot" strategies and portability (S7), which hints at active DR thinking.
- RPO/RTO figures: NOT FOUND publicly. INFERRED: region failover is probably per-customer DNS (Route 53) failover to a standby region. Queue state in flight (positions) may be lost or re-created during a region loss, mitigated by the fail-open connector path. Medium confidence.

### 2.6 Queue mechanics with an architectural angle (product docs covered elsewhere)
- **Redirect model: the connector (server-side SDK or edge worker such as Lambda@Edge, Akamai EdgeWorker, Cloudflare Worker or Fastly) returns an HTTP 302 to the waiting room on `{customerId}.queue-it.net`. After admission, the visitor is redirected back with a signed `queueittoken`, which the connector validates with the customer's shared 72-char secret (HMAC-SHA256) and turns into a session cookie.** CONFIRMED (S2, S8, SDK repos)
- **Outflow is a customer-configured "visitors per minute" rate, adjustable live through GO or the API. Safety Net mode activates the queue only when inflow exceeds the threshold, then runs FIFO.** CONFIRMED (Queue-it product pages, via search: https://queue-it.com/blog/rate-based-queuing/)
- **Scheduled sales: everyone in the pre-queue (before the start) gets randomized like a raffle, then later arrivals get FIFO.** CONFIRMED (S18)
- **Bot and abuse controls: Proof-of-Work challenge, signed and encrypted enqueue tokens (one queue slot per key), invite-only waiting rooms, and bot vendor integrations.** CONFIRMED (https://queue-it.com/blog/proof-of-work-block-bad-bots/ , https://queue-it.com/developers/bots-abuse-management/). Sarooghi says "most traffic is from bots" (S1 show notes).
- **Real-time "Diagnostics" and "Visitors queued per minute" analytics.** CONFIRMED (https://queue-it.com/blog/diagnostics-tab/). INFERRED: fed by the Kinesis → OpenSearch pipeline (S8).

---

## 3. Most likely internal architecture of Queue-it (synthesis)

Confidence: **H** = high (directly stated or near-direct), **M** = medium (strong inference), **L** = low (plausible guess).

```
                 ┌───────────────────────────── Customer side ─────────────────────────────┐
 Visitor ──► CDN/Edge connector (Lambda@Edge / Akamai EW / CF Worker / Fastly)  or  server SDK
             - validates QueueITAccepted cookie or queueittoken locally (HMAC, no backend call)  [H]
             - else 302 → https://{customerId}.queue-it.net/?c=..&e=..&t=..                     [H]
             - fail-open "Direct Pass" if Queue-it unreachable (v5)                              [H]
                 └──────────────────────────────────────────────────────────────────────────┘
                                         │
                       Route 53 (per-customer subdomain → cell/segment)                      [H/M]
                                         │
      ┌──────────────────────── AWS Region (one of 4; ≥3 AZs) ─────────────────────────────┐
      │  Cell / segment k  (≥3 per region; noisy / high-risk customers on dedicated cells) [H] │
      │   ALB (per-customer entry point) ──► QueueFront (.NET, ECS on EC2 ASGs, stateless) [H] │
      │        - serves queue page, polling/status API, enqueue, PoW/captcha, redirect     [M] │
      │        - issues signed queueittoken when visitor's turn arrives                     [H] │
      │   Flow-manager nodes (.NET) — compute per-waiting-room outflow, advance "serving"  [H/M]│
      │        coordinate through DynamoDB (shared counters/leases/state)                   [H] │
      │   DynamoDB tables: queue items (queueId → position, state, timestamps),            [H/M]│
      │        waiting-room runtime state, session state; eventually-consistent reads      [H] │
      │   SQS/SNS: async fan-out of config changes, events, notifications                   [H/M]│
      │   Kinesis → OpenSearch: real-time stats, GO dashboards, diagnostics                 [H] │
      └────────────────────────────────────────────────────────────────────────────────────┘
      Control plane: GO Queue-it admin portal + Management/Integration REST APIs behind API
      Gateway [H]; config pushed to data-plane cells and to edge connectors (integration
      config download) [M]; CloudWatch, Pingdom, 24/7 on-call [H]; Shield Advanced [H].
```

### 3.1 Component reasoning
1. **Edge/connector tier (customer-side, H).** It is stateless, verifies HMAC tokens with the customer secret, and makes no backend call on the hot path. That is why Queue-it can protect millions of requests per minute without carrying the customer's full traffic: only visitors who need queuing reach Queue-it. This matches Sarooghi's point that edge workers reduce origin requests (S1).
2. **QueueFront tier (H).** Stateless .NET web servers behind per-customer ALB entry points, autoscaled by ASGs, deployed across ≥3 AZs. All per-visitor state lives in DynamoDB and in cookies/tokens. The redundant cookies (S13) show a design that **does not trust a single source of visitor identity**. If the query string or a node is lost, the visitor is re-identified from cookies, which allows any node to serve any visitor (no sticky sessions). M/H.
3. **Flow managers (H existence, M behavior).** One logical controller per waiting room (or per shard of waiting rooms) periodically decides how many more visitors to let through, based on configured outflow (visitors/min), Safety Net thresholds and pause state. INFERRED mechanism (M): each tick (seconds-scale), the controller advances a per-waiting-room "serving/redirect pointer" by outflow × Δt and persists it to DynamoDB. QueueFront nodes read the pointer (eventually consistent is fine) and grant tokens to visitors whose queue number ≤ pointer. This is the standard **"queue counter vs serving counter"** design (see AWS VWR in §4.1). It explains why eventual consistency is acceptable: a few seconds of staleness only shifts admission slightly, and the outflow is a rate, not a hard concurrency lock.
4. **Position assignment (M).** Queue numbers are assigned at enqueue time. Options consistent with "DynamoDB as the coordination medium":
   - (a) Atomic counter `UpdateItem ADD` on a per-waiting-room item. Simple, but it is a hot key (~1,000 WCU/s per partition limit), which conflicts with 700k users/min (~11.7k/s).
   - (b) **Block/range allocation**: each node leases a block of N numbers from DynamoDB (one write per block) and assigns locally. This scales linearly and fits "flow managers communicate via Dynamo". **Most likely for burst entry.** (M)
   - (c) Timestamp-ordered ranks (sort by arrival time), with randomization for the pre-queue. The pre-queue raffle (S18) means a **batch randomization step at sale start**: collect all pre-queue entries, then shuffle and assign positions. That is naturally a batch job over a DynamoDB table/partition. (M)
5. **Persistence split (M).** Durable: queue items (queueId, position, status, timestamps, enqueue key), waiting-room runtime state, and issued token metadata, all in DynamoDB. In memory: per-node caches of waiting-room config and serving pointer, refreshed every few seconds. Stats stream to Kinesis.
6. **Control plane vs data plane (H that they are separate, M on details).** The GO portal, the Management/Integration APIs (API Gateway) and analytics (OpenSearch) are distinct from QueueFront/flow managers. Customers' connectors download integration configuration (triggers/actions) published by the control plane, so the data plane runs even if the control plane is degraded.
7. **Multi-tenancy (H).** Shared cells with customers partitioned across ≥3 segments per region, per-customer subdomain and LB entry, and dedicated hardware for high-risk events. This is classic cell-based architecture with manual placement of large tenants.
8. **Multi-region (H for 4 regions, M on DR).** Data residency per customer. A waiting room lives in one home region (its subdomain's cell). INFERRED: no global cross-region queue state per waiting room (no need: an event's visitors all hit the same subdomain). DR is likely DNS failover with fail-open connectors as the safety valve.
9. **Async messaging (M).** SNS/SQS probably fan out config changes (e.g. outflow change, pause) to all nodes in the cell, plus email/webhook notifications, and decouple stats/visitor events from the request path.
10. **Language/platform (H).** C#/.NET (Core) microservices; TypeScript for front-end and edge connectors; CI/CD on Azure DevOps (SRE postings).

### 3.2 Why this works at scale (principles stated by Queue-it engineers)
- "Simple is scalable": stateless servers, a managed NoSQL store, and few moving parts (S3). CONFIRMED.
- Design for failure: multi-AZ/multi-region, partitioned customers, dedicated hardware for risky events, fail-open connectors (S4, S11, S14). CONFIRMED.
- Rate-based admission (visitors/min) instead of concurrency tracking makes the core loop tolerant of eventual consistency (S1 topic). Partially CONFIRMED; the rationale is INFERRED.
- Keep the hot path at the edge: token validation is local, and only queued visitors touch Queue-it's backend (S1, S8, Akamai blog). CONFIRMED.

### 3.3 Open unknowns (not answerable from retrieved material)
- Exact DynamoDB table design, partition keys and whether positions come from counters or range leases.
- Flow-manager election/ownership model (lease in DynamoDB? one per waiting room? per cell?).
- Polling interval of the queue page (Cloudflare uses 20 s; Queue-it unknown) and whether WebSockets/SSE are used.
- RPO/RTO and whether DynamoDB Global Tables are used (unlikely given data residency, but unknown).
- Details of the SE Radio incident (cause and fix).
- Whether there is any Redis/ElastiCache layer (no evidence either way).
- Exact four regions and the role of Akamai cloud compute (only waiting-room assets? edge? full stack?).

---

## 4. Comparable public designs (NOT Queue-it). Techniques to borrow

### 4.1 AWS "Virtual Waiting Room on AWS" (open source; now deprecated/archived; AWS retired it Nov 2025)
Source: https://github.com/aws-solutions/virtual-waiting-room-on-aws ; docs/software-architecture.md ; docs/developer-guide.md (fetched from GitHub). THIRD-PARTY (comparable).
- **Two-counter model**: a *queue counter* (end-of-queue position / total entered) and a **serving counter** ("the highest queue position that can receive access to the web site"). Both live in **ElastiCache Redis** and are accessed by VPC Lambdas.
- **Enqueue is async**: `POST /assign_queue_num` → returns `request_id` immediately. An SQS queue buffers requests to a Lambda that assigns positions (absorbs bursts). `GET /queue_num` returns the position later (202 until processed).
- **Polling**: the client polls `GET /serving_num` (CloudFront-cached with per-API cache policies) and `/waiting_num`. When `serving_num ≥ queue_number`, it calls `POST /generate_token`.
- **Tokens**: an RS256 **JWT** set (access/refresh/id) signed with a private JWK in Secrets Manager. `GET /public_key` exposes the JWK. Claims: `aud`=event_id, `sub`=request_id, `queue_position`, `token_use`, `iat`, `nbf`, `exp`, `iss`. **Idempotent**: the same tokens are returned on repeat calls. API Gateway Lambda authorizer validates them at the origin.
- **Inlet strategies** (outflow controllers) advance the serving counter via the private `increment_serving_counter` API:
  - *Periodic*: CloudWatch rule each minute adds a fixed N (between start/end times; can pause when an alarm is not OK). This is the rate-based model like Queue-it's visitors/min.
  - *MaxSize*: concurrency-based. SNS messages with completed/abandoned sessions free slots → increment.
- **Queue-position expiry**: positions expire if not used within `QueuePositionExpiryPeriod`. An optional `IncrSvcOnQueuePositionExpiry` advances the serving counter by the number of expired-and-unserved positions so that throughput isn't lost to no-shows. A minute job computes "Max Queue Position Expired". DynamoDB tables: QueuePosition-EntryTime, ServingCounter-IssuedAt, token/session state.
- **Events**: an EventBridge bus receives periodic metrics (counters + session states) and state-change notifications.
- Lesson: **the serving-counter abstraction makes admission O(1) per check and tolerant of stale reads.** The hot spots are the two counters (Redis handles ~100k+ ops/s on one key).

### 4.2 Cloudflare Waiting Room
Sources: https://blog.cloudflare.com/building-waiting-room-on-workers-and-durable-objects/ (2021), https://blog.cloudflare.com/how-waiting-room-queues/ (2023), https://blog.cloudflare.com/waiting-room-random-queueing-and-custom-web-mobile-apps , docs https://developers.cloudflare.com/waiting-room/reference/waiting-room-cookie/ . THIRD-PARTY (comparable; only snippets read).
- **No central queue.** State is kept in the **cookie**: `__cfwaitingroom` holds `bucketId` (arrival time rounded down to the minute), `acceptedAt`, `lastCheckInTime` (updated only every `refreshIntervalSeconds`). Ordering is **by minute bucket**: the system keeps a sorted list of bucket counts and computes how many are ahead of you.
- **Hierarchical aggregation**: Workers → per-data-center coordinator Durable Object → **one global Durable Object per waiting room** that aggregates worldwide state and pushes a snapshot back every few seconds. Each Worker decides locally from a snapshot (no per-request global call).
- **Slot allocation problem**: dividing slots evenly across Workers caused **premature queueing at ~20–30% below limits**. The fix used **Data Center Counters** (small per-DC Durable Objects counting admissions) plus an **"Anywhere slots"** pool, a separate Durable Object shared across DCs for unexpected geographic load.
- Limits are expressed as `total_active_users` and `new_users_per_minute`. Admit = min(open slots, new-users-per-minute budget). Sessions are "active" for `session_duration` minutes since last request.
- Queue page auto-refreshes **every 20 s**. Cookie renewed every 20 s, expires after 5 min if the visitor leaves. Random mode = "pretend every user is new" each refresh, so earlier arrivals get more lottery draws. Wait-time estimates are reported as percentiles.
- Lesson: **approximate global counting with periodic hierarchical aggregation and local decisions**, accept bounded overshoot, and reserve a shared pool to correct skew.

### 4.3 SeatGeek (AWS Architecture Blog + InfoQ 2023 talk)
Sources: https://aws.amazon.com/blogs/architecture/build-a-virtual-waiting-room-with-amazon-dynamodb-and-aws-lambda-at-seatgeek/ ; https://newsletter.systemdesign.one/p/virtual-waiting-room ; InfoQ https://www.infoq.com/presentations/ticketing-system-virtual-waiting-room/ . THIRD-PARTY.
- They moved off a third-party waiting room (plausibly Queue-it; not stated) and built their own. The "Bouncer" = API Gateway + Lambda + Token Service. A gatekeeper at the edge (Fastly Compute@Edge per secondary sources) decides protected-zone vs waiting room.
- **DynamoDB** stores protected resources, tokens and queues. **DynamoDB Streams** → Lambda for metrics and to sync state to the CDN edge datastore. A periodic **"exchanger" Lambda swaps visitor tokens (with arrival timestamp) for access tokens** at the configured exit rate.
- **Leaky bucket per protected zone** (bucket size = zone capacity; per-zone exit rate). Secondary sources mention sharded DynamoDB + scatter-gather to avoid hot partitions, and 429 rejections cached at the edge.
- Lesson: **DynamoDB-only waiting rooms work if you shard counters/queues and batch admission (exchanger) rather than doing per-request global coordination.** This is very close to what Queue-it's "flow managers via DynamoDB" description implies.

### 4.4 Shopify checkout throttle (2017)
Sources: https://shopify.engineering/surviving-flashes-of-high-write-traffic-using-scriptable-load-balancers-part-i , ...-part-ii . THIRD-PARTY.
- v1: Nginx/OpenResty (Lua) throttle with a cached queue page and client polling. Admitted users got a **securely signed cookie** that bypasses the throttle. Problem: random polling ≠ FIFO (some waited 40 min).
- v2: **stateless fair queue inspired by control theory**. The first-attempt **timestamp is stored in a signed cookie**, and the throttle admits requests whose timestamp is older than a moving threshold that is adjusted according to available capacity ("if the bucket has room, all requests are high priority"). No central queue store.
- Lesson: **a moving "admit-before-timestamp" threshold, tuned by feedback, gives FIFO-ish fairness with zero per-user server state.** This is a strong pattern for edge-only designs.

### 4.5 Fastly waiting-room patterns
Sources: https://www.fastly.com/documentation/solutions/tutorials/compute/stateful-waiting-room/ ; https://www.fastly.com/blog/building-scalable-waiting-rooms-with-fastly-compute ; starter kit https://www.fastly.com/documentation/solutions/starters/compute-starter-kit-javascript-queue/ . THIRD-PARTY.
- Edge Compute + **Redis (Upstash)**: `INCR queue:cursor`-style counters (queue length vs admitted cursor). Signed JWT cookie with the position. KV Store holds config and templates. The waiting page is served from the edge (origin never hit).
- The same two-counter pattern as AWS VWR, implemented at the edge.

### 4.6 Akamai Visitor Prioritization Cloudlet (and "Visitor Prioritization powered by Queue-it")
Sources: https://techdocs.akamai.com/property-mgr/reference/ga-visitor-prioritization ; https://www.akamai.com/content/dam/site/en/documents/brief/2021/visitor-prioritization-cloudlet-product-brief.pdf ; https://techdocs.akamai.com/delivery-mgr-rules/docs/visitor-prioritization-queueit . THIRD-PARTY.
- **Probabilistic admission at the edge**: a percentage of users is admitted. A salted, HttpOnly waiting-room cookie (0–120 s stickiness) and an "allowed user" cookie (0–600 s). No FIFO ordering, which shows the low-end alternative to a stateful queue. Akamai now resells Queue-it for FIFO needs.

### 4.7 Ticketmaster Smart Queue (public info only)
Sources: https://business.ticketmaster.com/smart-queue/ ; https://blog.ticketmaster.com/what-is-ticketmaster-smart-queue/ . THIRD-PARTY.
- Waiting room before the sale, then **random place assignment at on-sale** (join time doesn't matter), with bots slowed and removed in-queue. The same "pre-queue randomization then FIFO" model as Queue-it's scheduled waiting room. No public internals.

### 4.8 Cross-cutting techniques (synthesis)
| Technique | Who uses it | Notes for our design |
|---|---|---|
| Queue counter + serving counter (pointer) | AWS VWR, Fastly kit; likely Queue-it (M) | O(1) admission check; stale reads OK; persist pointer advances |
| Rate-based outflow (users/min) controller ticking every N s | Queue-it (H), AWS Periodic inlet, Cloudflare new_users_per_minute | Tolerant of eventual consistency; easy to reason about |
| Concurrency-based (max active) admission | AWS MaxSize inlet, Cloudflare total_active_users | Needs session-end signals or TTL; harder at scale |
| Async enqueue via buffer (SQS) | AWS VWR | Absorbs opening bursts; client polls for its number |
| Block/range leasing of positions | INFERRED for Queue-it; common pattern | Avoids hot counter keys in DynamoDB/Postgres |
| Minute-bucket ordering, no per-user state | Cloudflare | Coarse FIFO; histogram per bucket |
| Signed timestamp cookie + moving threshold | Shopify | Fully stateless fair queue |
| Hierarchical aggregation of counts | Cloudflare (Worker→DC→global DO) | Bounded overshoot; reserve "anywhere" pool |
| Pre-queue randomization at start | Queue-it (H), Ticketmaster, Cloudflare random mode | Batch shuffle at T0; defeats "arrive first" bots |
| Signed tokens validated at edge (HMAC or JWT) | Queue-it (HMAC-SHA256 shared secret), AWS (RS256 JWT), Cloudflare/Fastly | Origin never calls queue backend; public-key JWT avoids secret distribution |
| Position expiry + reclaim throughput | AWS VWR IncSCQP | Compensate for no-shows so effective outflow matches target |
| Fail-open connector | Queue-it v5 Direct Pass (H) | Availability of customer site > queue strictness |
| Cell/segment per customer subdomain | Queue-it (H) | Blast-radius control; dedicated cells for mega-events |
| Edge-cached waiting page and status | AWS VWR (CloudFront caching of serving_num), Fastly, Cloudflare | Polling load moved to CDN |

---

## 5. Implications for our design (INFERRED, for the architecture phase)
1. **Separate the data plane (QueueFront-equivalent + flow controller + edge verification) from the control plane (admin, config, analytics).** Queue-it clearly does this. Config flows one way (control → data/edge), and the data plane survives control-plane outages.
2. **Model admission as a rate-driven serving pointer** per waiting room, advanced by a single-owner controller (lease-based leader per waiting room). Nodes read it with bounded staleness.
3. **Avoid single hot keys**: lease position ranges per node, or use Redis `INCRBY` for blocks. Persist queue items asynchronously (Queue-it uses DynamoDB; for our stack Redis is the hot store and PostgreSQL/stream is the durable store; this needs an ADR).
4. **Make every node stateless and every visitor re-identifiable from signed cookies/tokens** (Queue-it's redundant-cookie pattern).
5. **Cell architecture from day one**: per-tenant hostname → cell routing, with the ability to pin a mega-event to a dedicated cell.
6. **Fail-open edge/SDK connectors** with a local HMAC (or asymmetric JWT) check and no backend call on the hot path.
7. **Batch randomization at sale start** for scheduled rooms. Pre-queue entries get no position until T0.
8. **Analytics off the hot path** via a stream (Kinesis-equivalent: Redis Streams/RabbitMQ streams/Kafka) into a search/OLAP store.

---

## 6. Source references
Queue-it (first-party)
- SE Radio 700 (Sarooghi): https://se-radio.net/2025/12/se-radio-700-mojtaba-sarooghi-on-waiting-rooms-for-high-traffic-events/ (also https://www.audible.co.uk/podcast/Software-Engineering-Radio-the-podcast-for-professional-software-developers/B08K5ZG78X , https://new.zeno.fm/podcast/software-engineering-radio-the-podcast-for-professional-software-developers-9nwfuc/episodes/se-radio-700-mojtaba-sarooghi-on-waiting-rooms-for-high-traffic-events)
- Smooth Scaling ep017: https://queue-it.com/smooth-scaling-podcast/ep017-virtual-waiting-room-architecture/ ; YouTube https://www.youtube.com/watch?v=vgneUcaiiGU ; Apple https://podcasts.apple.com/za/podcast/queue-its-virtual-waiting-room-system-design-with/id1809948086?i=1000739246191
- Smooth Scaling ep002: https://queue-it.com/smooth-scaling-podcast/ep002-simple-is-scalable/
- Smooth Scaling ep001: https://queue-it.com/smooth-scaling-podcast/ep001-design-for-failure/
- Smooth Scaling ep003 (load testing): https://queue-it.com/smooth-scaling-podcast/ep003-load-testing/
- Smooth Scaling ep004: https://queue-it.com/smooth-scaling-podcast/ep004-designing-features-for-scale/
- Smooth Scaling ep006: https://queue-it.com/smooth-scaling-podcast/ep006-costs-of-scaling-for-peak-traffic/
- Smooth Scaling ep023: https://queue-it.com/smooth-scaling-podcast/ep023-autoscaling-in-production/
- Smooth Scaling (Usman Mir, multi-cloud): https://share.transistor.fm/s/8b514524
- Podcast index: https://queue-it.com/smooth-scaling-podcast/ ; feed https://feeds.transistor.fm/smooth-scaling-system-design-for-high-traffic
- AWS APN blog (co-authored by Sarooghi): https://aws.amazon.com/blogs/apn/how-to-manage-peak-traffic-on-aws-using-queue-its-virtual-waiting-room ; mirror https://aws-news.com/article/2026-02-19-how-to-manage-peak-traffic-on-aws-using-queue-its-virtual-waiting-room
- High Availability white paper: https://queue-it.com/media/vm3ol1li/queue-it-high-availability-white-paper.pdf
- Load Test white paper: https://queue-it.com/media/dscpm3ih/queue-it-load-test-white-paper.pdf ; index https://queue-it.com/white-papers/
- Security/Privacy/Availability FAQ: https://queue-it.com/blog/security-privacy-availability-faqs/
- Trust center: https://queue-it.com/trust-center/security/
- Design for failure blog: https://queue-it.com/blog/design-for-failure-developer-perspective/
- Lessons from 150k+ hours: https://queue-it.com/blog/virtual-waiting-room-lessons-learned/
- Autoscaling challenges: https://queue-it.com/blog/autoscaling-challenges/
- COVID-19 preparedness (CTO, .NET/ECS/DynamoDB): https://queue-it.com/news/covid-19-preparedness-statement/
- Cookie statement: https://queue-it.com/cookie-statement-user/ ; https://queue-it.com/media/ok2fqdoj/cookie-statement-users.pdf
- What's new Aug 2025 (fail-open): https://www.queue-it.com/blog/whats-new-august-2025/
- Akamai EdgeWorkers connector: https://queue-it.com/blog/akamai-edgeworkers-waiting-room/
- Pre-queue / randomization: https://queue-it.com/pre-queue ; https://www.queue-it.com/blog/first-in-first-out-randomization ; https://queue-it.com/product/scheduled/
- Rate-based queuing: https://queue-it.com/blog/rate-based-queuing/
- Proof of Work: https://queue-it.com/blog/proof-of-work-block-bad-bots/ ; bots docs https://queue-it.com/developers/bots-abuse-management/
- AWS waiting room retirement note: https://queue-it.com/aws-waiting-room
- Success stories: https://queue-it.com/success-stories/ingresso/ ; https://queue-it.com/success-stories/megatix/
- GitHub org: https://github.com/queueit ; QueueToken npm https://npmjs.com/package/@queue-it/queue-token ; Ruby SDK docs https://www.rubydoc.info/gems/queueit_knownuserv3/3.4.0/QueueIt/QueueUrlParams
- Jobs: https://relocate.me/denmark/copenhagen/queue-it/backend-developer-8022 ; https://meetfrank.com/jobs/queueit/software-engineer ; https://thehub.io/jobs/611f715de707123e51064766 ; https://careers.queue-it.com/jobs/5410804-platform-engineer ; https://careers.queue-it.com/jobs/5894713-senior-platform-engineer
- Akamai partner story: https://www.akamai.com/resources/partner-story/queue-it ; Akamai customer story PDF https://www.akamai.com/site/en/documents/customer-story/2025/queue-it.pdf

Comparable designs (third-party)
- AWS Virtual Waiting Room: https://github.com/aws-solutions/virtual-waiting-room-on-aws ; https://github.com/aws-solutions/virtual-waiting-room-on-aws/blob/main/docs/software-architecture.md ; https://github.com/aws-solutions/virtual-waiting-room-on-aws/blob/main/docs/developer-guide.md ; https://docs.aws.amazon.com/solutions/latest/virtual-waiting-room-on-aws/architecture-overview.html ; https://aws.amazon.com/blogs/compute/introducing-aws-virtual-waiting-room/
- Cloudflare: https://blog.cloudflare.com/building-waiting-room-on-workers-and-durable-objects/ ; https://blog.cloudflare.com/how-waiting-room-queues/ ; https://blog.cloudflare.com/waiting-room-random-queueing-and-custom-web-mobile-apps/ ; https://blog.cloudflare.com/understand-the-impact-of-your-waiting-rooms-settings-with-waiting-room-analytics/ ; https://developers.cloudflare.com/waiting-room/reference/waiting-room-cookie/ ; https://developers.cloudflare.com/waiting-room/about/
- SeatGeek: https://aws.amazon.com/blogs/architecture/build-a-virtual-waiting-room-with-amazon-dynamodb-and-aws-lambda-at-seatgeek/ ; https://newsletter.systemdesign.one/p/virtual-waiting-room ; https://www.infoq.com/presentations/ticketing-system-virtual-waiting-room/
- Shopify: https://shopify.engineering/surviving-flashes-of-high-write-traffic-using-scriptable-load-balancers-part-i ; https://shopify.engineering/surviving-flashes-of-high-write-traffic-using-scriptable-load-balancers-part-ii
- Fastly: https://www.fastly.com/documentation/solutions/tutorials/compute/stateful-waiting-room/ ; https://www.fastly.com/blog/building-scalable-waiting-rooms-with-fastly-compute ; https://www.fastly.com/documentation/solutions/starters/compute-starter-kit-javascript-queue/
- Akamai VP Cloudlet: https://techdocs.akamai.com/property-mgr/reference/ga-visitor-prioritization ; https://www.akamai.com/content/dam/site/en/documents/brief/2021/visitor-prioritization-cloudlet-product-brief.pdf ; https://techdocs.akamai.com/delivery-mgr-rules/docs/visitor-prioritization-queueit
- Ticketmaster: https://business.ticketmaster.com/smart-queue/ ; https://blog.ticketmaster.com/what-is-ticketmaster-smart-queue/
- Reverse-engineering blogs (unverified, THIRD-PARTY): https://blog.crawlex.net/blog/queue-it-architecture/ ; https://blog.crawlex.net/blog/aws-virtual-waiting-room/ ; https://blog.crawlex.net/blog/cloudflare-waiting-room-internals/
- DynamoDB background: https://www.usenix.org/system/files/atc22-elhemali.pdf
