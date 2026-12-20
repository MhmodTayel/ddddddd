# 80 — Implementation Roadmap (PLANNING ONLY)

> ⛔ **No implementation starts until you approve the architecture explicitly.** Durations are rough estimates for a team of 3–4 engineers and will be re-estimated after the decisions in doc 70 are made.

## Phase 0 — Decisions & spikes (1–2 weeks)
- ✅ D1–D20 resolved and all ADRs accepted (2026-12-20). Remaining phase-0 inputs: the DC failure-domain layout (D16) and the app teams' framework (React Native or native, ADR-0017). **Validate D1 against Tazkarti's real historical peaks first**, because several options are only needed above those peaks (review finding #20).
- **Spike 1:** Redis Lua enqueue/redeem scripts on one Valkey primary **on the Huawei DC Kubernetes nodes** (rev 3), plus a Fastify Front API skeleton. Two goals:
  - the **benchmark gate** (ADR-0004);
  - **measuring the per-room enqueue ceiling** (doc 40 §1.3).

  This is throw-away code.
- **Spike 4:** Valkey **Sentinel** failover under load (rev 3: self-run), to verify the recovery rules (`WAIT`, checkpoint, rebuild from tickets, `seq` margin) and measure the real failover time.
- **Spike 2:** **Cloudflare** caching behaviour of `/state` (TTL 1 s, stale-if-error), the plan tier needed, and the origin connection (Tunnel vs mTLS allowlist) (D17).
- **Spike 5 (rev 3):** on-prem capacity: node headroom, DC uplink and ingress throughput at the enqueue burst (D18).
- **Spike 3:** controller lease and failover test.
- Deliverables: accepted ADRs, benchmark report, final capacity plan.

## Phase 1 — MVP: scheduled rooms for one booking flow (6–8 weeks)
- Connector core with the Fastify/NestJS adapter, test vectors, and Queue, Ignore and Cancel actions.
- Front API: challenge (PoW), enqueue, state, redeem, cancel; Ed25519 keys; JWKS.
- Flow Controller:
  - phases, with an atomic T0 freeze and the reveal key;
  - rate-based θ plus the redeem bucket;
  - **no-show compensation** (needed for N5);
  - pause/resume/end, a pause-aware validity window and max redirects;
  - 1 s PostgreSQL checkpoints and the outcome outbox.
- Queue page SPA with **HeroUI v3** (React 19, Tailwind v4, Vite): AR/EN, RTL, light/dark, the states and animations in doc 45, polling, an ETA based on the observed rate, and the **≤ 150 KB gzip JS budget** enforced in CI.
- Admin API (NestJS) and the **HeroUI admin console** (doc 45 §4): rooms, publish, live operations, audit.
- **Layouts, phase 1 (ADR-0018):** the queue page renders a `LayoutDoc` (theme, blocks and HTML modes, with fallback to the default). The admin console offers theme mode (brand colours, logo/background upload, AR/EN copy overrides) with a live preview, plus asset upload and publish/rollback.
- PostgreSQL per-minute stats; Prometheus metrics; operator dashboard.
- Load test at the design point; a game day (Redis failover, controller kill).
- **Exit criteria:** the NFRs in doc 20; a shadow-mode run on a real on-sale (connector in log-only mode).

## Phase 2 — Hardening & safety net (4–6 weeks)
- Safety-net rooms (try-pass, activation hysteresis), with fail policies per room.
- Identity binding (Tazkarti JWT), "one place per account", and `idh` checked at the connector.
- Turnstile/CAPTCHA; access rules; abuse analytics v1.
- AJAX/SPA protocol; **native mobile queue protocol** (ADR-0016) with a reference client and test vectors for the app teams; app attestation (D19).
- Dedicated-node provisioning runbook for mega on-sales; DR warm standby **only once D15 provides a site**.

- **Layouts, phase 2 (ADR-0018):** drag-and-drop block builder (React Aria DnD, keyboard accessible) and HTML template upload with server-side sanitization, CSS scoping, slot validation and four-eyes approval. Includes a porting guide for Queue-it themes.

## Phase 3 — Intelligence & scale (4–6 weeks)
- Dynamic outflow (AIMD from checkout health over RabbitMQ or Prometheus).
- Concurrency cap (fixed sessions or booking seat-lock signals) with `order.completed` integration.
- ClickHouse analytics; historical reports; visitor support tools.
- Notifications ("your turn" via push or SMS).
- Invite-only and presale rooms (signed enqueue tokens).

## Phase 4 — Optional
- SaaS multi-tenancy (if D7 = yes); more edge adapters; theme designer.

## Governance
- Every phase ends with an architecture review against the ADRs.
- New ADRs are written for any deviation.
