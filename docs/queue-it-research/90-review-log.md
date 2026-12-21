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
- **Product name:** first "Gatra" (gate + traffic), then renamed by you to **FlowGate** the same day. Applied everywhere, including protocol identifiers: `flowgate:{R}:` Redis keys, `X-FlowGate-*` headers, `flowgate_token`, `flowgate_s_{rid}` cookie, `flowgate.*` events.
- **UI:** HeroUI. I checked the official docs (heroui-inc/heroui repository, commit `d2fc264`) and npm (`@heroui/react@3.2.9`) and wrote **ADR-0017** and **doc 45**. Six mockups were rendered with the real components.
- Findings from the docs that shaped the design:
  - v3 needs React 19 + Tailwind v4;
  - v3 removed `Navbar`;
  - HeroUI Native has no progress components;
  - the measured mockup bundle size led to a queue-page budget.

## Round 4 — Implementation go-ahead (2026-12-20)

- You authorized implementation, with Opus as architect and reviewer and Sonnet agents as implementers.
- Wave 1 is complete:
  - `@flowgate/protocol`: 50 tests.
  - `@flowgate/redis-scripts`: 31 integration tests on Valkey.
  - `apps/queue-page`: 81 tests. The first screen is 132.5 KB gzip JS against a 150 KB budget, and 12.5 KB CSS against 30 KB. It renders all three layout modes, and 18 screenshots were reviewed.

## Round 5 — Configurable waiting-room UI (2026-12-20)

- **Your requirement:** the waiting room UI is configurable from the FlowGate admin dashboard, as Queue-it's is, through an uploaded HTML template or drag-and-drop components, with logo and background upload and editable texts.
- **Decision: ADR-0018.**
  - There are three modes (theme, blocks, HTML), and all of them produce one versioned `LayoutDoc`.
  - It is published as immutable JSON on the assets CDN and referenced from the signed state document (`layoutRef`).
  - The queue page falls back to the default layout if anything is wrong.
- **Deliberate difference from Queue-it:**
  - Queue-it themes may contain JavaScript (CONFIRMED-DOC). FlowGate templates may not: the queue page holds visitor tickets on our domain.
  - Dynamic parts are slots instead.
- Queue-it's drag-and-drop editor: **not found in our sources**, so it is not claimed.
- **Changes:**
  - `layout.ts` contract; `RoomStateDoc.layoutRef`;
  - doc 40: `layout`, `layout_version` and `asset` tables, admin endpoints, the state example;
  - doc 45 §9; doc 50 threat row; doc 80 phases 1–2.

## Implementation review (architect, before coding) — 2026-12-20

| # | Severity | Finding | Resolution | Where |
|---|---|---|---|---|
| 21 | Critical | FIFO keys `k = 2^53 + seq` cannot be represented: Lua numbers, Redis ZSET scores and JavaScript numbers are IEEE-754 doubles, exact only up to 2^53, so `2^53 + 1` rounds to `2^53` and FIFO keys would collide and mis-order. | Key space shifted one bit down: cohort `k ∈ [0, 2^52)`, FIFO `k = 2^52 + seq`. Every key and θ stays < 2^53, exact in every runtime; θ becomes a plain JSON number. Cohort collision probability for 2M entries ≈ 4×10⁻⁴; ties break by `qid` (ZSET lexicographic order), so ordering stays deterministic. | doc 30 §4, doc 40 §1/§3, ADR-0007, low-level diagram |
| 22 | Major | A memory-hard PoW is also memory-hard to **verify**; doc 60 called verification "one hash; trivial". At the 50k/s enqueue burst, even 1 ms per verification means ~50 CPU-seconds per second. | PoW parameters capped (`scrypt`, N = 1024, r = 8, p = 1 ≈ 1 ms verify; `POW_PARAMS` in the contract). Difficulty is adaptive and PoW is off for low-risk rooms. The benchmark gate (spike 1) measures the real cost before launch. | contract.ts, ADR-0014 |
| 23 | Minor | No error code for enqueueing into a room that is not open yet (`idle` / `dormant`). | Added `ROOM_NOT_OPEN` (425). | contract.ts |

## Wave 1 review (architect) — 2026-12-20

| # | Severity | Finding | Resolution |
|---|---|---|---|
| 24 | Minor | SPEC `rank` used `ZCOUNT -inf (k-1)`, which is off by one | The implementation uses `(k` (strictly below k). SPEC to be corrected. |
| 25 | Minor | SPEC `cancel` incremented `cancelled` on retries | The implementation increments only when the status changes. Accepted. |
| 26 | Minor | A stale controller could acquire a free lease | The implementation checks `epoch < state.epoch → FENCED` first. Accepted. |
| 27 | Note | thetalog is trimmed by count. An old item whose log entry was trimmed maps to a later entry, so its booking window is slightly longer (lenient, never stricter). | `maxLogEntries` must cover `validityMs / tickMs` (e.g. 10 min at 250 ms = 2,400 entries). The Flow Controller (wave 2) sets it from room config. |
| 28 | Note | `RoomStateDoc` has no `exp`. | By design: the client uses `v` and `issuedAt` for staleness, and the CDN TTL is 1 s. Documented in doc 40 §3.4. || 29 | Major | The queue page needs room metadata (event title, venue, booking window), which no contract carries. The implementer added a provisional `GET /v1/rooms/{rid}/info`. | Wave 2: the architect adds `RoomInfo` to contract.ts, served from the published room snapshot and cached on the CDN. |
| 30 | Major | The booking-window deadline is not in the contract. The page counts from when it first sees eligibility, which can drift from the server's `max(tEligible, lastResumeAt) + validity`. | Wave 2: the `redeem` and `NOT_YET_ELIGIBLE` replies, or a per-ticket status call, return `eligibleUntil` computed in Lua from Redis TIME. |
| 31 | Minor | The layout URL was guessed as `layouts/{id}@{v}.json`. | Corrected to `layouts/{layoutId}/{version}.json` (ADR-0018). |
| 32 | Minor | `ALREADY_IN_QUEUE` (409, existing ticket) is treated as fatal in the join flow; PoW runs on the main thread. | Wave 2: return the existing ticket, which the page then resumes; PoW moves to a Web Worker. |
| 33 | Note | The Arabic copy has grammar to fix (for example "حوالي دقيقتان" → "حوالي دقيقتين"). | A native copywriter reviews it before launch (doc 45 §7). |

## Round 6 — Wave 2 and ready-made themes (2026-12-20)

- **Your request:** start wave 2, and reuse Queue-it's waiting-room themes as ready-made themes.
- **Decision:** FlowGate ships a **gallery of original ready-made themes** (`packages/layout-presets`). They cover the same page types and information as Queue-it's waiting rooms:
  - pre-queue, queue, post-queue and error;
  - progress, estimated wait, users ahead and last updated.
- **We do not copy Queue-it's theme files, images, text or distinctive designs.** They are Queue-it's (or its customers') copyrighted work, and shipping them inside our product would be infringement, whatever the licence a customer holds for use on Queue-it.
- Themes that **Tazkarti itself owns**, such as a custom theme Tazkarti designed for a Queue-it account, can be imported: their HTML/CSS goes through the HTML-template path (ADR-0018), with scripts removed and dynamic parts mapped to slots.
- **Wave 2 contracts:**
  - `RoomConfigSnapshot`, `IntegrationConfigSnapshot`, `RoomInfo`, `TicketStatusResponse` and `EnqueueResponse.existing` (fixes #29, #30, #32);
  - `queueUrl()`; the connector request signing (`connector-auth.ts`); `parseKeyring` with the `FLOWGATE_KEYS_*` env format;
  - schema `packages/db/migrations/0001_init.sql`;
  - Lua additions `ticket-status`, `publish-state` and the tick auto-schedule.

## Round 7 — Open items (2026-12-20)

| Item | Status |
|---|---|
| D16: DC failure-domain layout | **Open.** You will tell us once the DC team confirms. The design still assumes 3 failure domains; needed before phase 1 load tests. |
| Native apps on React Native? | **Open.** Native screens follow doc 45 §6 and the theme tokens either way; the HeroUI Native choice waits for this answer. |
| Arabic product name | **Decided:** "FlowGate" in Latin letters in the Arabic UI too. |

## Round 8 — Name casing (2026-12-20)

- **Your decision:** the product is **FlowGate**, with a capital G, everywhere (English and Arabic UI).
- Applied to:
  - every human-readable text: docs, ADRs, UI strings, logo wordmark, comments, conformance-vector descriptions;
  - the four architecture diagrams and six mockups, which were re-rendered.
- Machine identifiers stay lowercase so nothing breaks:
  - packages: `@flowgate/*`;
  - Redis keys: `flowgate:{R}:`;
  - headers: `x-flowgate-*`;
  - cookie and query names: `flowgate_token`, `flowgate_s_{rid}`;
  - env names: `FLOWGATE_*`.

## Wave 2 review: Front API (architect) — 2026-12-20

| # | Severity | Finding | Resolution |
|---|---|---|---|
| 34 | Minor | Auth failures, the ticket-status limit and the "no state" response had no error codes, so the implementation overloaded `INVALID_TICKET` and `RATE_LIMITED` and overrode HTTP statuses | Added `UNAUTHORIZED` 401, `TOO_MANY_REQUESTS` 429 (per-client limits) and `UNAVAILABLE` 503 (fail closed). `RATE_LIMITED` 425 stays for the redeem bucket only. |
| 35 | Major | `EnqueueRequest.idempotencyKey` is unused, so an anonymous visitor whose enqueue reply is lost cannot retry: the PoW nonce is single use (`CHALLENGE_FAILED`). | Wave 3: the PoW single-use key stores `idempotencyKey → qid`, so a replay with the same key returns the same place (doc 30 §4.1). Until then the page asks for a fresh challenge on retry, which costs a new place only if the first reply was lost. |
| 36 | Minor | kids share one JWKS namespace across key purposes | Documented in `.env.example`: use purpose prefixes. Keyring loading should reject cross-purpose duplicates (wave 3). |
| 37 | Minor | `consume` does not check that the calling integration is allowed for the room | Wave 3: check against the integration snapshot's rooms. |
| 38 | Note | Target allowlist matching uses same origin plus a path prefix (not a raw string prefix), which blocks `https://a.com.evil/` | Accepted. Better than the spec. |
| 39 | Note | Redis evidence: 1 command per enqueue, redeem, consume, status and state; 0 for challenge; 1 extra `MGET` per room on a cold cache | Meets the hard rule. |

## Wave 2 review: Flow Controller (architect) — 2026-12-20

| # | Severity | Finding | Resolution |
|---|---|---|---|
| 40 | **Major** | The per-room reveal key lives only in Redis. If a room's Redis data is lost **before T0**, the controller makes a new key, and every pre-queue ticket's encrypted `ke` becomes undecryptable. Those visitors could not be placed. | Wave 3: persist the reveal key in PostgreSQL (`room_secret`, encrypted at rest with a key-encryption key from Vault). The controller loads it at setup (`INSERT … ON CONFLICT DO NOTHING` + `SELECT`), and the Front API reads the same value. Restore never generates a new key when one exists. |
| 41 | Minor | Wiping a room's Redis keys also removes its `config` key. A fresh replica cannot run the room until the control plane republishes. | Wave 3: on setup, the controller restores a missing config from the latest `room_config_version` (same as `republishRoom`). |
| 42 | Note | Advance only counts while the phase stays `queue`, so resuming after a pause or T0 causes no catch-up burst. No-show compensation waits until a full validity window has been observed after failover. | Accepted: both prevent over-admission. |
| 43 | Note | `REDIS_WAIT_REPLICAS` is wired but untested locally (no replica) | Covered by spike 4 (Sentinel failover) |

## Wave 2 complete (architect) — 2026-12-20

- **Merged:** connector-core + connector-fastify, front-api, flow-controller, db, layout-presets, queue-page wave 2. All packages typecheck, lint is clean, and 447 tests pass. Queue page first screen: 134.2 KB gzip JS against a 150 KB budget, 12.6 KB CSS.
- **End-to-end smoke** (`pnpm --filter @flowgate/e2e smoke`, real services on the local stack): 15/15 steps pass. The flow is:
  - publish a room;
  - a pre-queue join, with the key hidden;
  - T0 on Redis time, then the reveal key is published;
  - a FIFO join gets `k = 2^52 + 1`, exact;
  - eligibility, then ticket status with a server deadline;
  - redeem;
  - the connector redirects to the queue, sets a cookie from the token, the cookie passes, and a replayed token is rejected;
  - a PostgreSQL checkpoint and an outcome row.
- **Ready-made themes:** 8 original presets (classic, stadium-night, concert, minimal, hero-banner, info-sidebar, partners, html-starter) with generated assets, AR/EN copy and WCAG-AA contrast tests.

| # | Severity | Finding | Resolution |
|---|---|---|---|
| 44 | Minor | HeroUI's `--muted` text colour is not themeable through `ThemeColors`, so contrast over background images is approximate | Wave 3: add an optional `muted` token to `ThemeColors` (contract) |
| 45 | Note | The real PoW Web Worker has not run against a live Front API in a browser | Wave 3: a Playwright e2e test of the queue page against the local stack |

## Wave 3 review: layout-service and admin API (architect) — 2026-12-20

Merged `@flowgate/layout-service` (126 tests) and `@flowgate/admin-api` (51 tests, including the
integration test against the real layout-service, Valkey, PostgreSQL and S3).

| # | Finding | Severity | Resolution |
|---|---------|----------|------------|
| 46 | Queue page never applied `theme.muted`, so server contrast checks judged a colour that was not rendered | minor | **Fixed**: `--muted` added to the page's `COLOR_VARS` |
| 47 | `partners` preset linked to `example.com`, which a real link allowlist rejects | minor | **Fixed**: links to `www.tazkarti.com`; test policy and `.env.example` no longer allow example.com |
| 48 | Operator actions (outflow, broadcast, layout move) would publish unrelated draft edits | major | **Accepted agent fix**: they derive the next version from the last *published* snapshot |
| 49 | `If-Match` on room PATCH is optional | minor | Open: the console must always send it; make it required (428) once the console lands. Needs a `PRECONDITION_REQUIRED` code in `admin.ts` |
| 50 | `RoomLive` has no "state published" flag; `/live` returns 404 instead | minor | Open: add `statePublished: boolean` to the contract in wave 4 |
| 51 | `/live`, commands and publish ignore `room.redis_instance` (default instance only) | major before multi-instance | Open: must be fixed before more than one Valkey instance is deployed |
| 52 | `audit_log` has no tenant column and no client IP | minor | Open (single tenant for now) |
| 53 | Layout publish is not atomic with S3 (orphan object possible after a commit failure) | minor | Accepted: objects are immutable and unreferenced orphans are harmless; add a sweeper later |
| 54 | `LayoutValidationResult.doc` is returned when the document parses but `ok` is false | note | Accepted: callers must check `ok` (the admin API does) |
| 55 | SVG `<style>` blocks are dropped, so class-coloured SVG logos lose their colours | note | Accepted for safety; documented for designers |

## Wave 3 review: deployment and CI (architect) — 2026-12-20

Merged Dockerfiles, Helm chart, platform examples, Cloudflare Terraform and GitHub Actions. Verified locally:
images build and run read-only with all capabilities dropped; `helm lint`/`template` and kubeconform pass;
Terraform validates. Nothing was applied to a real cluster, Cloudflare zone or Vault.

| # | Finding | Severity | Resolution |
|---|---------|----------|------------|
| 56 | admin-api had no production bundle; the image build read the `sharp` version from the wrong package | major | **Fixed**: `build` script (NestJS optional modules external), bundler `--copy` for migrations and preset assets, Dockerfile copies `presets/`. Image verified read-only: health, presets, layout from preset, image upload through `sharp` |
| 57 | Chart lacked `ADMIN_ALLOWED_LINK_HOSTS`, `ADMIN_TENANT_ID`, `PRESET_ASSETS_DIR` | minor | **Fixed** in `values.yaml` |
| 58 | Services do not support Valkey Sentinel (single `REDIS_URL`) | **blocker for HA** | Open: wave 4 must add ioredis `sentinels` config to front-api, controller and admin-api; blocks spike 4 (failover drill) |
| 59 | No room → Valkey instance routing (same as #51) | major before multi-instance | Open (wave 4) |
| 60 | Front API exposes no `/metrics` | major for ops | Open (wave 4): Prometheus metrics for RPS, latency, Lua errors, fail-closed responses |
| 61 | `helm upgrade` resets HPA `minReplicas` raised by the pre-scale job | operational | Documented: deploy freeze during on-sales (`infra/README.md` §3) |
| 62 | Node images are ~330 MB (base image) | minor | Accepted; distroless base can be evaluated later |
| 63 | Example Valkey chart uses Bitnami images (licence-restricted since 2025) | platform | Open for the platform team: mirror or use an operator |

## Wave 3 review: admin console, data-plane hardening, browser e2e (architect) — 2026-12-20

Merged `@flowgate/admin` (54 tests, 17 screenshots, all reviewed by the architect) and the data-plane
fixes. Whole repo after merge: 12 packages, 696 tests pass; smoke e2e 15/15; browser e2e 9/9
(real Chromium: PoW worker → pre-queue → T0 → waiting → your turn → target with verified token).

| # | Finding | Severity | Resolution |
|---|---------|----------|------------|
| 35 | Anonymous idempotent retry | major | **Fixed**: Lua order phase → dedupe → PoW; deterministic anonymous qid |
| 36 | Same kid in two keyrings | minor | **Fixed**: rejected at config load |
| 37 | Connector consume/cancel not room-scoped | major | **Fixed**: integration snapshot room list checked (401) |
| 40 | Reveal key lost with Valkey | major | **Fixed**: KEK-encrypted `room_secret` in PostgreSQL is the source of truth; restore tested by wiping Redis |
| 41 | Config not restored after Valkey loss | major | **Fixed**: latest `room_config_version` restored with `SET NX` |
| 45 | No browser e2e | major | **Fixed**: `pnpm --filter @flowgate/e2e browser` |
| 64 | Inspector checkboxes invisible on the drawer; times shown as `0:52` | minor | **Fixed** (HeroUI `secondary` variant; leading zeros) |
| 65 | Redeem bucket below 1 token (`burstSec × outflow < 60`) stalls redeem forever | major | Open: admin API and `buildRoomSnapshot` must reject it (wave 4) |
| 66 | Connector allowed-but-not-for-this-room returns 401 | minor | Open: add `FORBIDDEN` 403 to `ApiErrorCode` (wave 4) |
| 67 | Queue page reads the Front API URL at build time | minor | Open: runtime `config.json` so one build serves every environment |
| 68 | Room publish diff compares against the session start, not the published snapshot | minor | Open: add `publishedDraft` to `RoomDetail` |
| 69 | Admin console has no Arabic UI, no OIDC login, no Integrations/Visitors screens | planned | Wave 4 |
| 70 | Admin first-screen JS 308 KB gzip | minor | Accepted for an internal tool; split routes later |
| 71 | Controller discovers every published room in a shared database; tests run files serially | note | Accepted for dev; production uses one database per environment |

**Wave 3 complete.** Remaining before go-live: Sentinel support (#58), per-room Valkey routing (#51/#59),
`/metrics` (#60), bucket validation (#65), OIDC login, Arabic admin, then the load test and failover drill
on the real DC.

## Wave 4 review: connectors (architect) — 2026-12-20

Merged `@flowgate/connector-nestjs` (Express and Fastify platforms, 222 tests), the shared
`FlowGateConnector` class, shadow (log-only) mode in both adapters, and the integration guide
(`integration-guide.md`).

| # | Finding | Severity | Resolution |
|---|---------|----------|------------|
| 72 | A rule pointing at a room missing from the signed snapshot passed the visitor (`ignore`) | major (fail open) | **Fixed by architect**: queue path throws `UnknownRoomError` → 503 fail closed (shadow mode logs and continues). The publisher already refuses such snapshots, so this only triggers on a bad publish |
| 73 | `consumeFailPolicy: "open"` lets a verified, unexpired admission token through when consume fails | decision | **Accepted with limits**: the visitor has already passed the queue and holds a signed token valid for `admissionTtlSec`; fail-open here only weakens *single use*, not queue fairness. Default stays `closed`; mega on-sales must keep `closed` (runbook) |
| 74 | Shadow mode does not call consume/cancel (assumes consume ok) | note | Accepted: calling them would burn real tokens; documented in the guide |
| 75 | Package name differs from doc 30 (`@tazkarti/flowgate-connector`) | minor | Accepted: workspace name `@flowgate/connector-*`; the publish name is chosen when the private registry is set up |

## Wave 4 review: data-plane routing, metrics, admin API (architect) — 2026-12-20

| # | Finding | Severity | Resolution |
|---|---------|----------|------------|
| 51/59 | Rooms ignored `room.redis_instance` | major | **Fixed**: Front API, Controller and admin API route every room to its instance via `@flowgate/redis-pool` (in-memory directory; still one Redis round trip per data-plane request, asserted on the second instance) |
| 58 | No Sentinel support | blocker for HA | **Fixed in code**: Sentinel endpoints follow the primary (`READONLY` reconnect). Real failover drill: see HA review |
| 60 | No Front API metrics | major | **Fixed**: doc 60 §5.1 names on an internal-only port; Controller metrics renamed to the contract |
| 65 | Bucket below one token stalls redeem | major | **Fixed** in `buildRoomSnapshot` and the admin API (`bucket.capacity`) |
| 66 | Connector-room mismatch returned 401 | minor | **Fixed**: 403 `FORBIDDEN`; connector treats it as a configuration error |
| 49 | If-Match optional | minor | **Fixed**: 428 when missing |
| 50 | No "state published" flag | minor | **Fixed**: `RoomLive.statePublished`; `/live` returns 200 for an existing room without state |
| 52 | Audit had no IP/tenant | minor | **Fixed**: AsyncLocalStorage audit context fills both on every row |
| 68 | No published draft to diff against | minor | **Fixed**: `room_config_version.draft` |
| 76 | ioredis "Unhandled error event" for an unreachable instance | minor | **Fixed by architect**: pool always attaches an error listener (`onError` hook) |
| 77 | `bundle-smoke` lacked the KEK env; never checked `/metrics` | minor | **Fixed by architect**; all four bundles verified |
| 78 | A room pinned to an unconfigured instance gives admin 500 | minor | Accepted: the admin API refuses to pin to unknown instances, so this only follows a config removal; Controller logs and skips the room |
| 79 | Front API `/state` for an unknown room now 404 (was 503) | note | Accepted: correct per contract |
| 80 | Shared dev database accumulates test rooms; every local Controller restores them all | note | Accepted for dev (production: one database per environment); e2e cleanup can be added later |

## Wave 4 review: HA, drills, load, monitoring + architect fixes (2026-12-20)

Merged the local Sentinel topology (`pnpm infra:ha:up`), the gated Sentinel failover test, the
Valkey-kill and controller-kill drills, k6 scripts, queue-page runtime `config.json`, and Helm
ServiceMonitors / PrometheusRule (9 alerts) / two Grafana dashboards.

**Architect-run drill after fixes #81/#82 (Valkey primary killed, two runs):** all 7 invariants pass —
θ monotone; only 503s during the gap; recovery 8.1 s and 19.5 s (election 3.35 s); `/readyz` stays 200;
θ advances after recovery; 6/6 held eligible tickets redeem; no qid admitted twice (93–95 redeems checked
against PostgreSQL). Controller-kill drill (builder-run): takeover 3.3 s with lease TTL 3 s, 0 failures.
Local k6 smoke: 92,882 requests, 0 failures, enqueue p99 12.8 ms (one VM — not a capacity result).

| # | Finding | Severity | Resolution |
|---|---------|----------|------------|
| 81 | An enqueue acknowledged just before a primary crash is lost; redeem rejected the visitor's valid signed ticket | **major** | **Fixed by architect**: `redeem.lua` rebuilds a missing item from the verified, unexpired ticket (still one atomic call; `rebuilt` counter). Trade-off: an item cancelled and then lost comes back (rare, accepted). WAIT in the enqueue path was rejected: it would add a second round trip |
| 82 | `/readyz` pinged every Valkey instance and PostgreSQL: one failed instance would pull every pod out of service, taking down rooms on healthy instances | **major (blast radius)** | **Fixed by architect**: readiness = the room directory can answer; rooms on a failed instance fail closed per request. Drill invariant corrected and a test added |
| 83 | With one replica and `min-replicas-to-write 1`, a promoted primary refuses writes until the old node resyncs (8–19 s gap) | design | **Decision**: two replicas for on-sale / mega-room instances (doc 60 updated); one replica stays acceptable for small rooms. RTO target ≤ 30 s holds in both drills |
| 84 | Design-point load test needs a PoW solver at scale | open | Go-live gate on real hardware (precomputed solutions per challenge batch) |

## Wave 5 review: access rules, abuse analytics, identity (architect) — 2026-12-20

| # | Finding | Severity | Resolution |
|---|---------|----------|------------|
| 85 | `RoomInfo.captcha` cannot say "a rule may demand CAPTCHA" | minor | Accepted workaround: `/info` returns the site key whenever a `challenge` rule exists; the admin API should require a site key on rooms targeted by `challenge` rules (wave 5 console/API follow-up) |
| 86 | A rule republish that fails for one room is only logged | major | Open → wave 6: surface per-room republish failures in the response and retry in the background like room publishes |
| 87 | 200 rules per tenant cap (every rule rides in every snapshot) | note | Accepted |
| 88 | `challenge` rules are enforced at enqueue only (challenge has no captcha input) | minor | Accepted: enqueue is the gate that matters |
| 89 | Identity binding: most of it already existed (JWT, dedupe by idh, connector check, vectors) | note | Builder added the end-to-end test and documentation |

## Wave 5 review: safety net (architect) — 2026-12-20

Merged `try-pass.lua`, `inflow-flush.lua`, `safetynet.lua`, the Front API `try-pass` route, controller
hysteresis (activate/deactivate thresholds with `deactivateAfterMin`), and the connector's try-pass path.
`pnpm --filter @flowgate/e2e safetynet` passes 13 steps, including the dormant fail-open with a
3-minute `rt=timeout` session.

| # | Finding | Severity | Resolution |
|---|---------|----------|------------|
| 90 | Rooms that ended (phase `post`) stayed `published` with no `end_at`, so every controller led them forever. With 384 stale rooms in the dev DB, the local controller fell behind and new rooms returned `ROOM_NOT_OPEN` | **major** | **Fixed by architect**: when a room enters `post`, the runner caps `room.end_at` at now (once, idempotent), and discovery drops it after the existing 1 h grace. Test added. Stale local test rooms archived |
| 91 | Deviations accepted: try-pass tokens are not consumed (single-use doesn't fit an anonymous pass-through); new connector decision type `fail-closed`; `ConnectorRequest.ip` added; `PASS` for idle/pre/post dormant rooms; `FrontApiPort.tryPass` is required | note | Accepted; recorded for the contract owner |
| 92 | e2e stack put front metrics at frontPort+1000, which collided with the safety-net suite's controller port (19142) | minor | Fixed: front metrics port = frontPort+2000 (20xxx range) |
| 93 | Browser e2e logged a 404 for the optional `/config.json` | minor | Fixed: the suite writes `dist/config.json` the way production nginx does, so the runtime-config path is exercised. The suite also logs any ≥400 response |

## Wave 5 review: native attestation, clients, runbooks (architect) — 2026-12-20

Merged `@flowgate/attestation` (App Attest, Play Integrity; never throws: failure means a normal PoW),
`@flowgate/client-reference` (full ADR-0016 flow with vectors), `@flowgate/spa-client` (640 B gzip),
the mobile guide, seven runbooks and the theme-porting guide. Conflict with the access-rules merge
resolved: an `allow` rule still skips PoW (diff 0) and short-circuits attestation; enqueue checks
`requiredDiff` unless `allow`. smoke 15/15, browser 9/9, safetynet 13/13 after the merge.

| # | Finding | Severity | Resolution |
|---|---------|----------|------------|
| 94 | (Runbook F3) Restoring a checkpoint taken in `idle`/`pre` forced `paused`: the reveal key would publish and `resume` would skip the T0 cohort freeze | **major** | **Fixed by architect**: `restore.lua` takes an optional phase (ARGV[8]); the runner keeps `idle`/`pre`/`dormant`, live phases still come back paused. Lua test added, SPEC updated |
| 95 | (F14) Admin image built with `VITE_ADMIN_API_URL`, but the app reads `VITE_ADMIN_API`; `VITE_QUEUE_PAGE_ORIGIN` was not passed, so production would run in mock mode | **major** | **Fixed**: Dockerfile, `build.sh` and CI pass `VITE_ADMIN_API` and `VITE_QUEUE_PAGE_ORIGIN` |
| 96 | (F8) Vault table in `infra/README.md` §4 listed the KEK under admin-api and not the controller | major (ops) | **Fixed**: table checked against `services/*/src/config.ts` |
| 97 | (F10) Queue page imported the JWKS once, so a state-key rotation broke open pages | minor | **Fixed**: one rate-limited JWKS refetch (≤ 1/min) on an unknown `kid`; tests added |
| 98 | Runbook F1, F2, F5, F6 | note | Already fixed before the runbooks merged (#82, #81, HA wave chart work). Runbooks are being corrected |
| 99 | Attestation nonce: the server-keyed IP hash means apps cannot compute the spec's nonce; added `GET /v1/attest/nonce` and `POST /v1/attest/ios/register` | contract gap | Accepted. Types belong in `contract.ts` (architect follow-up in wave 6). Apple root CA was taken from a public mirror and fingerprint-checked; **compare with Apple's published file before go-live** |
| 100 | Ticket keys are not in the JWKS, so native clients read ticket claims unsigned | note | Accepted: the server verifies tickets at redeem; tickets carry nothing secret |
| 101 | Google Play Integrity default quota is 10,000 decodes/day | go-live gate | Raise the quota before a large sale (mobile guide says so) |
| 102 | Runbook findings still open: F4 (`expectedPeak` unused), F9 (no secret hot-reload), F11 (no KEK rotation), F12/F13 (naming), F15 (MinIO prefixes), F16 (no deploy job), F17 (`room_stats_minute` writer), F18 (`signing_key` unused), F19 (no 429 smoothing) | open | Scheduled into wave 6 (F11, F17, F19, F15, F4) and wave 7 review (F9, F12, F13, F16, F18) |

## Wave 6 contracts and restore hardening (architect) — 2026-12-20

Contracts: `contract.ts` (InviteClaims and `flowgate-inv+jws`, `RoomAccessMode`, `DynamicOutflowConfig`, `NotifyConfig`,
`concurrencyCap`, domain event envelopes, `RoomStatsMinute`, `INVITE_REQUIRED`/`INVITE_INVALID`, `RoomInfo.access`/
`notifyAvailable`), `admin.ts` (invite lists, reports, back-end health, `RepublishResult`, "Wave 6 rules"),
migration `0008_wave6.sql`, Redis keys `invites`/`active`/`notify`, SPEC "Wave 6". D8 holds: analytics stay in
PostgreSQL aggregates; ClickHouse is not added (ADR-0011 "later if needed"). D13 holds: FlowGate emits
`flowgate.visitor.notify`; Tazkarti's notification service sends push/SMS.

| # | Finding | Severity | Resolution |
|---|---------|----------|------------|
| 103 | `room.attested_pow_diff` was stored but never mapped into the snapshot (always null), so verified apps never got the lower PoW | **major** | **Fixed**: mapped in `repos.ts` → `RoomRow` → snapshot; test added |
| 104 | (Raised by the runbook writer) A restore loses `thetalog`, so already-eligible visitors got `ELIGIBILITY_EXPIRED` until θ next moved | **major** | **Fixed**: `restore.lua` seeds `thetalog` with (θ, restore time); the window counts from `max(restore, lastResumeAt)`. Test added |
| 105 | (Raised by the runbook writer) A restore loses the cohort set: at T0, `cohortN = ZCARD` dropped the lost members, and rank-based θ skipped them, so they became eligible all at once when FIFO started | **major (fairness)** | **Fixed**: restore marks `cohortQuantile` (and `cohortBase` before T0); T0 freezes `ZCARD + cohortBase`; θ advances by quantile (k is uniform), so order holds. `usersAhead` is an estimate in that mode. Tests added |
| 106 | `safetynet.test.ts` "activates at the threshold" failed once under a full parallel run and passed alone | minor (flaky) | Watch; timing-sensitive under load |

## Wave 5 review: admin console (architect) — 2026-12-20

Merged the safety-net and attested-PoW room settings, the access-rules screen (CIDR validation mirrors the server), the per-room abuse tab (accessible SVG stacked bars, table fallback, RTL), Arabic strings, mock endpoints and the #85 CAPTCHA-key warnings. Builder-run: 139 unit tests; real-API console e2e 21/21; screenshots 32–38 (EN/AR).

| # | Finding | Severity | Resolution |
|---|---------|----------|------------|
| 107 | Access-rule records have no revision and `PUT` takes no `If-Match`, so the last write wins. The console's re-fetch check is not atomic | minor | Open → architect adds `revision` + `If-Match` (409/428) to the rules contract after the wave 6 admin-api merge |
| 108 | `attestedPowDiff` may equal `pow.diff` (the server rejects only `>`) | note | Accepted: equal is harmless |
| 109 | No API to list rooms without a CAPTCHA key; the "all rooms" warning fetches up to 50 rooms | minor | Open → wave 7 polish |

## Wave 6 review: data plane (architect) — 2026-12-20

Merged invite-only enqueue (code, signed token, userId list; single use inside the enqueue call, PoW failure puts the invite back), notification opt-in, the concurrency cap in redeem, per-instance overload shedding (`FRONT_REDIS_MAX_INFLIGHT`, 429 + jittered Retry-After, `flowgate_shed_total`), and the queue-page invite gate and notify checkbox. Architect rerun: redis-scripts 79, front-api 111, queue-page 130, controller 38 tests; e2e smoke 15/15, invite 16/16.

| # | Finding | Severity | Resolution |
|---|---------|----------|------------|
| 110 | Cap-full redeem returns 425 `RATE_LIMITED` (the contract status), not 429 as the brief said | note | Accepted: the contract wins (finding #34); only shedding uses 429 |
| 111 | A qid already in `active` is not counted against itself, so a lost-token retry still works while the room is full | note | Accepted; SPEC updated in spirit (documented here) |
| 112 | **The web queue page sends no Tazkarti login**, so `notify` and `userId` invite lists only work for callers that send `Authorization` (native apps, client-reference) | **major (product gap)** | Open → wave 7: login hand-off for the web page (connector-issued short-lived identity assertion on the queue redirect, or a shared-domain cookie; to be decided with the contract) |
| 113 | `rules.integration.test.ts` "abuse analytics" was flaky: with PoW diff 2, `solution: "0"` passes 1 in 4 | minor | **Fixed**: tests compute a guaranteed-failing solution |
| 114 | Runbook F19 (no per-room 429 smoothing) is now covered by per-instance shedding | note | Runbooks to be updated in the wave 7 doc pass |

## Wave 6 review: admin API and event bridge (architect) — 2026-12-20

Merged the admin-API wave 6 work (real validation for the wave 6 room fields, invite lists with a Redis set sync, signed invite links, reports with streamed CSV, `GET /backend-health`, republish results for #86) and the new `services/event-bridge` (RabbitMQ consumer for `order.completed` / `checkout.health` / `event.soldout` with inbox dedupe and a DLX, plus a transactional outbox relay with publisher confirms). Architect rerun: db 43, admin-api 132, front-api 111, redis-scripts 82, event-bridge 27 tests; production bundle smoke 200 on every service incl. event-bridge.

| # | Finding | Severity | Resolution |
|---|---------|----------|------------|
| 115 | Migration 0008 `ADD COLUMN IF NOT EXISTS dynamic_outflow jsonb` was a no-op: the column already existed as a boolean from 0001 | **major** (my contract error; found by the builder) | **Fixed** with `0009_dynamic_outflow_jsonb.sql` (0008 is already applied, so it stays unchanged) |
| 116 | The invite hash was implemented twice (admin-api and front-api) | minor (drift risk) | **Fixed**: one `inviteHash`/`normalizeInviteCode` in `@flowgate/protocol/node`, used by both |
| 117 | `RepublishResult` has no body slot; admin-api sends it in the `x-flowgate-republish` header (exposed via CORS) | contract gap | Accepted for now; the console reads the header. Fold into the response bodies at the wave 7 contract pass |
| 118 | The Redis `invites` set carries a `!loaded` sentinel member (marks a complete rebuild, so `used` backfill cannot mistake a lost set for "all used") | note | Accepted: `ih` values are HMAC outputs or signed claims, so no visitor can present `!loaded`; `SCARD` is off by one by design |
| 119 | `PUT /outflow` on a room with `dynamicOutflow` has no rule tying the value to `[minPerMin, maxPerMin]` | minor | The controller clamps it (wave 6 controller brief). Admin validation follows in wave 7 |
| 120 | RabbitMQ 4 quorum queues did not count AMQP 0-9-1 requeues toward `x-delivery-limit` on the local 4.4.2 broker (builder observed > 1,800 redeliveries) | note | The bridge enforces 5 redeliveries from `x-acquired-count`; `x-delivery-limit` stays as a safety net. Verify on Tazkarti's broker version |
| 121 | `order.completed` without `flowgateQid` or `userId` cannot be applied (anonymous visitors' qids are not derivable) | note | Messages without a room reference or identity go to the DLX. Tazkarti must send `flowgateQid` for anonymous checkouts (integration guide to say so in wave 7) |
| 122 | Helm changes for event-bridge could not be rendered (`helm` is not installed here) | go-live gate | `helm lint`/`template` in CI or on the cluster |

## Wave 6 review: flow controller (architect) — 2026-12-20

Merged AIMD dynamic outflow (shared health cache read off the tick path, steps in Redis time, persisted as `dynOutflow`), the notification sweep (`notify-pop.lua` → `flowgate.visitor.notify` outbox rows), `flowgate.room.phase_changed` events, the per-minute stats writer (`room_stats_minute` + `flowgate.room.stats.minute`), archiving of ended rooms into `queue_item_archive`, and the KEK keyring with a `rekey` tool (runbook F11). Architect rerun after merging all wave 6 back-end branches: redis-scripts 84, db 47, flow-controller 51, front-api 111, event-bridge 27, admin-api 132 tests; e2e smoke 15/15, safetynet 13/13, invite 16/16, browser 9/9.

| # | Finding | Severity | Resolution |
|---|---------|----------|------------|
| 123 | The invite e2e counted the `invites` set with `SCARD`, which includes the admin-api `!loaded` marker (#118) | minor | **Fixed**: the suite counts real invites only (`INVITES_LOADED` exported from `@flowgate/db`) |
| 124 | Items rebuilt at redeem (#81) have no `enqAt`, so they are skipped by the archive and wait-time stats | minor | Open → wave 7: pass the ticket's enqueue time into the rebuild |
| 125 | An item that expires from Redis before the 10-minute archive grace is lost from `queue_item_archive` | minor | Open → wave 7: admin validation `itemTtlSec ≥ queueNumberValiditySec + archive grace`, documented |
| 126 | A `PUT /outflow` made while no controller leads is picked up only at the next edit (only `dynOutflow` is persisted) | minor | Open → wave 7: persist the published `outflowPerMin` alongside `dynOutflow` so a new leader can detect the change |
| 127 | Controller tests and other suites leave published rooms in the shared dev DB (257 archived again today), and every local controller leads them all | minor (dev hygiene) | Open → wave 7: test harnesses archive their rooms on cleanup; `pnpm dev:clean` script |
| 128 | `notify-pop.lua` replies with `{"OK", qid, uid, k, …}`; phase-event ids include `updatedAt` so a second pause/resume in one epoch is not swallowed | note | Accepted; SPEC updated by the builder |

## Wave 6 review: admin console (architect) — 2026-12-20

Merged the wave 6 console: access mode, dynamic outflow with a back-end health panel, concurrency cap, notifications and Tazkarti event id in room settings; an Invites tab (codes/links shown once, CSV import/export with a formula guard); a Report tab (outflow vs target and queue size, accessible SVG, CSV download); a shell-wide republish-failure banner reading `x-flowgate-republish`. Builder-run: 210 unit tests, screenshots 39–52 (EN/AR, light/dark). Not yet run against the real wave 6 endpoints (follows in the wave 7 console e2e).

| # | Finding | Severity | Resolution |
|---|---------|----------|------------|
| 129 | Console limits differed from the server: back-end name and event id 100 chars (server 64), SLO p95 ≤ 600,000 ms (server 3,600,000) | minor | **Fixed** in `roomForm.ts`, tests and EN/AR messages |
| 130 | 422 issue paths for `access.noLists`, `concurrencyCap.sliding`, `notify.identity` were guessed by the console | minor | Wave 7 console e2e against the real API checks them |
| 131 | `GET /rooms/:id/report` has no documented `from`/`to` | note | Accepted: whole-room report; the CSV carries every minute |

## Wave 7 review: admin API (architect) — 2026-12-20

Merged access-rule revisions with If-Match (428/409, `ETag`), `RepublishResult` in `x-flowgate-republish` for access rules and now layout publishes/rollbacks too, the outflow range rule (`perMin.range`), the item-TTL archive rule (`itemTtlSec.archive`, `ITEM_TTL_ARCHIVE_GRACE_SEC`), and `GET /rooms?missingCaptchaKey=true`. Architect rerun: admin-api 138, db 48, flow-controller 51 tests; migration 0010 applied and idempotent. Closes #107 (API side), #109 (API side), #117, #119, #125.

| # | Finding | Severity | Resolution |
|---|---------|----------|------------|
| 132 | e2e controllers log "kek-test not in keyring" for rooms other test suites left published under their own KEK | minor (dev hygiene) | Covered by #127 (test harness cleanup + `pnpm dev:clean`, in progress) |
| 133 | `RoomSummary` does not show a missing CAPTCHA key | note | Accepted: the filter is enough for the warning |

## Wave 7 review: edge connector, identity hand-off, data fixes (architect) — 2026-12-20

Merged the Cloudflare Worker connector (`packages/connector-cloudflare`): `connector-core` now gets every cryptographic primitive through a `ConnectorCrypto` seam, with `nodeCrypto` and a WebCrypto implementation picked by `#default-crypto` conditional imports, so the Worker bundle has no `node:*` imports.

Merged the web identity hand-off (#112): `#idt=` fragment, `x-flowgate-identity` header, `flowgate_identity_total`, and the `handoff` e2e suite. The architect moved hand-off signing in `decide.ts` onto `env.crypto.signIdentityHandoff`, with node and web implementations cross-checked byte for byte. The builder had called `@flowgate/protocol/node` directly, which would have put `node:crypto` back into the Worker.

Merged the data fixes: #124 (`enqAt` on redeem rebuilds), #126 (`dynOutflowBase` persisted on tick), #127 (test-harness room cleanup and `pnpm dev:clean`). Also merged the runbook updates (F11, F17, F19 fixed; F15 partly fixed) and integration-guide §14, "Domain events".

Architect rerun after all three merges:

| Area | Tests passed |
|---|---|
| protocol | 67 |
| connector-core | 236 |
| connector-fastify | 20 |
| connector-nestjs | 302 |
| connector-cloudflare | 25 |
| redis-scripts | 84 |
| db | 52 |
| flow-controller | 52 |
| front-api | 120 |
| event-bridge | 27 |
| admin-api | 138 |
| client-reference | 27 |
| queue-page | 141 |
| spa-client | 12 |

- e2e: smoke 15/15, safetynet 13/13, invite 16/16, browser 9/9, handoff 8/8.
- `pnpm lint`: 0 errors.

Closes #112, #124, #126, #127.

| # | Finding | Severity | Resolution |
|---|---------|----------|------------|
| 134 | The hand-off builder signed `#idt=` with `@flowgate/protocol/node` inside `connector-core/decide.ts`, which the Worker bundles | major (would break the edge build) | **Fixed** by the architect: `ConnectorCrypto.signIdentityHandoff` (node and web), cross-check test, `toQueue` is async |
| 135 | `edge_connector.tf` had not been validated; Cloudflare provider attribute names came from the builder's memory | go-live gate | **Validated**: `terraform validate` and `fmt -check` pass against the real `cloudflare/cloudflare` v5.12.0 provider schema (Terraform 1.9.8, provider mirrored locally from its GitHub release). Still open: a `terraform plan` against the real Cloudflare account |
| 136 | Worker tests run against fakes (Node WebCrypto, fake `fetch` / Cache API). A cold isolate's first request can wait up to ~10 s for the config and JWKS fetch | go-live gate | Shadow rollout on staging first (guide §13); measure the cold start there |
| 137 | Application code cannot get the visitor's `qid` for `order.completed`, and try-pass timeout sessions carry the pseudo-qid `"timeout"`, which the event-bridge rejects | minor (contract gap) | **Fixed**: `FlowGateVisitor` on every session-backed pass (`request.flowgate` in Fastify, `@FlowGateVisitor()` / `req.flowgate` in NestJS, `x-flowgate-visitor-*` headers from the Worker with client copies stripped). `qid` is set only when it matches `QID_PATTERN`, which now lives in `contract.ts` and is imported by both connector-core and the event-bridge. 5 new conformance vectors. Tests: connector-core 254, fastify 24, nestjs 322, cloudflare 30 |
| 138 | Doc 30 labelled the edge connector "phase 2"; the roadmap puts it in phase 4 (D7) | note | **Fixed** in the doc 30 diagram |
| 139 | F15: there is still no Ingress for the assets host in `infra/helm/flowgate/templates/ingress.yaml` | minor | **Fixed** by the architect: `ingress.assets` (ExternalName Service to MinIO, regex path for `assets|layouts|presets` only, path-style rewrite to the bucket) and `infra/k8s/platform/31-minio-assets-policy.json` (anonymous `s3:GetObject` on those prefixes only). Not exercised on a real cluster |
| 140 | Hand-off expiry in the Front API uses the Node clock, the same as the bearer JWT | note | Accepted: it is an identity check, not a queue decision, so the Redis `TIME` rule does not apply |
| 141 | #122 and the chart had never been rendered in this environment | go-live gate | **Mostly closed**: built helm v3.16.4 and kubeconform v0.6.7 from source through the Go module proxy and ran CI's exact steps. `helm lint` passes with default, dev and prod values. `helm template` piped to `kubeconform -strict`, with CRD schemas for ExternalSecret, PrometheusRule and ServiceMonitor, finds 43 (dev), 64 (prod) and 9 (platform) resources, all valid. Still open: installing on a real cluster |
| 142 | #102 leftovers (F4, F9, F12, F13, F16, F18) | open → closed | F9 mitigated: an optional reload-controller annotation (`externalSecrets.rolloutOnChange`) on every Deployment, including cloudflared. F12 fixed in the guide (§10). F16 partly fixed: `v*.*.*` tags push version-tagged images (checked with actionlint 1.7.7); there is no deploy job, because cluster credentials are Tazkarti's. Accepted: F4 (automatic pre-scale waits on D16), F13 (renaming would break a published contract) and F18 (keys stay out of PostgreSQL; the table is reserved). Runbook README rows updated |

## Independent architecture & security review (fresh-eyes agent) — 2026-12-20

A read-only reviewer that had not taken part in the build checked all 18 ADRs, docs 30 and 40, the contracts and the code. It did not run any tests. The architect re-checked H1, H3 and H4 in the code and they are real. Findings are tagged H1–H16 so they are not confused with runbook findings F1–F19. They are scheduled into a **hardening wave** with four builders: A (connector fail policy, integration config, linked rooms, key purpose), B (identity, CAPTCHA, visitor lookup), C1 (Lua and controller), C2 (clients, config CAS). Contract decisions are in `contract.ts` ("Review H…").

Confirmed sound by the reviewer: integer keys < 2^53; Redis `TIME` for every queue decision; one Lua call per data-plane request; fenced leases with epoch and θ CAS; the bucket as hard cap; JWS `alg`/`typ` allowlists; constant-time HMAC comparisons; hand-off, invite and target binding; admin deny-by-default and tenant filters; layout sanitisation on both server and client, with a strict CSP; no secrets and no PII in logs.

| # | Finding | Severity | Resolution |
|---|---------|----------|------------|
| 143 (H1) | The connector applied the safety-net `timeoutPolicy` (usually `open`) to every non-200 try-pass answer, including 429 shedding, 503 fail-closed, 404 and 400, even while the room is active | **critical** (breaks "active rooms fail closed") | **Fixed** (hardening A): `timeoutPolicy` applies only to timeout/network; any HTTP answer, bad response or unverifiable pass token → queue redirect (`try_pass_http_closed`); a "queue" answer in the last 60 s also closes on timeout; the Front API never 429s try-pass (answers "queue" for an active room under shedding). New vectors on node, web and nestjs runners. Note: a connector with no active key reports `network` and so follows `timeoutPolicy`; that is a local misconfiguration surfaced by the existing config-error event |
| 144 (H2) | The Front API queries PostgreSQL synchronously for integration config (consume, cancel, try-pass), with a 5 s cache and no stale-on-error (ADR-0001) | major | **Fixed** (hardening A): stale-on-error with no expiry, `flowgate_integration_config_stale_total`, single-flight loads; a never-seen iid with PG down is 503 |
| 145 (H3) | The Tazkarti bearer JWT is not checked for `iss` or `aud` | major | **Fixed** (hardening B): exact `iss`, `aud` containment, required in production (start-up refuses without them); algorithms were already pinned per key type. `values-prod.yaml` has TODO(platform) placeholders that Tazkarti must fill |
| 146 (H4) | CAPTCHA `risk` mode behaves as `off`, and it is the default for new rooms | major | **Fixed** (hardening B + architect console): 422 `captcha.riskUnavailable`; default `off`; migration 0011 maps existing rows (`always` with a key, else `off`); Front API treats legacy `risk` the same way; `FRONT_CAPTCHA_FAIL_POLICY` (closed default) and `FRONT_CAPTCHA_TIMEOUT_MS`; console hides the option and validates it (EN/AR) |
| 147 (H5) | State version `sv` restarts after a restore, so clients that require a monotonic `v` freeze | major (DR, native) | **Fixed**: restore floors `sv` at the checkpoint time (C1); clients accept a newer `issuedAt` (C2, `acceptState` in protocol `poll.ts`, mobile guide) |
| 148 (H6) | Resume or restore re-opens booking windows that expired before the pause (validity is measured from `lastResumeAt`) | major (fairness) | **Fixed** (C1): thetalog members `"<tickMs>:<pausedTotalMs>"`; validity is `(now − tEligible) − pause delta` in `redeem.lua` and `ticket-status.lua`; restore adds the downtime since the checkpoint to `pausedTotalMs`; legacy members keep the old rule |
| 149 (H7) | An operator command popped before a fenced tick is dropped after the API has already answered 202 | minor→major | **Fixed** (C1): the raw command is `LPUSH`ed back on FENCED, ROOM_NOT_FOUND or a safety-net stop; invalid transitions are logged with the sender |
| 150 (H8) | `WAIT` result is ignored; restore floors apply only when state is missing entirely | minor | **Fixed** (C1): `flowgate_controller_wait_short_total`; WAIT also after commands and phase changes; on every acquisition Redis is compared with the latest checkpoint and `restore` mode `floor` (atomic) lifts seq, θ and the counters (`flowgate_controller_failover_floors_total`) |
| 151 (H9) | Linked-room exemption skips room B's identity rule and turns timeout/safetynet sessions into full B sessions | minor | **Fixed** (hardening A): B identity checked, timeout/safetynet sessions refused, B session capped at A's remaining lifetime (1-minute floor) |
| 152 (H10) | Admin visitor lookup shows exact cohort rank before T0; GET lookups are not audited | minor (ADR-0007) | **Fixed** (hardening B): `usersAhead` null for cohort items before T0; `visitor.lookup` audit rows |
| 153 (H11) | The outcome outbox is an in-memory buffer per pod; `order.completed` writes no outcome row | minor (ADR-0003) | **Fixed** (C1): `redeem.lua` / `cancel.lua` `XADD` to `flowgate:{R}:outcomes` (MAXLEN ~100000) in the same Lua call; the leader drains it to `queue_item_outcome` idempotently after each tick; the Front API in-memory outbox is removed; `order.completed` writes an outcome row. Durability now matches Redis replication |
| 154 (H12) | Unauthenticated config requests hit PostgreSQL, and 1000 distinct iids clear the cache | minor | **Fixed** (hardening A): bounded LRU plus a separate negative LRU (30 s), Cloudflare rule 10/10 s |
| 155 (H13) | Connectors accept admission tokens signed by any JWKS key (state or snapshot keys too) | minor (ADR-0005) | **Fixed** (hardening A): JWKS tagged; connectors use admission keys for tokens and snapshot keys for config; the queue page and reference client use state keys; an all-untagged JWKS is legacy (accepted, warned) |
| 156 (H14) | Room config push to Redis is an unordered plain `SET` and unsigned (ADR-0010) | minor | **Fixed** (hardening C2): `config-push.lua` compare-and-set; ADR-0010 amended. `terraform validate` re-run by the architect after C2's `status_code_ttl` change: valid |
| 157 (H15) | Safety-net deactivation strands visitors who are eligible but have not yet redeemed | minor | **Fixed** (C1): redeem and ticket-status treat `dormant` like `queue` for eligible items; the queue page keeps "your turn" |
| 158 (H16) | No ETA/2 poll cap, no staleness guard on the web, no 30 s negative cache for unknown rooms | note | **Fixed** (hardening C2): `pollIntervalSec = min(pollAfterSec, max(1, eta/2))` in both clients; web staleness guard; 404 `max-age=30` plus Cloudflare `status_code_ttl` |

## Hardening wave: merge and verification (architect) — 2026-12-21

Merged hardening A, B, C1 and C2, plus the wave 7 admin console (#107 and #109 console side, #130 issue routing, real-API e2e with 51 checks). Architect fixes made during the merges:
- The console now refuses CAPTCHA `risk` and shows a legacy value (EN/AR); `SelectField` gained an error slot.
- A protocol test type error caused by A and C2 together.
- The `IntegrationConfigStore` conflict between A and C1.
- The handoff e2e now retires its room, and `dev:clean` matches `ho-` rooms.
- `terraform fmt` on A's `variables.tf`.

Final sweep, run one package at a time. Typecheck is clean in all 16 packages and lint shows 0 errors.

| Package | Tests | Package | Tests |
|---|---|---|---|
| protocol | 71 | connector-core | 288 |
| redis-scripts | 103 | connector-fastify | 26 |
| db | 53 | connector-nestjs | 378 |
| flow-controller | 60 | connector-cloudflare | 30 |
| front-api | 137 | attestation | 40 |
| event-bridge | 27 | spa-client | 12 |
| admin-api | 141 | client-reference | 28 |
| admin | 237 | queue-page | 146 |

- e2e: smoke 15/15, safetynet 13/13, invite 16/16, browser 9/9, handoff 8/8.
- bundle-smoke: all 200.
- Queue page first screen: 142.3 KB gzip (budget 150 KB).
- `helm lint` passes. kubeconform: dev 43/43 and prod 63/63 valid.
- `terraform validate` and `fmt` pass. actionlint passes.

| # | Finding | Severity | Resolution |
|---|---------|----------|------------|
| 159 | The invite e2e overwrote config version 1 in place and pushed it again; the H14 compare-and-set (correctly) ignored it | minor (test) | **Fixed**: the suite writes the invite variant as version 2 |
| 160 | The flow-controller suite was flaky while other sessions shared the same Valkey and Postgres (`controller.test.ts` deletes `fc-%` rooms in `beforeAll`) | minor (test hygiene) | **Fixed**: the cleanup removes only `fc-` rooms idle for 10+ minutes; 60/60 |

**Bookkeeping note (2026-12-21).** Several older rows still read "Open → wave N" although later waves fixed them: #49, #50, #51/#59, #58, #65, #66, #67, #68, #69, #86, #107, #109, #112, #119, #122, #124–#127 and #130. The architect re-checked the code for each. For example, `PRECONDITION_REQUIRED`, `statePublished`, `publishedDraft`, the redis-router, redis-pool Sentinel support, bucket validation, `FORBIDDEN` and the runtime `config.json` all exist. The rows are left as written for history. Genuinely open items are listed in `95-completion-report.md` §4–§6. Final local drills: Redis primary kill PASS (recovered in 19.9 s, 0 duplicates), controller kill PASS (2.5 s state gap, 0 failures), Sentinel failover tests 2/2.
