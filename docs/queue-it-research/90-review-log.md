# 90 — Architecture Review Log

The user asked for a central architecture reviewer to validate the findings. This log records each review round and how its findings were resolved.

## Round 1 — Independent review of the first draft (2026-12-20)

The reviewer worked separately from the authors. It read every doc, ADR and research file and checked:
- **evidence integrity:** whether every CONFIRMED label is backed by research/01–04;
- **design soundness.**

| # | Severity | Finding | Resolution (rev 2) | Where |
|---|---|---|---|---|
| 1 | Critical | Enqueue and redeem Lua touched keys in several Redis Cluster slots (CROSSSLOT), so the "one round trip" claim was false | **Rooms are pinned to one non-cluster managed Redis primary**, so all of a room's keys, visitor items included, are co-located. The `qid` is deterministic for identified visitors (dedupe key = item key). | ADR-0003, doc 30 §3.4, doc 40 §1 |
| 2 | Critical | T0 race: a pod with a stale phase could issue a cohort key after T0, letting a visitor jump the queue | The enqueue Lua checks the phase **atomically** with key assignment, and redeem verifies cohort membership | ADR-0007, doc 30 §4.1 |
| 3 | Critical | Range-leased FIFO sequence broke strict FIFO and stalled θ on unissued numbers | **Dense `INCR`** inside the enqueue Lua; leasing removed | ADR-0003, doc 40 §1.1 |
| 4 | Critical | After a DR failover, `seq` restarted below θ, so new arrivals jumped the queue; the RPO claim was overstated | 1 s PostgreSQL checkpoint of `{θ, seqHWM, …}`; `seq` restarts at HWM + margin; outcome outbox; rooms come back paused; RPO restated honestly | doc 40 §1.4, doc 60 §1.2 |
| 5 | Major | θ bounds did not bound actual admissions (late or slow redeemers, resume, admit-all) | A **redeem token bucket** is the hard cap; compensation is net of outstanding eligible visitors; admit-all is a connector-config switch; N5 restated in terms of redeems | ADR-0002, doc 30 §4.2/4.5, doc 20 N5 |
| 6 | Major | The cohort key was visible before T0, so draws could be harvested and resold | **Commit-reveal:** `k` is encrypted under a per-room key that is published at T0 | ADR-0007, doc 40 §3.1 |
| 7 | Major | Fail-open for queued rooms contradicted the "never release early" principle | Active and scheduled rooms **always fail closed**; only dormant safety-net `try-pass` may fail open | doc 30 §4.8, ADR-0008, doc 60 §4 |
| 8 | Major | No anti-sharing in anonymous rooms | Single-use `jti` consume at first use; `Referrer-Policy: no-referrer`; residual risk documented | doc 30 §4.4, doc 50 §2, ADR-0014 |
| 9 | Major | Hot-slot and capacity maths wrong (`{R}` hash tag; 25–40k/s per shard < 50k/s) | Per-room ceiling stated honestly; pre-queue smoothed with Retry-After at no fairness cost; stateless pre-queue ticket as an escape hatch | doc 20 §3.3, doc 40 §1.3 |
| 10 | Major | Durability and fencing overstated (async replication could roll back the epoch) | `WAIT 1` on control writes; epoch from a PostgreSQL sequence; CAS on θ; `redis.call('TIME')` | ADR-0009, doc 30 §3.3 |
| 11 | Major | Concurrency cap not implementable with sliding sessions | Cap allowed only with fixed sessions or booking-service seat-lock signals | doc 30 §4.6 |
| 12 | Major | SHA-256 PoW gives GPUs and ASICs a large advantage; nonce key missing | Memory-hard PoW used as a cost and rate limiter; IP-prefix binding; nonce key on the room instance; per-event parameters | doc 50 §4, doc 40 §1.1 |
| 13 | Major | Turnstile called synchronously on every enqueue | Risk-based only, with timeout and fail policy; included in the benchmark | doc 30 §7.10, doc 50 §4 |
| 14 | Major | Poll interval could exceed the validity window; pause consumed validity | Client cap `min(pollAfterSec, ETA/2, validity/3)`; config validation; validity measured from `max(t_eligible, lastResumeAt)` | doc 30 §3.5/§4.4, ADR-0006 |
| 15 | Major | `/state` could be cache-busted or poisoned; signature optional | Cache key = path only; negative caching; **mandatory** signed state verified in the SPA | ADR-0006, doc 40 §3.4 |
| 16 | Major | Headline docs stale against R4 | Swept doc 10 and doc 00 | doc 10, doc 00 |
| 17 | Minor | Labels stronger than the evidence (e.g. "confirmed absence"; unverified cookie names; paraphrased quotes) | Relabelled | doc 10, ADR-0003/0004/0007/0013/0014 |
| 18 | Minor | Target lost or open redirect at redeem | `tgt` in the ticket and the admission token; allowlist re-checked at redeem | doc 40 §3, doc 50 §2 |
| 19 | Minor | Several small defects | Pod-local inflow counters; HTTP-only connector config plus baked bootstrap; App/Universal Links; double-queue exemption and token-lost fallback designed; no-show compensation moved to Phase 1; `ZRANGE` syntax; θ example; integer keys | docs 30/40/80 |
| 20 | Minor | Over-engineered for one company | v1 simplified: one region and one cell, room-pinned Redis, PostgreSQL aggregates, one Fastify adapter. Cells, ClickHouse and Go remain gated options. | ADR-0011/0012, doc 60 §1.1 |

**Items the reviewer rated solid** (unchanged):
- the control/data-plane split with signed last-known-good snapshots;
- Ed25519 with `kid`;
- the CDN-cached state with server-directed polling;
- the fenced single decider per room;
- keeping messaging off the hot path;
- the connector core with conformance vectors;
- the incident lessons that were adopted.

## Round 2 — Your decisions (revision 3, 2026-12-20)

You answered D1–D14 plus three follow-ups. Changes made:

| Decision | Change | Where |
|---|---|---|
| D2 on-prem Huawei DC on Kubernetes | Topology, DR and scaling rewritten for on-prem; managed services replaced by Valkey + Sentinel, Patroni/CloudNativePG, Vault and S3-compatible storage; pre-provisioned capacity | doc 60 §1–§2, doc 30 §3.4/§7.1/§7.11, doc 40 §1, ADR-0003, **ADR-0015** |
| D3 no CDN → Cloudflare | Cloudflare named as the edge; origin locked to Cloudflare | doc 60, ADR-0006/0015 index |
| D12 native mobile queue screens | WebView/deep-link flow replaced by a native protocol over the same Front API | doc 40 §4, **ADR-0016** |
| DR site not decided | v1 single-site but DR-ready; RTO stated honestly | doc 60 §1.2, doc 70 D15 |
| Failure domains to be checked | New open item | doc 70 D16 |
| Others (D1, D4–D11, D13, D14) | Matched the proposed defaults; recorded | doc 70 §1.1 |

New open questions: D15–D19. New risks: on-prem elasticity, self-run HA operations, Sentinel quorum, single site, mobile timeline (doc 70 §2).

## Round 3 — Approval, product name and UI (2026-12-20)

- **You approved architecture revision 3.** All ADRs moved to Accepted.
- **D15–D19 resolved** with the proposed defaults (doc 70 §1.2).
- **Product name:** first "Gatra" (gate + traffic), then renamed by you to **Flowgate** the same day. Applied everywhere, including protocol identifiers: `flowgate:{R}:` Redis keys, `X-Flowgate-*` headers, `flowgate_token`, `flowgate_s_{rid}` cookie, `flowgate.*` events.
- **UI:** HeroUI. I checked the official docs (heroui-inc/heroui repository, commit `d2fc264`) and npm (`@heroui/react@3.2.9`) and wrote **ADR-0017** and **doc 45**. Six mockups were rendered with the real components.
- Findings from the docs that shaped the design:
  - v3 needs React 19 + Tailwind v4;
  - v3 removed `Navbar`;
  - HeroUI Native has no progress components;
  - the measured mockup bundle size led to a queue-page budget.

## Round 4 — Implementation go-ahead (pending)

## Implementation review (architect, before coding) — 2026-12-20

| # | Severity | Finding | Resolution | Where |
|---|---|---|---|---|
| 21 | Critical | FIFO keys `k = 2^53 + seq` cannot be represented: Lua numbers, Redis ZSET scores and JavaScript numbers are IEEE-754 doubles, exact only up to 2^53, so `2^53 + 1` rounds to `2^53` and FIFO keys would collide and mis-order. | Key space shifted one bit down: cohort `k ∈ [0, 2^52)`, FIFO `k = 2^52 + seq`. Every key and θ stays < 2^53, exact in every runtime; θ becomes a plain JSON number. Cohort collision probability for 2M entries ≈ 4×10⁻⁴; ties break by `qid` (ZSET lexicographic order), so ordering stays deterministic. | doc 30 §4, doc 40 §1/§3, ADR-0007, low-level diagram |
| 22 | Major | A memory-hard PoW is also memory-hard to **verify**; doc 60 called verification "one hash; trivial". At the 50k/s enqueue burst, even 1 ms per verification means ~50 CPU-seconds per second. | PoW parameters capped (`scrypt`, N = 1024, r = 8, p = 1 ≈ 1 ms verify; `POW_PARAMS` in the contract). Difficulty is adaptive and PoW is off for low-risk rooms. The benchmark gate (spike 1) measures the real cost before launch. | contract.ts, ADR-0014 |
| 23 | Minor | No error code for enqueueing into a room that is not open yet (`idle` / `dormant`). | Added `ROOM_NOT_OPEN` (425). | contract.ts |
