# ADR-0006 — CDN-cacheable room state + client-side eligibility
**Status:** Proposed 🔶 (CDN selection) · **Date:** 2026-12-20

## Context
At 2M waiters, per-visitor polling every 15 s is about 133k requests/s to the origin.

## What Queue-it does
- The queue page polls a per-queue-ID status endpoint. **THIRD-PARTY observation**.
- The polling interval is unknown.
- COMPARABLE: AWS VWR caches `serving_num` in CloudFront; Cloudflare refreshes every 20 s.

## Options
1. Per-visitor polling to the origin.
2. **Broadcast a room-state document cached at the CDN (1 s TTL); the client compares its signed ticket key with θ locally.** ✅
3. WebSocket or SSE push.

## Proposed decision
- Option 2, with adaptive poll intervals (5–15 s plus jitter), and an exact position endpoint that is rate-limited.
- Redeem stays an authoritative origin call.

## Consequences
- **+** Origin load no longer depends on queue size.
- **+** The state document can be signed so the edge and client can check it is authentic.
- **−** Requires a CDN.
- **−** θ is public, which is harmless.
- **−** Pre-queue "users ahead" is an estimate unless the visitor asks for the exact value.

## Decision needed from you
- Which CDN, if any, Tazkarti uses today: Cloudflare, CloudFront, Akamai or another?
