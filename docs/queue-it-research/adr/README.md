# Architecture Decision Records

Format: each ADR has these sections:
- Context
- What Queue-it does (with evidence label)
- Options considered
- Proposed decision
- Consequences
- Open questions

**Statuses:**

| Status | Meaning |
|---|---|
| Proposed | Awaiting your review |
| Accepted | You approved it |
| Rejected | You turned it down |
| Superseded | Replaced by a later ADR |

**All ADRs were accepted on 2026-12-20** when you approved architecture revision 3. Implementation still needs a separate go-ahead.

| ADR | Title | Status |
|---|---|---|
| [0001](ADR-0001-separate-data-and-control-plane.md) | Separate the data plane from the control plane | Accepted |
| [0002](ADR-0002-rate-based-admission-threshold.md) | Rate-based admission: monotonic eligibility threshold + redeem token bucket (rev 2) | Accepted |
| [0003](ADR-0003-hot-state-redis-durable-postgres.md) | Room-pinned Redis primaries for hot queue state; PostgreSQL as system of record (rev 3) | Accepted |
| [0004](ADR-0004-data-plane-runtime.md) | Data-plane runtime: Fastify/TypeScript with a benchmark gate (Go fallback) | Accepted |
| [0005](ADR-0005-asymmetric-tokens.md) | Ed25519-signed tickets and admission tokens with key IDs; HMAC session cookie | Accepted |
| [0006](ADR-0006-cdn-cacheable-status-polling.md) | CDN-cacheable room state + client-side eligibility instead of per-visitor polling | Accepted |
| [0007](ADR-0007-prequeue-random-sort-keys.md) | Pre-queue randomization via random sort keys assigned at entry | Accepted |
| [0008](ADR-0008-connector-core-and-adapters.md) | One connector core + adapters + conformance vectors; explicit fail policies | Accepted |
| [0009](ADR-0009-flow-controller-leases.md) | Flow controller: single writer per room via fenced leases | Accepted |
| [0010](ADR-0010-versioned-config-snapshots.md) | Versioned, signed config snapshots; pull + notify distribution | Accepted |
| [0011](ADR-0011-analytics-off-hot-path.md) | Analytics off the hot path: Redis Streams → ClickHouse (PG aggregates as MVP) | Accepted |
| [0012](ADR-0012-cells-and-tenancy.md) | Cell-based deployment; single-tenant now, SaaS-ready model | Accepted |
| [0013](ADR-0013-messaging-roles.md) | Messaging roles: Redis Streams (hot), RabbitMQ (domain), BullMQ (jobs) | Accepted |
| [0014](ADR-0014-layered-bot-defense-identity-binding.md) | Layered bot defence with identity-bound queue places | Accepted |
| [0015](ADR-0015-on-prem-hosting-and-edge.md) | On-prem Huawei DC on Kubernetes, Cloudflare edge, self-run Valkey/Sentinel | Accepted |
| [0016](ADR-0016-native-mobile-queue.md) | Native mobile queue screens over the same Front API | Accepted |
| [0017](ADR-0017-ui-stack-heroui.md) | UI stack: HeroUI v3 (web) and HeroUI Native (mobile); product name Flowgate | Accepted |
| [0018](ADR-0018-configurable-waiting-room-layouts.md) | Configurable waiting-room layouts: theme, drag-and-drop blocks, sanitized HTML templates (no customer JS) | Accepted |
