# ADR-0013 — Messaging roles
**Status:** Accepted (architecture revision 3 approved 2026-12-20) · **Date:** 2026-12-20

## Context
The existing stack has RabbitMQ and BullMQ. The question is whether either belongs on the hot path.

## What Queue-it does
- SNS is the broadcast channel between flow-manager nodes. **CONFIRMED-DOC** (R4 #16).
- A message queue (probably SQS) buffers non-urgent writes.
- Kinesis feeds OpenSearch for statistics. **CONFIRMED-DOC**.

## Proposed decision

| Need | Technology |
|---|---|
| Hot-path events | Redis Streams (already a data-plane dependency) |
| Tazkarti domain integration (sold-out, order completed, health) | **RabbitMQ** |
| Non-real-time jobs (archive, reports, notifications) | **BullMQ** |
| Admission ticks and phase transitions | **Flow Controller** |

The Flow Controller owns admission ticks and phase transitions because they need 1 s precision and a single writer.

**Rejected:**
- Kafka/Redpanda for now: a new cluster for limited gain. Revisit for analytics replay at scale.
- NATS: no benefit over the current stack.
