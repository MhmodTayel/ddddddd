# ADR-0001 — Separate the data plane from the control plane
**Status:** Accepted (architecture revision 3 approved 2026-12-20) · **Date:** 2026-12-20

## Context
- Queue traffic is bursty and latency-critical: up to 50k enqueues/s, and 2M waiters.
- Admin, configuration and analytics traffic is low-volume and correctness-critical.
- An admin outage must never stop admission. An admission storm must never block the "pause room" button.

## What Queue-it does
- GO portal and api2 REST (behind API Gateway) are separate from QueueFront, the flow managers and DynamoDB. **CONFIRMED-DOC** (R3 §2).
- Connectors keep working on cached or stale config. **CONFIRMED-CODE** (R1 §5).
- The Management API is limited to 10 requests per minute per event. **CONFIRMED-DOC** (R4 #23).
- Queue-it: "admin platform is completely detached from our end-user-facing queue service". **CONFIRMED-DOC** (R4 #30).

## Options
1. A single NestJS application with modules.
2. **Separate deployables with a one-way config flow.** ✅
3. Separate deployables sharing one database.

## Proposed decision
Option 2:
- **Data plane:** connector core, Front API, Flow Controller and Redis. Separate deployments and scaling.
- **Control plane:** NestJS Admin API, PostgreSQL, Publisher and analytics.
- They communicate only through **signed, versioned snapshots** (control → data) and **event streams** (data → control).
- The data plane never queries PostgreSQL synchronously.

## Consequences
- **+** Independent scaling and failure isolation. Lets the hot path use a different runtime (ADR-0004).
- **−** Two deployables and a snapshot contract to version. Config changes take effect after about 1 s instead of immediately.
