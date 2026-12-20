# ADR-0012 — Cell-based deployment; single-tenant now, SaaS-ready model
**Status:** Proposed 🔶 · **Date:** 2026-12-20

## What Queue-it does
- Cell-based design: at least one dedicated subdomain and load-balancer entry per customer, and at least 3 segments per region. **CONFIRMED-DOC**.
- Dedicated hardware for high-risk queues. **CONFIRMED-DOC**.

## Proposed decision
- A **cell** is the unit of deployment: Front API pool, controllers and Redis Cluster.
- v1 runs one shared cell plus on-demand **dedicated cells** for mega on-sales.
- The data model carries a `tenant_id` and a `cell_id` from day one. SaaS features (billing, tenant self-service) are not built.

## Decision needed from you
- Is TWR **for Tazkarti only**, or will it be **offered to other businesses** later? This changes how much we invest in tenant isolation, per-tenant keys and domains, and quotas.
