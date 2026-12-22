# 96: FlowGate vs Queue-it, architecture comparison and competitive roadmap

Date: 2026-12-22. Sources:

- **Queue-it:** doc 10 and research files R1–R4. Every claim there carries an evidence label.
- **FlowGate:** this repository, re-checked in code on 2026-12-22.

**Read this first.**

- Queue-it's internals are partly **inferred**: it is closed source, and doc 10 §9 lists what is still unknown. Where Queue-it has not published something, this document says "not public", never "absent".
- Queue-it's figures are **its own published claims**, not audited.
- FlowGate's scale figures are **targets or local test results**, not production measurements.
- The percentages below come from a scoring rule (§1), not from a benchmark.

## 1. Method

- **41 capabilities** in five groups, taken from Queue-it's documented product (R2) and our requirements (doc 20).
- Each side scores **1** (full), **0.5** (partial) or **0** (none), with the evidence cited.
- **❔** means not public or unknown. It is excluded from that side's percentage, so neither side is penalised for unknown facts.
- **Coverage of Queue-it** is the FlowGate score summed over the 33 capabilities Queue-it is documented to have, divided by 33.
- The scoring script is reproducible: the matrix in §3 is generated from the same data.

## 2. Headline numbers

| Group | Capabilities | Queue-it score | FlowGate score |
|---|---|---|---|
| Core queueing | 9 | 7/8 = 88% | 8.5/9 = 94% |
| Integration | 7 | 5/7 = 71% | 5.5/7 = 79% |
| Security & anti-bot | 12 | 9/11 = 82% | 9/12 = 75% |
| Scale & reliability | 7 | 5/6 = 83% | 4.5/7 = 64% |
| Admin & UX | 6 | 6/6 = 100% | 5.5/6 = 92% |
| **Total** | **41** | **32/38 = 84%** | **33/41 = 80%** |

| Measure | Value |
|---|---|
| FlowGate coverage of Queue-it's documented feature set | **76%** (21 full, 8 partial, 4 missing, out of 33) |
| Capabilities where FlowGate is ahead | **7** (plus 3 more where Queue-it's position is not public) |
| Capabilities where Queue-it is ahead | **12** |
| Capabilities FlowGate has that Queue-it does not, or has not published | **8** |

**In short:**

- On the **core queueing algorithm and security engineering**, FlowGate is level with or ahead of Queue-it.
- Queue-it's lead is in **breadth and proof**: more SDKs and CDNs, more languages, adaptive bot scoring, multi-region operation, and 75B+ visitors served.

Those gaps are mostly product and operations work, not architecture changes.

## 3. Capability matrix

| Capability | Queue-it | Evidence | FlowGate | Evidence |
|---|---|---|---|---|
| **Core queueing** | | | | |
| Scheduled rooms with pre-queue randomization | ✅ 1 | Raffle pre-queue (doc 10 §3) | ✅ 1 | Random 52-bit keys + commit-reveal (ADR-0007) |
| Safety net (activate only at peak) | ✅ 1 | Visible at Peak / SafetyNetMode | ✅ 1 | safetynet.lua + try-pass |
| Rate-based outflow, editable live | ✅ 1 | Max outflow (visitors/min) | ✅ 1 | θ + redeem token bucket |
| No-show compensation | ✅ 1 | Window widens up to ~2× (R4) | ✅ 1 | Compensation capped at one bucket |
| Automatic outflow from back-end health | ❔ n/a | Not public (doc 10 §9) | ✅ 1 | AIMD from checkout health (doc 30 §6.4) |
| Concurrency cap (max active sessions) | ❌ 0 | Rate-only by design (R2 §3) | ✅ 1 | Optional, fixed sessions |
| Pause / resume / end live | ✅ 1 | GO + API | ✅ 1 | Operator commands, fenced |
| Many rooms + double-queue exemption | ✅ 1 | Double Queue Exemption | ✅ 1 | Linked rooms (identity-checked, H9) |
| Move place to another device (queue link) | ✅ 1 | Queue ID link | 🟡 0.5 | Place survives refresh/restart; no share link |
| **Integration** | | | | |
| Server-side SDK languages | ✅ 1 | 7 languages (.NET, Java, Node, Python, PHP, Ruby, Go) | 🟡 0.5 | Node only (Fastify, NestJS) |
| Edge/CDN connectors | ✅ 1 | Cloudflare, Akamai, Fastly, CloudFront, Azure FD | 🟡 0.5 | Cloudflare Worker only |
| SPA / AJAX / protected-API pattern | ✅ 1 | queueclient.js, x-queueit-redirect | ✅ 1 | spa-client, x-flowgate-redirect |
| Server-to-server try-pass (Direct Pass) | ✅ 1 | v5 Direct Pass | ✅ 1 | try-pass, fail-closed on any HTTP answer (H1) |
| Packaged mobile SDKs | ✅ 1 | iOS, Android, React Native, Cordova (WebView) | 🟡 0.5 | Native protocol + TS reference client; no Swift/Kotlin package |
| One core + conformance vectors for every adapter | ❌ 0 | Features drifted between ports (R1 §11) | ✅ 1 | Shared decision vectors run by all adapters |
| Outbound domain events / webhooks | ❌ 0 | None found; pull-based (R2 §3.5) | ✅ 1 | RabbitMQ events both ways, outbox/inbox |
| **Security & anti-bot** | | | | |
| Admission token with key IDs and rotation | 🟡 0.5 | HMAC-SHA256 shared secret, no kid | ✅ 1 | Ed25519 JWS, kid, per-purpose keys (H13) |
| Replay protection | ✅ 1 | Verify Action (server-counted) | ✅ 1 | Single-use jti consume, TTL ≤ 120 s |
| Secure cookie defaults | 🟡 0.5 | HttpOnly/Secure off by default, no SameSite | ✅ 1 | Secure, HttpOnly, SameSite=Lax |
| Constant-time signature comparison | ❌ 0 | Non-constant-time compares (R1) | ✅ 1 | timingSafeEqual everywhere |
| Proof-of-work | ✅ 1 | PoW (algorithm not public) | ✅ 1 | Memory-hard scrypt, IP-bound |
| CAPTCHA choice and risk-based CAPTCHA | ✅ 1 | 3 options incl. own GDPR CAPTCHA | 🟡 0.5 | Turnstile only; risk mode refused (H4) |
| Traffic access rules | ✅ 1 | ≤ 100 rules (IP, ASN, UA, datacenter) | ✅ 1 | ≤ 200 rules, block/challenge/allow, revisions |
| Invite-only rooms | ✅ 1 | Codes, links, email-verified entry | 🟡 0.5 | Codes, links, account lists; no email verification |
| One place per identity | ✅ 1 | Unique enqueue key | ✅ 1 | Account JWT + web hand-off (iss/aud checked) |
| Native app attestation | ❔ n/a | Not found publicly | ✅ 1 | App Attest + Play Integrity |
| Adaptive bot scoring / reputation | ✅ 1 | Bot trust score (SE Radio #700) | ❌ 0 | Static per room |
| Bot-manager integration | ✅ 1 | Akamai Bot Manager | ❌ 0 | None |
| **Scale & reliability** | | | | |
| Multi-region / data residency | ✅ 1 | 4 AWS regions, customer chooses | ❌ 0 | One site; multi-DC waits on D16 |
| Failure isolation (AZs / cells) | ✅ 1 | ≥ 3 AZs, ≥ 3 segments per region | 🟡 0.5 | Room-pinned primaries, dedicated mega-room primary; DC layout open |
| Queue-state disaster recovery | ❔ n/a | Not published (config RPO ≈ 1 h) | ✅ 1 | 1 s checkpoints, restore + floors |
| Proven production scale | ✅ 1 | 75B+ visitors; 1M virtual users/min tests | ❌ 0 | No production traffic; local tests only |
| Cheap status polling | ✅ 1 | Server-directed 30 s – 5 min polls | ✅ 1 | CDN-cached signed state, 1 s TTL |
| Fail policy (queued never released early) | ✅ 1 | Confirmed (R4 #20) | ✅ 1 | Active rooms fail closed (H1) |
| Self-hosted / data stays in-house | ❌ 0 | SaaS only | ✅ 1 | On-prem, Tazkarti DCs |
| **Admin & UX** | | | | |
| Admin portal + management API | ✅ 1 | GO + API v2 (66 operations) | ✅ 1 | Console + admin API (48 routes) |
| SSO, roles, audit log | ✅ 1 | SSO (Entra/OIDC) since 2025 | ✅ 1 | OIDC, permissions, audit incl. lookups |
| Theme designer + HTML templates | ✅ 1 | Theme editor, custom HTML | ✅ 1 | Drag-and-drop, 8 presets, sanitised HTML |
| Queue-page languages | ✅ 1 | 50+ languages | 🟡 0.5 | Arabic + English (RTL) |
| 'Your turn' notification | ✅ 1 | Email | ✅ 1 | Through Tazkarti notification service |
| Statistics, reports, alerts | ✅ 1 | Statistics API; alerts in Premium (14 days) | ✅ 1 | Per-minute stats, CSV, 11 Prometheus alerts |

## 4. Architecture by the numbers

| Dimension | Queue-it (evidence) | FlowGate | Difference |
|---|---|---|---|
| Admission token crypto | HMAC-SHA256, one ~72-char shared secret, no key ID (CONFIRMED-CODE) | Ed25519 JWS, key IDs, 3 key purposes | Asymmetric: connectors cannot mint tokens |
| Admission token lifetime / replay | Replayable until expiry; optional Verify Action | ≤ 120 s, single-use `jti` | Replay window bounded to one use |
| Status polling interval | ~30 s, backing off to ~5 min (CONFIRMED-DOC, R4) | `min(pollAfterSec 1–60 s, ETA/2)` | Configurable per room: at 1 s, 30–300× more often than Queue-it; at 30 s, about the same. Cheap because the CDN absorbs polls |
| Origin load from polling at 2M waiting | Every poll reaches Queue-it's services (INFERRED) | ~tens of req/s; ~133k req/s served by the CDN (doc 20 §3.2) | > 99.9% offloaded to the CDN (design) |
| Connector config refresh | 5 min, or 60 s + 60 s SWR (CONFIRMED-CODE) | 30 s pull, signed snapshot, last-known-good | 2–10× fresher |
| Connector check cost (returning visitor) | Local HMAC, no I/O | Local Ed25519 + HMAC cookie, no I/O; target p99 < 2 ms | Same pattern |
| Queue-number assignment | Centralised consecutive numbering; "researching how to drop it" (R4 #6) | Dense `INCR` in one atomic Lua call per room; keys < 2^53 | Same idea, one round trip |
| Pre-queue fairness | Randomised at start | Random 52-bit keys, **encrypted until T0** (commit-reveal) | Draws cannot be seen or sold before T0 |
| Queue-state recovery point (RPO) | Not published; config RPO ≈ 1 h (R4 #18) | ~1 s checkpoint, restore floors, outcome stream | Measured locally: 0 duplicates after a primary kill |
| Failover recovery | Not published (one incident took 30–40 min, R4 #19) | **19.9 s** local Redis-kill drill (budget 45 s); 2.5 s controller-kill gap | Local Docker only, not DC hardware |
| Regions / sites | 4 AWS regions, ≥ 3 AZs, ≥ 3 segments per region | 1 site today; multi-DC layout open (D16) | Queue-it far ahead |
| Availability | "> 99.99%" claimed; no public SLA % (R2 §7) | Target 99.95% (N7); unmeasured | Queue-it has a track record; FlowGate has none yet |
| Proven volume | 75B+ cumulative visitors; load tests at 1M virtual users/min | 0 production; local smoke 1,238 req/s on 4 vCPU (not a capacity figure) | Queue-it far ahead |
| Design scale | ~100k rps per node pool (R4 #1) | 2M waiting, 50k/s enqueue burst (target); 25–40k enqueues/s per room (estimate) | Unbenchmarked on real hardware |
| Server SDKs | 7 languages | 1 language (Node: Fastify, NestJS) | 14% of Queue-it's language count |
| Edge connectors | 5+ CDNs | 1 (Cloudflare) | ~20% |
| Mobile SDKs | 4 packages (iOS, Android, React Native, Cordova) | 0 packages (protocol + reference client) | 0% packaged |
| Queue-page languages | 50+ | 2 (Arabic, English) | ~4% |
| Access rules | ≤ 100 per customer | ≤ 200 per tenant, with revisions | 2× |
| Management API | 66 operations (Swagger) | 48 admin routes + 13 data-plane routes | ~73% of Queue-it's operation count |
| Management API rate limit | 10 requests/min per event | Not limited per event (internal network only) | — |
| Outbound events | None public (pull only) | 3 consumed + 3 emitted RabbitMQ events | FlowGate only |
| Code-quality guard | Features drifted between ports (R1 §11) | One core, shared conformance vectors | FlowGate only |

## 5. Where each is stronger

**FlowGate is stronger in:**
- Token cryptography: asymmetric keys, key IDs, purpose isolation, constant-time comparison.
- Replay limits and secure cookie defaults.
- Commit-reveal pre-queue fairness.
- Admission that follows checkout health automatically (AIMD).
- An optional concurrency cap.
- A 1 s queue-state RPO, with failover drills that pass locally.
- Domain events.
- One core with conformance vectors across all adapters.
- Native app attestation.
- Self-hosting for data sovereignty.

**Queue-it is stronger in:**
- **Proof:** a production track record at a scale FlowGate has never run.
- **Reach:** 7 SDK languages, 5+ CDNs, 4 mobile packages, 50+ languages.
- **Adaptive bot defence:** trust scoring, a choice of CAPTCHAs, Akamai Bot Manager.
- **Multi-region SaaS operations:** 4 regions, cells, data residency.
- Smaller product touches: email-verified invites, a queue link for moving between devices.

## 6. Recommended enhancements to compete with Queue-it

Effort is a rough estimate in engineer-weeks, for planning only. "Gate" means the item is required before any claim of parity.

| # | Enhancement | Closes gap | Effort | Priority |
|---|---|---|---|---|
| 1 | **Design-point load test on real hardware**: 2M waiting, 50k/s burst with a PoW solver farm. Publish p95/p99 per path | Proven scale | 2–3 | Gate |
| 2 | **Multi-DC active/standby** (needs D16), a public status page and a measured SLO, then a published SLA | Regions, availability | 4–8 | Gate |
| 3 | **Stateless pre-queue tickets** (doc 40 §1.3), removing Redis from the pre-queue path and the 25–40k/s per-room ceiling | Scale headroom | 3–4 | High |
| 4 | **Adaptive bot defence**: a risk engine (IP/ASN reputation, behaviour, failed-PoW history), Turnstile risk mode, PoW difficulty driven by load and reputation, a trust score with non-blocking warm-up (Queue-it's incident lesson) | Bot scoring, CAPTCHA risk | 6–10 | High |
| 5 | **More connectors**: Akamai EdgeWorkers, Fastly Compute, CloudFront, NGINX/OpenResty; server SDKs for Java, .NET, Go, Python, PHP. Cheap for us, since every port must only pass the shared vectors | SDK and CDN reach | 1–2 per port | High (SaaS) |
| 6 | **Packaged mobile SDKs** (Swift, Kotlin), then React Native or Flutter wrappers. Native screens, not WebView, plus attestation | Mobile | 4–6 | High (needs the React Native decision) |
| 7 | **Languages**: externalised translations and a translation workflow; the first 10 languages (FR, ES, PT, DE, TR, IT, ID, HI, UR, ZH) | Languages | 2 + translators | Medium |
| 8 | **CAPTCHA choice**: hCaptcha and reCAPTCHA adapters, plus a self-hosted privacy-friendly CAPTCHA | CAPTCHA | 2–3 | Medium |
| 9 | **Product touches**: email-verified invite entry, a queue link to move between devices, direct email/SMS "your turn" (not only through Tazkarti) | Invites, queue link | 2–3 | Medium |
| 10 | **Multi-tenant SaaS** (ADR-0012): cells per tenant group, per-tenant keys, a tenant column in audit (#52), metering and billing, self-serve onboarding, data-residency choice | SaaS | 10–16 | Only if FlowGate is sold outside Tazkarti |
| 11 | **Analytics**: real-time console dashboard, predictive ETA and recommended outflow, alerting in the console, a public statistics API | Insight | 4–6 | Medium |
| 12 | **Compliance and trust**: external penetration test, SOC 2 Type II or ISO 27001, PCI DSS alignment statement | Enterprise sales | Months, external | Before selling externally |
| 13 | **Differentiators to market**: commit-reveal fairness, single-use asymmetric tokens, health-driven admission, on-prem option, outbound events | — | Docs and marketing | Low cost |

**Suggested order:**
1. Items 1–3: prove FlowGate at Tazkarti scale first. These items matter whether or not it is ever sold.
2. Items 4, 6 and 8: bot defence and mobile, which Tazkarti needs anyway.
3. Items 5, 7, 9 and 11: reach.
4. Items 10 and 12: only once there is a decision to offer FlowGate as a product to other companies.
