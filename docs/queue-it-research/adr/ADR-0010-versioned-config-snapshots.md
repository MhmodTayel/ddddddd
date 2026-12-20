# ADR-0010 — Versioned, signed config snapshots; pull + notify distribution
**Status:** Accepted (architecture revision 3 approved 2026-12-20) · **Date:** 2026-12-20

## What Queue-it does
- Integration config is versioned JSON pulled from `/status/integrationconfig/secure/{c}`: every 5 minutes in v3, or 60 s + 60 s stale-while-revalidate in v5.
- It can also be pushed to edge KV, using an HMAC-authenticated push.
- **CONFIRMED-CODE**.

## Proposed decision
- Publish **immutable, content-hashed, Ed25519-signed snapshots** for rooms (data plane) and integrations (connectors).
- Delivery uses an ETag pull (30 s) plus Redis pub/sub notification.
- Consumers keep the **last-known-good** snapshot and support **rollback** by version.
- Live operations (pause, outflow) go through the same snapshot path but under a fast lane, applied within one tick (≤ 1 s).

## Consequences
- **+** Reproducible, auditable and safe rollbacks; control-plane outages are harmless.
- **−** Changes are eventually consistent, taking at most about 1 s on the data plane and 30 s on connectors.

## Amendment (review H14)
*Architect-approved wording, taken from the `RoomConfigSnapshot` contract comment.*

- The push into Redis is a **compare-and-set on `version`** (`config-push.lua`): a newer version is never overwritten by an older or equal one, so concurrent publishes and late republishes cannot roll the data plane back.
- The Redis copy is **not signed**. Redis is inside the data-plane trust boundary: whoever can write it can already rewrite θ and the room state.
- PostgreSQL `room_config_version` stays the **signed system of record**.
