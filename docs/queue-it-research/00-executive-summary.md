# 00 — Executive Summary

**Status:** research complete. The initial proposal is **awaiting your review. No implementation has been done or will be done until you approve.**

## What Queue-it is, architecturally

Queue-it is a **redirect-based, out-of-band waiting room**. It is not a proxy. Its main design choices:

- **The connector checks visitors without calling Queue-it.** A small connector runs in the customer's server or CDN edge. It verifies an HMAC-SHA256 `queueittoken` and an HMAC session cookie locally. Only visitors who must wait are 302-redirected to `{customer}.queue-it.net`. **CONFIRMED-CODE**
- **The waiting room runs on Queue-it's own servers.** The tier is **"QueueFront"**: stateless .NET services on AWS ECS/EC2. Queue state lives in **DynamoDB**, and **"flow managers"** coordinate admission through DynamoDB, deliberately accepting **eventual consistency**. **CONFIRMED-DOC**
- **Admission is rate-based.** Operators set a maximum outflow in visitors per minute. Scheduled sales randomize the pre-queue "like a raffle" at start time and then admit first-in-first-out. A safety-net mode wakes the queue only when traffic spikes. **CONFIRMED-DOC**
- **The infrastructure is isolated in cells.** There are 4 AWS regions with at least 3 availability zones each. Customers are grouped into at least 3 cells ("segments") per region by subdomain, and high-risk queues get dedicated hardware. **CONFIRMED-DOC**
- **The admin side is separate from the queue side.** The control plane (GO portal, REST APIs, analytics) is separate from the data plane. Connectors pull versioned configuration and keep working on cached copies. Since 2025 the v5 connectors **fail open**: if Queue-it is unreachable, visitors go to the site. **CONFIRMED-CODE/DOC**
- **The rest is our inference** (labelled with confidence in [doc 10](10-queue-it-architecture-reconstruction.md)): the position-allocation scheme, the flow-manager ownership model, and how often the queue page polls.

## What we propose (TWR — Tazkarti Waiting Room)

We keep Queue-it's proven principles and improve where the evidence shows weaknesses:

1. **Data plane** (connector, Front API, Flow Controller, Redis), separated from the **control plane** (NestJS Admin, PostgreSQL, config publisher, analytics). → ADR-0001
2. **Rate-based admission through a single, ever-increasing admission threshold θ per room.** A visitor is admitted when their sort key `k ≤ θ`. Options: no-show compensation, a concurrency cap, and later an outflow that adjusts automatically to checkout health. → ADR-0002
3. **Pre-queue randomization without a batch job at start time.** Each pre-queue visitor gets a random key on entry; the set is frozen at the start; later arrivals are first-in-first-out. → ADR-0007
4. **Queue polling served by the CDN.** The CDN caches the room state for 1 second, and each visitor compares their own signed ticket with θ. 2M waiting visitors put almost no load on our servers. → ADR-0006
5. **Admission tokens signed with Ed25519, with key IDs.** Connectors can verify admission but cannot forge it, and keys rotate cleanly. Queue-it instead shares one HMAC secret with every connector. → ADR-0005
6. **Redis Cluster** holds the live queue state; **PostgreSQL** is the system of record. **RabbitMQ** carries Tazkarti domain events (sold out, order completed, checkout health); **BullMQ** runs background jobs. Neither is on the hot path. → ADR-0003, 0013
7. **One connector core** with adapters for Fastify/NestJS, the gateway and the edge, plus shared test vectors. Queue-it's separate connector versions drifted apart. → ADR-0008
8. **One queue place per Tazkarti account**, optional or required per room. The account is bound into the admission token, which makes bot-based scalping much harder. → ADR-0014
9. **The front-end service is built in plain Fastify** (not NestJS), with a benchmark gate. If it fails the gate, only that service is rewritten in Go. → ADR-0004

## Where to start reviewing
1. [doc 20](20-requirements-and-capacity.md): **confirm the scale assumptions**, because everything is sized from them.
2. [doc 30](30-proposed-architecture.md) §4: the core admission algorithm.
3. [doc 70](70-risks-unknowns-open-decisions.md) §1: **14 decisions that need your input.**
4. [ADRs](adr/README.md): approve, reject or amend each one.
