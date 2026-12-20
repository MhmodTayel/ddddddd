# ADR-0008 — One connector core + adapters + conformance vectors; explicit fail policies
**Status:** Accepted (architecture revision 3 approved 2026-12-20) · **Date:** 2026-12-20

## Context
The protected applications need minimal changes, and enforcement must happen server-side.

## What Queue-it does
- Runs many independent ports: .NET, Java, PHP, Python, JS, plus edge connectors. **CONFIRMED-CODE**.
- The ports have drifted apart and some have bugs: IP binding exists only in JS ≥3.7; the enum truthiness bug; Akamai matches on the token-bearing URL. **CONFIRMED-CODE**.
- The v5 "Direct Pass" path fails open; Verify Action fails closed. **CONFIRMED-CODE/DOC**.

## Proposed decision
- Ship a pure-TypeScript `flowgate-connector-core` with adapters:
  1. Fastify plugin and NestJS guard/middleware.
  2. Gateway (NGINX/OpenResty or a Node gateway).
  3. Edge worker.
- Ship a **language-neutral JSON test-vector suite** that every adapter must pass: tokens, cookies, trigger matching, decisions.
- Config reaches connectors over **HTTP only** (ETag pull plus optional SSE). Connectors never connect to data-plane Redis. Every adapter ships with a **baked bootstrap config**.
- **Active or scheduled rooms always fail closed.** Only the dormant safety-net `try-pass` path may fail open, which is Queue-it v5 parity (R4 #20).
- Every room and integration declares a **fail policy** (open or closed) for each failure point: config missing, try-pass timeout, JWKS unavailable.

## Decision needed from you
- Where do we intercept first: app middleware, gateway, or CDN edge? (doc 30 §6.1)
- Is there any non-Node app that needs protecting (PHP, Java)?
