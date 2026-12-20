# ADR-0011 — Analytics off the hot path
**Status:** Accepted (architecture revision 3 approved 2026-12-20) · **Date:** 2026-12-20

## What Queue-it does
Kinesis → OpenSearch feeds real-time statistics; metrics are published per minute. **CONFIRMED-DOC/CODE**.

## Proposed decision
- Hot-path services `XADD` to capped Redis Streams with fire-and-forget semantics.
- An ingester batches the events into **ClickHouse**. The MVP alternative is per-minute aggregates in PostgreSQL, written by the controller.
- Live dashboards read the controller's tick metrics.

## Decision needed from you
- ClickHouse now, or the PostgreSQL aggregates MVP first?
- Does Tazkarti already have an analytics or OLAP platform we should feed instead?
