# 00 — Executive Summary

**Status:** research complete. **Architecture revision 3 approved on 2026-12-20**; decisions D1–D20 resolved. The product is named **Flowgate**; its UI uses **HeroUI** ([doc 45](45-ui-ux-design.md)). **No implementation has been done; it starts only on your explicit go-ahead.**

## What Queue-it is, architecturally

Queue-it is a **redirect-based, out-of-band waiting room**. It is not a proxy. Its main design choices:

- **The connector checks visitors without calling Queue-it.** A small connector runs in the customer's server or CDN edge. It verifies an HMAC-SHA256 `queueittoken` and an HMAC session cookie locally. Only visitors who must wait are 302-redirected to `{customer}.queue-it.net`. **CONFIRMED-CODE**
- **The waiting room runs on Queue-it's own servers.** The tier is **"QueueFront"**: stateless .NET services on AWS ECS/EC2. Queue state lives in **DynamoDB**, and **"flow managers"** coordinate admission through DynamoDB, deliberately accepting **eventual consistency**. **CONFIRMED-DOC**
- **Admission is rate-based.** Operators set a maximum outflow in visitors per minute. Scheduled sales randomize the pre-queue "like a raffle" at start time and then admit first-in-first-out. A safety-net mode wakes the queue only when traffic spikes. **CONFIRMED-DOC**
- **The infrastructure is isolated in cells.** There are 4 AWS regions with at least 3 availability zones each. Customers are grouped into at least 3 cells ("segments") per region by subdomain, and high-risk queues get dedicated hardware. **CONFIRMED-DOC**
- **The admin side is separate from the queue side.** The control plane (GO portal, REST APIs, analytics) is separate from the data plane. Connectors pull versioned configuration and keep working on cached copies. Since 2025 the v5 connectors **fail open**: if Queue-it is unreachable, visitors go to the site. **CONFIRMED-CODE/DOC**
- **More details confirmed by the full transcripts and white paper (R4):**
  - **Flow managers:** they are a load-balanced pool. They aggregate request counts through a shared row (one node decides) or through an SNS broadcast, and release an "open window" of consecutive queue numbers about every 10 s. The window widens up to about 2× when visitors don't show up.
  - **Polling:** the queue page polls at a server-directed interval of about 30 s, backing off to 5 min under load.
  - **Degraded back ends:** the waiting room never releases visitors early when the customer's back end is struggling.
  - **Configuration storage:** PostgreSQL (RDS) holds the configuration.
  - **Regions:** eu-west-1, us-west-2, ap-northeast-1 and sa-east-1.
- **Still unknown or our inference** (labelled with confidence in [doc 10](10-queue-it-architecture-reconstruction.md)): the DynamoDB schema, how numbers are generated, the exact safety-net formula, and DR for live queue state.

## What we propose: Flowgate, Tazkarti's own waiting room

We keep Queue-it's proven principles and improve where the evidence shows weaknesses:

1. **Data plane** (connector, Front API, Flow Controller, Redis), separated from the **control plane** (NestJS Admin, PostgreSQL, config publisher, analytics). → ADR-0001
2. **Rate-based admission with two parts.**
   - A single, ever-increasing **eligibility threshold θ** per room: a visitor becomes eligible when their sort key `k ≤ θ`.
   - A **redeem token bucket** that hard-caps how many eligible visitors actually get in each second.
   - Options: no-show compensation, a concurrency cap, and later an outflow that adjusts automatically to checkout health. → ADR-0002
3. **Pre-queue randomization without a batch job at start time.**
   - Each pre-queue visitor gets a random key on entry. The key stays **encrypted until the sale starts**, so nobody can see or sell a good draw early.
   - At the start, the set is frozen in the same atomic operation that switches the room's phase. Later arrivals are first-in-first-out. → ADR-0007
4. **Queue polling served by the CDN.** The CDN caches the room state for 1 second, and each visitor compares their own signed ticket with θ. 2M waiting visitors put almost no load on our servers. → ADR-0006
5. **Admission tokens signed with Ed25519, with key IDs.** Connectors can verify admission but cannot forge it, and keys rotate cleanly. Queue-it instead shares one HMAC secret with every connector. → ADR-0005
6. **Redis holds the live queue state, one Redis primary per room** (rev 3: self-run Valkey + Sentinel in the on-prem DC). Each room is pinned to its own Redis primary, not Redis Cluster, so each queue operation is one atomic script. **PostgreSQL** is the system of record, with checkpoints every second and a log of each visitor's outcome. **RabbitMQ** carries Tazkarti domain events (sold out, order completed, checkout health); **BullMQ** runs background jobs. Neither is on the hot path. → ADR-0003, 0013
7. **One connector core** with adapters for Fastify/NestJS, the gateway and the edge, plus shared test vectors. Queue-it's separate connector versions drifted apart. → ADR-0008
8. **One queue place per Tazkarti account**, optional or required per room. The account is bound into the admission token, which makes bot-based scalping much harder. → ADR-0014
9. **The front-end service is built in plain Fastify** (not NestJS), with a benchmark gate. If it fails the gate, only that service is rewritten in Go. → ADR-0004

## Quality process
- **Research:** four parallel research streams covering the SDK source code, product documentation, infrastructure, and full primary-source transcripts.
- **Independent review:** an architecture reviewer found 4 critical and 11 major issues in the first draft. **All have been addressed in revision 2.** See [90 – review log](90-review-log.md).
- **Your decisions (revision 3):**
  - scale up to 2M waiters per room;
  - **Kubernetes on-premises in the Huawei DC in Egypt**, with **Cloudflare** added in front (no CDN today) and **self-run Valkey + Sentinel**;
  - app-middleware connector; Fastify with a benchmark gate;
  - login required for hot rooms; PostgreSQL analytics first; fail closed for on-sales; no pre-queue position;
  - `queue.tazkarti.com`; **native mobile queue screens**; push/SMS in phase 3; Turnstile.

  New ADRs: [ADR-0015](adr/ADR-0015-on-prem-hosting-and-edge.md) (on-prem + edge) and [ADR-0016](adr/ADR-0016-native-mobile-queue.md) (native mobile).

## Where to start reviewing
1. [doc 20](20-requirements-and-capacity.md): **confirm the scale assumptions**, because everything is sized from them.
2. [doc 30](30-proposed-architecture.md) §4: the core admission algorithm.
3. [doc 70](70-risks-unknowns-open-decisions.md) §1: all decisions D1–D20 (resolved).
5. [doc 45](45-ui-ux-design.md): UI/UX design and HeroUI mockups.
4. [ADRs](adr/README.md): approve, reject or amend each one.
