# FlowGate: completion report

Date: 2026-12-21 · Branch: `claude/jolly-fermi-sc16uf` · Architecture: revision 3 (approved), 18 ADRs.

This report separates three things:

- **Built and verified here:** automated tests and local drills.
- **Built but verifiable only in Tazkarti's environment.**
- **Not decided:** decisions that are yours to make.

Nothing below is presented as verified unless a test or tool in this repository showed it.

## 1. Status

| Area | Status |
|---|---|
| Waves 1–7 (phases 1–4 of the roadmap) | **Built.** All planned components exist and are merged. |
| Independent architecture and security review (16 findings, H1–H16, 1 critical) | **All 16 fixed**, plus the follow-ups (review log #143–#160). |
| Automated verification in this repo | **Passing:** see §3. |
| Production go-live | **Not yet.** It needs Tazkarti's cluster, Cloudflare account, hardware and two open decisions: see §4 and §5. |

Estimate, which is my judgement and not a measurement: **about 90% of the work to go live.** Code and features are complete as far as this repository can show. The remaining ~10% is deployment, load testing, failure drills on real hardware, and the open decisions. None of these can be done from this container.

## 2. What exists

**Data plane (hot path)**
- Front API: Fastify, one atomic Lua call per request.
  - Signed room state behind Cloudflare.
  - Memory-hard PoW, CAPTCHA, access rules, invites, a concurrency cap, notifications, the identity hand-off.
- Redis/Valkey Lua scripts: enqueue, redeem, tick, restore (including floor mode), safety net, config compare-and-set (CAS), outcomes stream.

**Control plane**
- Flow Controller: fenced leases, θ/AIMD, checkpoints and floors, notify, stats, archive.
- Admin API: NestJS, OIDC, permissions, audit, rooms, layouts, rules with revisions, invites, reports, health.
- Event bridge: RabbitMQ with an outbox and inbox.
- PostgreSQL schema with 11 migrations, and a KEK keyring with a `rekey` tool.

**Connectors**
- Shared core with conformance vectors: Fastify, NestJS (Express and Fastify), and the Cloudflare Worker (WebCrypto, no `node:*`).
- Fail-closed policy (H1).
- `FlowGateVisitor` accessor.

**Clients**
- Queue page: React 19, HeroUI v3, EN/AR, RTL.
- Configurable layouts: 8 original presets, a drag-and-drop designer, and sanitised HTML templates.
- SPA client, native reference client, mobile attestation (App Attest, Play Integrity).

**Admin console**
- EN/AR, light/dark: rooms, theme designer (undo/redo, contrast checker, keyboard reordering), rules, invites, reports, visitors, integrations.

**Operations**
- Helm chart, Cloudflare Terraform (tunnel, cache, rate limits, Turnstile, edge connector), CI, and esbuild bundles.
- Runbooks: incident response, mega on-sale, failover, key rotation, backup and restore, release.
- Integration guide, mobile guide, theme-porting guide.

## 3. Verification run in this repository

All of the following were run on the final merged code, on 2026-12-20 and 2026-12-21.

**Unit and integration tests, against local Valkey, PostgreSQL and RabbitMQ: 1,956 tests in 19 packages, all passing.**

| Package | Tests | Package | Tests | Package | Tests |
|---|---|---|---|---|---|
| protocol | 71 | connector-core | 288 | queue-page | 146 |
| redis-scripts | 103 | connector-fastify | 26 | admin | 237 |
| db | 53 | connector-nestjs | 378 | attestation | 40 |
| flow-controller | 60 | connector-cloudflare | 30 | spa-client | 12 |
| front-api | 137 | client-reference | 28 | layout-presets | 48 |
| event-bridge | 27 | layout-service | 126 | redis-pool | 12 |
| admin-api | 141 | | | | |

- redis-pool's 12 include 2 Sentinel failover tests, run against the local HA stack.
- Typecheck is clean in every package. Lint: 0 errors.

**End-to-end suites**

| Suite | Result |
|---|---|
| smoke | 15/15 |
| safetynet | 13/13 |
| invite | 16/16 |
| browser (Playwright, real queue page) | 9/9 |
| handoff | 8/8 |
| admin console against the real API | 51/51 |
| bundle-smoke (production esbuild bundles) | all endpoints 200 |

**Local failure drills (Docker on one machine, not DC hardware)**

| Drill | Result |
|---|---|
| Redis primary killed | Sentinel promoted in 3.3 s; service recovered in 19.9 s (budget 45 s); 0 duplicate admissions; all 95 outcomes in PostgreSQL |
| Controller killed | Longest state gap 2.5 s (budget 8 s); 0 data-plane failures in 362 requests; 0 duplicates |

**Infrastructure checks.** The tools were built from source in this session.

| Check | Result |
|---|---|
| `helm lint` (default, dev, prod) | pass |
| `helm template` → `kubeconform -strict` with CRD schemas | dev 43/43, prod 63/63, platform 9/9 valid |
| `terraform validate` + `fmt` | pass, against the real `cloudflare/cloudflare` v5.12.0 provider schema |
| `actionlint` (CI workflow) | pass |
| Queue-page first-screen budget | 142.3 KB of 150 KB gzip |

## 4. Go-live gates: these need Tazkarti's environment

| # | Gate | Why it can't be done here |
|---|---|---|
| 1 | `helm install` on the real cluster, with Vault and external-secrets, ingress classes, NetworkPolicies, and the MinIO assets policy (`infra/k8s/platform/31-minio-assets-policy.json`) | No cluster access |
| 2 | `terraform plan`/`apply` on Tazkarti's Cloudflare account; Worker shadow rollout on staging; measure the Worker cold start (#136) | No Cloudflare account |
| 3 | Design-point load test (50k/s enqueue burst) with a PoW solver farm (#84) | Needs real hardware |
| 4 | Failover drills on DC hardware: Valkey, controller, PostgreSQL, a whole DC (the local drills in §3 pass) | Needs the DCs, and depends on D16 |
| 5 | Fill in `TAZKARTI_JWT_ISSUER` and `TAZKARTI_JWT_AUDIENCE` in `values-prod.yaml` (TODO(platform) placeholders; production refuses to start without them) | Tazkarti IdP values |
| 6 | Apple App Attest root CA fingerprint checked against Apple's file; raise the Play Integrity quota (#101) | Apple and Google accounts |
| 7 | RabbitMQ delivery-limit behaviour on Tazkarti's broker (#120); checkout sends `flowgateQid` (#121, accessor ready) | Tazkarti broker and backend |
| 8 | Native Arabic copy review (#33) | Copywriter |
| 9 | Mirror or replace the Bitnami Valkey images (#63, licence) | Platform team |
| 10 | Release process: push a `vX.Y.Z` tag, then `helm upgrade` (there is no deploy job; cluster credentials stay with Tazkarti) | By design |

## 5. Open decisions (yours)

- **D16: DC failure-domain layout.** It decides anti-affinity labels, Valkey placement, and automatic pre-scaling (F4). The chart has the hooks; the values are unknown.
- **React Native.** The native protocol, attestation and reference client are ready. Whether the apps use React Native is not decided.

## 6. Known limitations (accepted, documented)

- CAPTCHA `risk` mode is refused until a risk engine exists. Use `off` or `always`.
- Secrets are reloaded by rollout, not in process. An optional reload-controller annotation is available (F9).
- Pre-scale schedules are set by hand from `expectedPeak` (F4, waits on D16).
- Outcome records are as durable as Redis replication: the last unreplicated entries can be lost in a failover (H11).
- Adaptive PoW difficulty by load or reputation is not implemented. Difficulty is per room, plus attested apps (ADR-0014).

Full history: `90-review-log.md` (#1–#160).
