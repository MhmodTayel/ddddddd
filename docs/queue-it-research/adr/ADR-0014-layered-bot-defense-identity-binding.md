# ADR-0014 — Layered bot defence with identity-bound queue places
**Status:** Accepted (architecture revision 3 approved 2026-12-20) · **Date:** 2026-12-20

## What Queue-it does
- Bot defences: Proof-of-Work, CAPTCHA (3 options), Traffic Access Rules (≤100), unique enqueue keys, invite-only rooms, IP binding, visitor-session linking, Verify Action, and Akamai Bot Manager integration. **CONFIRMED-DOC/CODE**.
- Queue-it's architect says that "maybe 90% could be bots" at peaks, and that some rooms see more than 98% bad traffic. **CONFIRMED-DOC** (R4).
- WAF rules limit requests per Queue ID regardless of IP. Challenge payloads change per event. **CONFIRMED-DOC** (R4).

## Proposed decision
Layers, in order:
1. CDN/WAF.
2. Access rules.
3. Adaptive, memory-hard PoW, used as a cost and rate limiter.
4. Turnstile/CAPTCHA, risk-based only, with a timeout and fail policy.
5. **Tazkarti identity binding (one place per account), optional or required per room.**
6. Invite tokens for presales.
7. Abuse analytics with operator bulk actions.

**Identified rooms:** the admission token carries the identity hash, and the connector checks it against the logged-in user. **Anonymous on-sale rooms:** the admission `jti` is consumed once, server-side, at first use. Together these replace Queue-it's server-side Verify Action, with calls only at the outflow rate. A shared session cookie in an anonymous room is a documented residual risk.

## Decision needed from you
- Should hot rooms *require* login before queueing?
- Are Tazkarti accounts identity-verified (e.g. national ID or Fan ID) for some event categories?
- Which CAPTCHA provider is acceptable: Turnstile, reCAPTCHA, hCaptcha, or none?
