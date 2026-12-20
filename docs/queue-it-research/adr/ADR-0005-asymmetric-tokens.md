# ADR-0005 — Ed25519-signed tickets/admission tokens with key IDs; HMAC session cookie
**Status:** Accepted (architecture revision 3 approved 2026-12-20) · **Date:** 2026-12-20

## Context
Admission must be verifiable at the connector with no I/O. It must also be unforgeable, and its keys must be rotatable.

## What Queue-it does
- Admission token: HMAC-SHA256 with a ~72-character shared customer secret, and no key ID. **CONFIRMED-CODE**.
- The same secret is used for the token, the cookie and the enqueue token.
- Comparisons are non-constant-time.
- Tokens can be replayed until `ts`.
- The enqueue token uses AES-256-CBC with an MD5-derived IV and a plain SHA-256 "signature". **CONFIRMED-CODE**.

## Options
1. HMAC shared secret (Queue-it).
2. **Ed25519 JWS + `kid`** ✅.
3. RS256 JWT.
4. PASETO v4.public.

## Proposed decision
- Tickets, admission tokens, config snapshots and enqueue (invite) tokens use **Ed25519 JWS**. Each artefact purpose has its own key, every key has a `kid`, and verifiers check against an allowlist of `alg` and `typ`.
- Admission tokens expire after about 3 minutes.
- The connector session cookie uses HMAC-SHA256 with a per-integration key carrying a `kid`, compared in constant time.

## Consequences
- **+** Connectors cannot forge admission, and rotation is easy.
- **−** Tokens are about 250 bytes; this is acceptable in a URL.
- **−** Connectors must cache the JWKS, with a fallback to a pinned key set.
