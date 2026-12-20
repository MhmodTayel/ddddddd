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

**Nothing here is Accepted yet.** Your answers to D1–D14 are recorded (rev 3); the ADRs move to Accepted when you approve the architecture. 🔶 marks the ADRs that still have open questions.

| ADR | Title | Status |
|---|---|---|
| [0001](ADR-0001-separate-data-and-control-plane.md) | Separate the data plane from the control plane | Proposed |
| [0002](ADR-0002-rate-based-admission-threshold.md) | Rate-based admission: monotonic eligibility threshold + redeem token bucket (rev 2) | Proposed |
| [0003](ADR-0003-hot-state-redis-durable-postgres.md) | Room-pinned Redis primaries for hot queue state; PostgreSQL as system of record (rev 3) | Proposed |
| [0004](ADR-0004-data-plane-runtime.md) | Data-plane runtime: Fastify/TypeScript with a benchmark gate (Go fallback) | Proposed (D5 recorded) |
| [0005](ADR-0005-asymmetric-tokens.md) | Ed25519-signed tickets and admission tokens with key IDs; HMAC session cookie | Proposed |
| [0006](ADR-0006-cdn-cacheable-status-polling.md) | CDN-cacheable room state + client-side eligibility instead of per-visitor polling | Proposed (D3: Cloudflare) |
| [0007](ADR-0007-prequeue-random-sort-keys.md) | Pre-queue randomization via random sort keys assigned at entry | Proposed |
| [0008](ADR-0008-connector-core-and-adapters.md) | One connector core + adapters + conformance vectors; explicit fail policies | Proposed (D4: app middleware) |
| [0009](ADR-0009-flow-controller-leases.md) | Flow controller: single writer per room via fenced leases | Proposed |
| [0010](ADR-0010-versioned-config-snapshots.md) | Versioned, signed config snapshots; pull + notify distribution | Proposed |
| [0011](ADR-0011-analytics-off-hot-path.md) | Analytics off the hot path: Redis Streams → ClickHouse (PG aggregates as MVP) | Proposed (D8 recorded) |
| [0012](ADR-0012-cells-and-tenancy.md) | Cell-based deployment; single-tenant now, SaaS-ready model | Proposed (D7 recorded) |
| [0013](ADR-0013-messaging-roles.md) | Messaging roles: Redis Streams (hot), RabbitMQ (domain), BullMQ (jobs) | Proposed |
| [0014](ADR-0014-layered-bot-defense-identity-binding.md) | Layered bot defence with identity-bound queue places | Proposed (D6 recorded) |
| [0015](ADR-0015-on-prem-hosting-and-edge.md) | On-prem Huawei DC on Kubernetes, Cloudflare edge, self-run Valkey/Sentinel | Proposed 🔶 (D15–D18) |
| [0016](ADR-0016-native-mobile-queue.md) | Native mobile queue screens over the same Front API | Proposed 🔶 (D19) |
