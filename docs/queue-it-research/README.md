# Queue-it Research & Virtual Waiting Room Architecture

**Status:** 🟢 **Architecture revision 3 APPROVED (2026-12-20).** All decisions D1–D20 resolved; all ADRs accepted. Product name: **FlowGate**. UI: **HeroUI** ([doc 45](45-ui-ux-design.md)).
**No implementation has started yet. It starts only on your explicit go-ahead.**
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
| 45 | [UI/UX design](45-ui-ux-design.md) | FlowGate brand, screens, HeroUI component mapping, animations, mockups ([ui/mockups](ui/mockups/)) |
| — | [Diagrams](diagrams/) | Rendered views of the proposed FlowGate design: [high-level](diagrams/01-high-level.png) · [logical](diagrams/02-logical.png) · [low-level](diagrams/03-low-level.png) · [physical](diagrams/04-physical.png). Sources in `diagrams/src/` (HTML/CSS) |
| 40 | [Data model & API contracts](40-data-model-and-api.md) | Redis and PostgreSQL models, token formats, data-plane and control-plane APIs |
| 50 | [Security architecture](50-security-architecture.md) | Tokens, cryptography, anti-bot measures, threat model |
| 60 | [Scalability, infrastructure & deployment](60-scalability-infrastructure-deployment.md) | Scaling, cells, high availability and disaster recovery, observability, failure modes |
| 70 | [Risks, unknowns & open decisions](70-risks-unknowns-open-decisions.md) | The inputs we need from you before finalising |
| 80 | [Implementation roadmap](80-implementation-roadmap.md) | Phased plan only; no implementation yet |
| 90 | [Review log](90-review-log.md) | Independent review findings and how each was resolved |
| Ops | [Operations runbooks](runbooks/README.md) | Seven runbooks (mega on-sale, Valkey failover, controller incident, incident response, key rotation, backup and restore, release and deploy) plus a table of places where the code and these docs disagree. Every step is marked as checked against the repository or not yet run on a real cluster |
| Ops | [Theme porting guide](theme-porting-guide.md) | How Tazkarti moves the waiting-room themes it owns from Queue-it into FlowGate's theme, blocks or HTML layouts (Layouts phase 2), with a legal note, a worked example and a checklist |
| ADR | [Architecture Decision Records](adr/README.md) | One record per significant decision (all currently *Proposed*) |
| R1 | [research/01 – SDK/connector source analysis](research/01-sdk-connector-source-analysis.md) | Primary source: Queue-it's open-source connector code, with file:line citations |
| R2 | [research/02 – Product docs & APIs](research/02-product-docs-and-apis.md) | Documented behaviour, configuration, APIs, bot features |
| R3 | [research/03 – Infrastructure & comparable designs](research/03-infrastructure-and-comparable-designs.md) | Talks, podcasts, white papers; AWS, Cloudflare, SeatGeek and Shopify designs (snippet-based; partly superseded by R4) |
| R4 | [research/04 – Primary-source transcripts](research/04-primary-source-transcripts.md) | **Full read** of SE Radio #700, the Smooth Scaling episodes, the HA white paper and the API Swagger, plus a table of 30 corrections and confirmations |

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
- **First pass (R1–R3):** the session's network policy blocked queue-it.com, se-radio.net, aws.amazon.com and blog.cloudflare.com, so those sources came from search-engine summaries.
- **Second pass (R4):** after you approved a research network environment, these were **read in full**:
  - the SE Radio #700 transcript;
  - Smooth Scaling ep001–004, 006, 017 and 023;
  - the HA white paper (Sep 2026);
  - the security and availability FAQ;
  - the cookie statement;
  - the AWS APN blog;
  - the Queue-it REST API pages and the OpenAPI spec (`api2.queue-it.net/swagger/v2/swagger.json`);
  - two Cloudflare engineering posts.

  R4 corrected several earlier inferences. Where R4 and R3 disagree, **R4 wins**. Doc 10 marks corrected items **(R4)**.
- **Not read:** YouTube video content (no transcript extraction) and the podcast RSS (blocked).
- Queue-it's back-end source is **not public**. Everything about its internals beyond the connectors is CONFIRMED-DOC at best, and usually INFERRED.
- The research agents downloaded public SDK packages **for reading only**. Nothing was installed into any project and no application code was written.

- [`95-completion-report.md`](95-completion-report.md): what is built, what was verified, and the go-live gates (2026-12-21).
- [`96-flowgate-vs-queue-it.md`](96-flowgate-vs-queue-it.md): capability matrix with scores, architecture numbers, and the competitive roadmap (2026-12-22).
