# ADR-0006 — CDN-cacheable room state + client-side eligibility
**Status:** Accepted (architecture revision 3 approved 2026-12-20) · **Date:** 2026-12-20

## Context
At 2M waiters, per-visitor polling every 15 s is about 133k requests/s to the origin.

## What Queue-it does
- The queue page polls a per-visitor status API. **CONFIRMED-DOC (R4)**.
- The **server tells the page when to poll next**: about 30 s typically, backing off to around 5 min under load. On timeout the page keeps the last good answer. No WebSockets. **CONFIRMED-DOC (R4)**.
- COMPARABLE: AWS VWR caches `serving_num` in CloudFront. (A Cloudflare 20 s refresh was cited in R3 but not verified in R4.)

## Options
1. Per-visitor polling to the origin.
2. **Broadcast a room-state document cached at the CDN (1 s TTL); the client compares its signed ticket key with θ locally.** ✅
3. WebSocket or SSE push.

## Proposed decision
- Option 2, plus Queue-it's **server-directed poll interval**:
  - The state document carries `pollAfterSec`. It is 5–30 s normally, set by distance from θ (closer to the front means faster polling). The operator or the controller can raise it to 300 s under load.
  - Clients add jitter, and keep the last good state on errors.
  - An exact-position endpoint is available, rate-limited.
- Redeem stays an authoritative origin call.

## Cache hygiene (rev 2, review finding #15)
- The `/state` response is a **mandatory Ed25519 JWS**, and the SPA verifies it with a pinned key.
- CDN cache key = **path only** (query strings stripped).
- Unknown rooms are negatively cached as 404 for 30 s.
- The redeem bucket (ADR-0002) means that even a forged θ cannot cause over-admission.
- The client's poll interval is capped at `min(pollAfterSec, ETA/2, validity/3)`.
- The control plane rejects configs where `validity < max poll interval + CDN TTL + margin` (review finding #14).

## Consequences
- **+** Origin load no longer depends on queue size.
- **−** Requires a CDN.
- **−** θ is public, which is harmless.
- **−** Pre-queue "users ahead" is an estimate unless the visitor asks for the exact value.

## Decision needed from you
- ✅ Resolved (rev 3, D3): none today; **Cloudflare** will be added. Plan tier needed for a 1 s edge TTL (D17).
