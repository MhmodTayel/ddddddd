# ADR-0014 — Layered bot defence with identity-bound queue places
**Status:** Proposed 🔶 · **Date:** 2026-12-20

## What Queue-it does
- Bot defences: Proof-of-Work, CAPTCHA (3 options), Traffic Access Rules (≤100), unique enqueue keys, invite-only rooms, IP binding, visitor-session linking, Verify Action, and Akamai Bot Manager integration. **CONFIRMED-DOC/CODE**.
- Queue-it's architect notes that "most traffic is from bots". **CONFIRMED-DOC**.

## Proposed decision
Layers, in order:
1. CDN/WAF.
2. Access rules.
3. Adaptive PoW.
4. Turnstile/CAPTCHA, per room.
5. **Tazkarti identity binding (one place per account), optional or required per room.**
6. Invite tokens for presales.
7. Abuse analytics with operator bulk actions.

The admission token carries the identity hash, and the connector checks it against the logged-in user. This replaces Queue-it's server-side Verify Action and so removes extra hot-path calls.

## Decision needed from you
- Should hot rooms *require* login before queueing?
- Are Tazkarti accounts identity-verified (e.g. national ID or Fan ID) for some event categories?
- Which CAPTCHA provider is acceptable: Turnstile, reCAPTCHA, hCaptcha, or none?
