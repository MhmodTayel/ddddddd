# ADR-0015 — On-premises Huawei DC on Kubernetes, Cloudflare at the edge, self-run Valkey/Sentinel
**Status:** Proposed (your decisions D2, D3 and D-R recorded; D15–D18 still open) · **Date:** 2026-12-20

## What Queue-it does
- Runs on AWS in 4 regions with at least 3 AZs each, using managed services (DynamoDB, RDS PostgreSQL, ALB, SNS/SQS). **CONFIRMED-DOC** (doc 10).
- That is a SaaS choice. It does not mean a waiting room needs a public cloud.

## Context
- You decided (D2) that TWR runs on **Kubernetes in Tazkarti's on-premises Huawei data centre in Egypt**.
- Tazkarti has **no CDN today** (D3). You chose **Cloudflare**.
- There is no managed Redis on-prem. You chose **Valkey/Redis + Sentinel on Kubernetes**.

## Decision
1. **Edge:** Cloudflare in front of `queue.tazkarti.com`.
   - It serves the queue SPA, the 1 s `/state` cache (ADR-0006), WAF, rate limits and Turnstile (D14).
   - The origin accepts traffic **only from Cloudflare**, through Cloudflare Tunnel or an IP allowlist plus Authenticated Origin Pulls (mTLS) (D17).
   - Booking traffic on `tazkarti.com` is unaffected: the connector runs inside the app (D4).
2. **Compute:** Kubernetes in the Huawei DC.
   - A **dedicated data-plane node pool** (Front API, controllers), pre-provisioned for the expected peak plus 50 %.
   - HPA scales pods inside that pool; there is no node autoscaling to rely on.
3. **Room Redis:** a pool of **Valkey (or Redis OSS) primaries, each with one replica** in another failure domain.
   - Failover by **Sentinel** (3 per pool), managed by a Kubernetes operator.
   - Not Redis Cluster (ADR-0003).
   - Settings: dedicated nodes, no CPU limits, `min-replicas-to-write 1`, AOF `everysec` on replicas.
4. **PostgreSQL:** Patroni or CloudNativePG, with a primary, a synchronous standby and an optional read replica. WAL archives go to S3-compatible object storage.
5. **Keys:** HashiCorp Vault (transit), with an HSM if the DC has one.
6. **Object storage:** S3-compatible on-prem (MinIO or Huawei OceanStor).
7. **DR:** the design stays DR-ready (doc 60 §1.2), but **no DR site until D15 is decided**.

## Why this fits
- The hot path is already **cloud-neutral**: it uses no AWS-only service, unlike Queue-it's DynamoDB design (doc 30 §7.1).
- Cloudflare absorbs the 2M-poller load, so the on-prem origin only sees enqueue, redeem and cache misses (about 1 request/s per room for `/state`).
- Data stays in Egypt, apart from what passes through Cloudflare's edge (TLS terminates there; to be reviewed with legal, doc 50).

## Alternatives considered
| Option | Why not chosen |
|---|---|
| Public cloud region (rev 2 default) | Your decision D2 |
| Huawei Cloud CDN instead of Cloudflare | You chose Cloudflare; Turnstile and 1 s caching fit best |
| Redis Enterprise | Licence cost; Sentinel covers the need |
| Redis on VMs instead of Kubernetes | Viable fallback if pod latency is not steady in spike 1 |
| No CDN, larger origin | The origin would take about 400k–1M polling req/s and every bot flood |

## Consequences
- **+** Full control, data in Egypt, no cloud lock-in, no per-request cloud costs.
- **−** **No burst elasticity.** Capacity must be installed before the event (risk in doc 70 §2).
- **−** The team runs Redis/Sentinel, PostgreSQL HA, Vault and object storage. More on-call work; failover game days before every major on-sale.
- **−** Sentinel needs three independent failure domains (D16).
- **−** Without a DR site (D15), a full DC outage stops every queue. Rooms fail closed behind a static Cloudflare page, and signed tickets keep visitors' places.

## Open questions
- 🔶 D15 DR site · D16 failure domains · D17 Cloudflare plan and origin connection · D18 node headroom, uplink bandwidth, HSM, object storage.
