# Queue-it Research & Virtual Waiting Room Architecture

**Status:** 🟡 RESEARCH + INITIAL PROPOSAL. **Awaiting architecture review and approval.**
**No implementation has started, and none will start without explicit approval.**
**Date:** 2026-12-20

This folder holds three things:
- research into how Queue-it's virtual waiting room works;
- a reconstruction of its architecture from public evidence;
- an initial architecture proposal for a Tazkarti-owned equivalent.

## How to read this

| # | Document | Purpose |
|---|---|---|
| 00 | [Executive summary](00-executive-summary.md) | One-page overview of the findings and the proposal, plus the decisions we need from you |
| 10 | [Queue-it architecture reconstruction](10-queue-it-architecture-reconstruction.md) | How Queue-it works, with an evidence label on every claim |
| 20 | [Requirements & capacity model](20-requirements-and-capacity.md) | Functional and non-functional requirements and sizing maths |
| 30 | [Proposed architecture](30-proposed-architecture.md) | Our design: diagrams, components, workflows, technology comparisons, Tazkarti integration |
| 40 | [Data model & API contracts](40-data-model-and-api.md) | Redis and PostgreSQL models, token formats, data-plane and control-plane APIs |
| 50 | [Security architecture](50-security-architecture.md) | Tokens, cryptography, anti-bot measures, threat model |
| 60 | [Scalability, infrastructure & deployment](60-scalability-infrastructure-deployment.md) | Scaling, cells, high availability and disaster recovery, observability, failure modes |
| 70 | [Risks, unknowns & open decisions](70-risks-unknowns-open-decisions.md) | The inputs we need from you before finalising |
| 80 | [Implementation roadmap](80-implementation-roadmap.md) | Phased plan only; no implementation yet |
| ADR | [Architecture Decision Records](adr/README.md) | One record per significant decision (all currently *Proposed*) |
| R1 | [research/01 – SDK/connector source analysis](research/01-sdk-connector-source-analysis.md) | Primary source: Queue-it's open-source connector code, with file:line citations |
| R2 | [research/02 – Product docs & APIs](research/02-product-docs-and-apis.md) | Documented behaviour, configuration, APIs, bot features |
| R3 | [research/03 – Infrastructure & comparable designs](research/03-infrastructure-and-comparable-designs.md) | Talks, podcasts, white papers; AWS, Cloudflare, SeatGeek and Shopify designs |

## Evidence legend (used throughout)

| Label | Meaning |
|---|---|
| **CONFIRMED-CODE** | Seen directly in Queue-it's published source code (connectors, SDKs, npm packages) |
| **CONFIRMED-DOC** | Stated in Queue-it documentation, blog, help centre, white paper, or by Queue-it engineers in talks or podcasts |
| **THIRD-PARTY** | Stated by a non-Queue-it source |
| **INFERRED (H/M/L)** | Our deduction, with confidence High, Medium or Low. Never treat these as fact. |
| **COMPARABLE** | A technique used by a *different* system (AWS, Cloudflare, SeatGeek, Shopify, Fastly). It supports an inference but says nothing about Queue-it itself. |

## Research method and limitations (read this)

- **Primary sources read directly:**
  - 9 KnownUser V3 connector repositories (JavaScript, Java, .NET, Python, PHP, Cloudflare, Akamai, Fastly, CloudFront);
  - the Android, iOS and React Native SDKs;
  - the `QueueToken` library;
  - the v5 `@queue-it/fastly` and `@queue-it/connector-javascript` npm packages;
  - the API v2 sample;
  - AWS's open-source Virtual Waiting Room.
- **Read only through search-engine summaries:** this cloud session's network policy blocks queue-it.com, queue-it.net, se-radio.net, aws.amazon.com and blog.cloudflare.com, so the following were read through summaries rather than in full:
  - Queue-it's docs, blog and help centre;
  - the High-Availability white paper;
  - the SE Radio #700 and Smooth Scaling ep017 transcripts;
  - the AWS APN blog;
  - the Cloudflare engineering blogs.
  
  The wording quoted from those sources may therefore differ slightly from the originals.
- **Most valuable follow-up reads** if you allow those hosts (or read them yourself):
  1. The SE Radio #700 transcript. It explains why DynamoDB's eventual consistency fits and describes a real incident.
  2. The Smooth Scaling ep017 transcript or video (https://www.youtube.com/watch?v=vgneUcaiiGU).
  3. The Queue-it High-Availability white paper (PDF).
  4. The live Swagger at `api2.queue-it.net`.
- Queue-it's back-end source is **not public**. Everything about its internals beyond the connectors is CONFIRMED-DOC at best, and usually INFERRED.
- The research agents downloaded public SDK packages **for reading only**. Nothing was installed into any project and no application code was written.
