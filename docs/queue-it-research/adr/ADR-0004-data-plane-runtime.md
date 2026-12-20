# ADR-0004 — Data-plane runtime
**Status:** Accepted (architecture revision 3 approved 2026-12-20) · **Date:** 2026-12-20

## Context
- The Front API is the only CPU-heavy service: JSON, Ed25519 sign/verify, PoW verify, and one Redis round trip per request.
- The team's strength is TypeScript, NestJS and Fastify.
- The connector core must be TypeScript anyway, to run in Node apps and at the edge.

## What Queue-it does
About 95% of the code is C# on .NET Core on Linux. QueueFront runs on EC2 AMIs in auto-scaling groups behind ALBs; ECS and Fargate are also used. **CONFIRMED-DOC** (R4 #17).

## Options
1. **Plain Fastify (no NestJS) with Node cluster/pods** ✅ (proposed first).
2. NestJS on Fastify.
3. Go.
4. Rust.
5. .NET.

## Proposed decision
- Build the Front API in **plain Fastify + TypeScript**. Share types and the token library with the connector core.
- **Benchmark gate in Phase 0:** enqueue p99 < 50 ms at 50k/s using ≤ 40 vCPU, and redeem p99 < 50 ms.
- If the gate fails, reimplement **only the Front API** in **Go**. Lua scripts, contracts and test vectors carry over.
- Controller and Admin API stay in TypeScript (NestJS for Admin).

## Consequences
- **+** Fastest delivery with the current team.
- **−** Possibly 2–3× more compute than Go at peak, which is a cost and not a correctness issue.
- **−** A risk of GC-induced tail latency under burst.

## Decision needed from you
- Accept the gate approach?
- Or start directly in Go, if you have, or are willing to build, Go capability?
