# 40 — Data Model & API Contracts (Proposed)

> These are design contracts for discussion, not code. Names and fields are proposals.

## 1. Redis data model (data plane, hot state) — rev 2

**Topology (ADR-0003 rev 2):**
- Every room is **pinned to one Redis primary**: a self-run Valkey/Redis instance with a replica in another failure domain and Sentinel failover (rev 3, ADR-0015), not Redis Cluster.
- All of a room's keys, including its per-visitor keys, live on that instance. Enqueue and redeem are therefore each **one atomic multi-key Lua call**.
- Analytics streams live on a **separate** instance.
- Keys are prefixed `flowgate:{R}:` (R = room ID) for readability. Should we ever move to Redis Cluster, the `{R}` hash tag keeps them co-located.

### 1.1 Room keys

| Key | Type | Content |
|---|---|---|
| `flowgate:{R}:state` | Hash | `phase` (idle/pre/queue/paused/post/dormant), `theta` (int64), `admittedCohort`, `admittedSeq`, `cohortN`, `redeemed`, `cancelled`, `outflowEff`, `cfgVersion`, `epoch`, `t0At`, `lastResumeAt`, `pausedTotalMs`, `updatedAt` |
| `flowgate:{R}:lease` | String (PX 3000) | `controllerId:epoch`. The epoch comes from a PostgreSQL sequence. Written with `WAIT 1`. |
| `flowgate:{R}:seq` | String (int) | **Dense** FIFO counter (`INCR` inside the enqueue Lua; no leasing) |
| `flowgate:{R}:cohort` | ZSET | member `qid`, score `k` (integer in [0, 2^52); every key incl. FIFO `2^52 + seq` stays below 2^53, so it is exact in a double — Lua numbers, ZSET scores and JS numbers are all IEEE-754 doubles). Frozen atomically by `phase=queue`. |
| `flowgate:{R}:thetalog` | ZSET | member = `"<tickMs>:<pausedTotalMs>"` (review H6; legacy members are just `<tickMs>`), score = θ. Trimmed to 2 × validity. |
| `flowgate:{R}:outcomes` | Stream | `qid status redirects at`, XADDed by redeem/cancel (review H11), `MAXLEN ~ 100000`. The leader drains it to `queue_item_outcome` (idempotent) and XDELs. |
| `flowgate:{R}:bucket` | Hash | `tokens`, `cap`, `refilledAt`. Redeem token bucket; refilled by the controller and consumed by the redeem Lua. |
| `flowgate:{R}:inflow` | Hash | `{podId}:{sec}` → count, flushed by pods every second; summed by the controller (safety net) |
| `flowgate:{R}:pow:{nonce}` | String (TTL = challenge expiry) | Single-use PoW challenges (`SET NX`) |

### 1.2 Visitor keys (same instance as the room)

| Key | Type | TTL | Content |
|---|---|---|---|
| `flowgate:{R}:q:{qid}` | Hash | room end + 24 h | `k`, `ph` (pre/q), `enqAt`, `status` (waiting/redeemed/cancelled/blocked/completed), `redirects`, `idh`, `iph`, `tgt` |
| `flowgate:{R}:jti:{jti}` | String | token `exp` + 60 s | Single-use admission consumption (`SET NX`), optional per room |

**Identity dedupe needs no separate key.** For identified visitors, `qid = base64url(HMAC(roomSecret, R‖idh))[0..22]`, so `HSETNX flowgate:{R}:q:{qid}` *is* the dedupe. This makes retries idempotent and means an item can be rebuilt from a ticket.

### 1.3 Capacity per room instance
- **Memory:** about 300 B per visitor in the item hash, plus about 80 B in the cohort ZSET. 2M visitors ≈ 0.8 GB, under 2 GB with overhead.
- **Throughput:** enqueue is about 4–6 commands in one Lua call. Expect **25–40k enqueues/s per primary**; the Phase 0 benchmark confirms it.
  - Beyond that, the Front API returns `429 + Retry-After`.
  - **Pre-queue arrivals lose nothing by retrying**, because order is random. That is where mega bursts happen.
  - After T0, FIFO order is by successful enqueue time, which is acceptable.
- **If one primary is ever not enough** (e.g. 5M people in one pre-queue within seconds):
  - **Option B:** for anonymous pre-queue visitors, issue a **stateless ticket** with no Redis write (the random `k` is signed into the ticket; per-pod counters give N), and set θ statistically as `θ = (admitted+n)/N × 2^52`. The admitted count is then approximate (±√N).
  - Or shard the cohort over several instances and merge at T0.
  - Both are documented options, not v1.

### 1.4 Durability and recovery (honest version)
- Replication is **asynchronous**. AOF `everysec` protects against process crashes, **not** against losing writes that never reached the replica before a failover.
- **Control state** (θ, lease, epoch, bucket config) is written with `WAIT 1 100ms` (about 1 write/s per room, negligible). The controller also **checkpoints `{θ, seqHWM, cohortN, admittedCohort, admittedSeq, epoch}` to PostgreSQL every 1 s**.
- **Reliable outbox:** redeemed, cancelled and completed qids (at about the outflow rate) go to PostgreSQL through an outbox.
- **After a failover:**
  - θ is restored to `max(redis θ, PG checkpoint)`.
  - `seq` is set to `max(redis seq, PG seqHWM) + margin`. The margin is the maximum enqueue rate × the checkpoint interval × 2, so a FIFO key is never reused.
  - A redeem for a **missing item with a valid ticket** rebuilds the item from the ticket (the deterministic `qid` and `k` make this safe). Its status is then taken from the PG outbox, so a cancelled or redeemed item is not revived.
- **What can still be lost:** about 1 s of enqueues. Those visitors hold tickets and are rebuilt lazily. Anonymous dedupe within that window is lost, which allows a small double-enqueue.
- **Per-visitor RPO:** waiting state is "recoverable from tickets". Redeemed and cancelled state follows the outbox lag (target ≤ 2 s).

## 2. PostgreSQL data model (control plane, system of record)

```
tenant(id, name, region, cell_id, created_at)                 -- SaaS-ready; one row "tazkarti" for now
room(id, tenant_id, slug, display_name, status, mode[scheduled|safety_net|always],
     prequeue_start_at, start_at, end_at, timezone,
     outflow_per_min, outflow_min, outflow_max, dynamic_outflow bool, health_slo jsonb,
     max_active_sessions, session_validity_min, session_mode[fixed|sliding],
     queue_number_validity_min, max_redirects_per_qid, noshow_comp bool,
     identity_policy[none|optional|required], dedupe_scope,
     captcha_policy, pow_policy jsonb, fail_policy[open|closed],
     idle_logic, after_logic, after_redirect_url, target_url, target_url_allowlist text[],
     layout_id, allowed_layout_ids text[], default_locale, show_users_ahead bool, users_ahead_cap int,
     single_use_admission bool, linked_room_ids text[], redis_instance text, expected_peak int,
     version int, created_by, updated_at)
room_config_version(room_id, version, snapshot jsonb, hash, signature, kid, published_at, published_by)
integration(id, tenant_id, name, hmac_kid, created_at)
integration_config_version(integration_id, version, rules jsonb, hash, signature, published_at, published_by)
   -- rules: ordered [{name, triggers:[{parts:[{validator, operator, value[], negate, ignoreCase}], logic}],
   --          action:{type: queue|cancel|ignore, roomId, cookieDomain, redirectLogic, forcedTarget, layout, locale}}]
layout(id, tenant_id, name, mode[theme|blocks|html], draft jsonb, draft_updated_by, draft_updated_at,
     published_version int, created_by, created_at)                    -- ADR-0018
layout_version(layout_id, version, doc jsonb, hash, object_key, published_at, published_by, approved_by)
   -- doc = LayoutDoc (packages/protocol/src/layout.ts); object_key = layouts/{layoutId}/{version}.json
asset(id, tenant_id, sha256, mime, bytes, width, height, object_key, original_name, uploaded_by, uploaded_at)
access_rule(id, room_id|null, priority, conditions jsonb, action[block|challenge|bypass], expires_at)
invite_list(id, room_id, type[email|code|userId], ...) ; invite_entry(list_id, key_hash, used_at)
signing_key(kid, purpose[admission|ticket|snapshot], alg, public_key, status[active|next|retired], created_at)
audit_log(id, actor, action, entity, entity_id, before jsonb, after jsonb, at, ip)
room_stats_minute(room_id, minute, inflow, uniq_inflow, enqueued, redeemed, uniq_redeemed, cancelled,
     rejected_pow, rejected_captcha, rejected_rule, expired, noshow, queue_size, theta, outflow_target,
     redeem_throttled,
     outflow_eff, exp_wait_s, act_wait_p50_s, act_wait_p95_s)     -- MVP analytics (ClickHouse later)
room_checkpoint(room_id, epoch, theta, seq_hwm, cohort_n, admitted_cohort, admitted_seq, at)  -- every 1 s (DR floor)
queue_item_outcome(room_id, qid, status[redeemed|cancelled|completed|blocked], redirects, at) -- outbox, at about the outflow rate
queue_item_archive(room_id, qid, k, enq_at, redeemed_at, status, redirects, idh, iph, src)  -- partitioned by room; written after the room ends
```

## 3. Token & ticket formats

All signed artefacts are **JWS compact, `alg: EdDSA` (Ed25519)**, with header `{alg, kid, typ}`. Verifiers **allowlist `alg` and `typ`** (no alg confusion). Claim names are kept short to save bytes.

### 3.1 Queue ticket (`typ: flowgate-ticket+jws`), held by the queue page

| Claim | Meaning |
|---|---|
| `rid` | room ID |
| `qid` | queue ID (128-bit random, base64url) |
| `k` | FIFO tickets only: the integer `2^52 + seq` |
| `ke` | Cohort tickets only: `k` encrypted with AES-256-GCM under the room's **reveal key**. The key is published in `/state` at T0 (commit-reveal, ADR-0007). |
| `tgt` | Signed target URL reference. Re-checked against the room's target allowlist at redeem. |
| `iat` | issue time |
| `exp` | room end + grace |
| `idh` | optional: HMAC(identityPepper, userId), truncated to 16 B |
| `iph` | optional: HMAC(ipPepper, /24 or /64 prefix), for soft IP binding |
| `ph` | phase at enqueue (`pre` or `q`) |

### 3.2 Admission token (`typ: flowgate-adm+jws`), carried to the target as `?flowgate_token=`

| Claim | Meaning |
|---|---|
| `rid, qid` | room and queue ID |
| `rt` | reason: `queue`, `safetynet`, `bypass`, `idle`, `after`, `disabled`, `timeout`, `debug` (Queue-it parity) |
| `iat, exp` | `exp` is short (≤ 120 s): the window for arriving at the target |
| `tgt` | Target URL. The connector checks it matches the request host and path prefix. |
| `sv` | session validity in minutes |
| `sm` | `f` (fixed) or `s` (sliding) |
| `idh?` | identity hash; the connector compares it with the logged-in user if the room needs it |
| `iph?` | IP-prefix hash (optional) |
| `jti` | Unique ID. In rooms with `singleUseAdmission`, the connector consumes it **once** through `POST /v1/admissions/{jti}/consume` (a `SET NX` on the room instance), so a copied URL is useless. A per-pod LRU alone would only be best-effort. |

### 3.3 Connector session cookie `flowgate_s_{rid}`
- Value: `v1.{kid}.{rid}.{qid}.{iatSec}.{sv}.{sm}.{rt}.{idh?}.{mac}`
- `mac = HMAC-SHA256(integrationKey[kid], all preceding fields)`, compared in constant time.
- Attributes: `Secure; HttpOnly; SameSite=Lax; Path=/; Domain=<configured>`. Lifetime is enforced server-side as `iat + sv` (fixed), or re-issued on activity (sliding).

### 3.4 Room state document (`GET /v1/rooms/{rid}/state`, CDN-cacheable)

```json
{
  "v": 1842,                    // monotonically increasing state version
  "rid": "ahly-zamalek-2026",
  "phase": "queue",             // idle | pre | queue | paused | post | dormant
  "startsAt": "2026-12-28T18:00:00Z",
  "theta": 1407374883553280,    // JSON number, always < 2^53 so exact; < 2^52 = cohort zone, ≥ 2^52 = FIFO zone (2^52 + admittedSeq)
  "revealKey": "base64url…",    // present only from T0 on: decrypts cohort tickets' ke
  "cohortN": 1850000,
  "admittedCohort": 412000,
  "admittedSeq": 0,
  "rateTargetPerMin": 6000,     // the outflow in force: with dynamic outflow (wave 6) the effective AIMD value, not the configured start value
  "rateObservedPerMin": 5870,   // for ETA
  "usersAheadCap": null,
  "pollAfterSec": 15,           // server-directed poll interval (Queue-it parity, R4); client uses min(this, ETA/2, validity/3)
  "message": null,              // operator broadcast {en, ar} or null
  "layoutRef": "tazkarti-final@7", // published LayoutDoc "{layoutId}@{version}" (ADR-0018); null = built-in default
  "issuedAt": 1798200000000     // epoch ms from Redis TIME; with v, the client's staleness check (no exp)
}
```
The whole document is delivered as a **JWS** (`typ: flowgate-state+jws`, Ed25519). The SPA **must verify** it with the pinned key before acting on θ.

**CDN rules:**
- Cache key = **path only** (query strings stripped).
- `Cache-Control: public, max-age=1, stale-while-revalidate=2, stale-if-error=30`.
- Unknown rooms are negatively cached as 404 for 30 s.

**Client-side calculations:**
- **Eligible** if `k ≤ θ`.
- **Users ahead**:
  - cohort ticket (after T0): ≈ `(k / 2^52) × cohortN − admittedCohort`;
  - FIFO ticket: `(cohortN − admittedCohort) + (seq − admittedSeq)`.
- **Before T0:** the visitor sees "you're in the draw" and no position.
- **ETA** = usersAhead / `rateObservedPerMin`.

## 4. Data-plane API (Front API)

The base URL is `https://queue.tazkarti.com` (🔶 domain). JSON everywhere. Errors use RFC 7807 `application/problem+json` with a stable `code`.

| Method & path | Request | Response | Notes |
|---|---|---|---|
| `POST /v1/rooms/{rid}/challenge` | `{}` | `{challenge: JWS{rid, nonce, ipp (IP-prefix hash), diff, exp}, algo:"scrypt-lz"}` | Memory-hard PoW. Difficulty adapts to room load and IP reputation. Single use via `flowgate:{R}:pow:{nonce}`. |
| `POST /v1/rooms/{rid}/enqueue` | `{challenge, solution, captchaToken? (risk-based only), target: signedTargetRef, idempotencyKey, locale?}` + `Authorization: Bearer <tazkarti JWT>?` | `201 {ticket, qid, phase, stateUrl}`, or `200` with the existing ticket (idempotent). **`k` is never returned in plaintext before T0.** | 403 `ROOM_REQUIRES_LOGIN`, `CHALLENGE_FAILED`, `BLOCKED_BY_RULE`; 409 `ALREADY_IN_QUEUE` (returns the existing ticket); 410 `ROOM_ENDED`; 429 |
| `GET /v1/rooms/{rid}/state` | — | Room state document (§3.4) | CDN-cached |
| `GET /v1/rooms/{rid}/tickets/{qid}` | `X-FlowGate-Ticket` header | `{exactUsersAhead, status}` | Rate-limited to 1 request per 30 s per qid |
| `POST /v1/rooms/{rid}/redeem` | `{ticket}` | `200 {redirectUrl, admissionToken, expiresIn}` | 425 `NOT_YET_ELIGIBLE` or `RATE_LIMITED` + `Retry-After` (bucket empty), 410 `ELIGIBILITY_EXPIRED` (re-queue), 429 `MAX_REDIRECTS`, 423 `ROOM_PAUSED`, 403 `CANCELLED` |
| `POST /v1/admissions/{jti}/consume` | Connector; HMAC-signed request | `204` the first time, `409 ALREADY_USED` after that | Optional per room (`singleUseAdmission`) |
| `POST /v1/rooms/{rid}/try-pass` | server-to-server; `X-FlowGate-Integration-Key` + HMAC request signature; `{clientIpHash, ua, url}` | `{decision: "pass", admissionToken}` or `{decision: "queue", queueUrl}` | Safety-net rooms |
| `POST /v1/rooms/{rid}/tickets/{qid}/cancel` | ticket, or internal service authentication | `204` | Leave the queue, or after-purchase cancel |
| `GET /.well-known/flowgate-jwks.json` | — | JWKS | Cached 1 h by connectors |
| `GET /v1/integrations/{iid}/config` | `Authorization: Bearer <integration read key>`; `If-None-Match` | Signed integration config snapshot | Also mirrored to the CDN or object storage |

**Connector ↔ client protocol (AJAX/SPA/mobile, parity with Queue-it):**
- Request header `X-FlowGate-Ajax: <current page URL>`.
- When the visitor must queue, the connector returns `200` with `X-FlowGate-Redirect: <queue URL>` and `Access-Control-Expose-Headers: X-FlowGate-Redirect`.
- **Mobile apps (rev 3, D12, ADR-0016): native queue screens, no WebView.**
  - A protected Tazkarti API called by the app gets `403` with `X-FlowGate-Queue: {rid}` and a JSON body `{code: "QUEUE_REQUIRED", rid, enqueueUrl}`; the app then opens its native queue screen.
  - The app calls the same Front API (`challenge` or attestation, `enqueue`, `state`, `redeem`) directly, stores the ticket in the Keychain / Android Keystore, and polls the Cloudflare-cached `/state`.
  - After `redeem` it retries the API call with `X-FlowGate-Token: <admission token>`. The connector verifies it and returns `X-FlowGate-Session: <HMAC session token>`, which the app sends on later calls instead of a cookie.
  - No deep links or custom URL schemes are needed, because the token never leaves the app.
- **Double-queue exemption (F15):** an integration rule can list linked rooms. A valid session cookie for room A counts as a pass for room B (`rt=exempt`), evaluated in the connector.

## 5. Control-plane API (Admin, NestJS)

The base path is `/admin/v1`. Authentication is Tazkarti SSO (OIDC) for humans and scoped API keys (hashed, with `kid`) for automation. RBAC applies. **Every mutation is audited.** Rate limits are generous, but the control plane is isolated from the data plane.

| Method & path | Purpose |
|---|---|
| `GET/POST /rooms`, `GET/PATCH/DELETE /rooms/{id}` | Room CRUD. A PATCH creates a draft. |
| `POST /rooms/{id}/publish` | Publish the draft as a new immutable config version |
| `POST /rooms/{id}/actions/{pause\|resume\|end\|admit-all\|block-new}` | Live operations, which take effect within 1 tick |
| `PUT /rooms/{id}/outflow` | `{perMin, mode: manual\|dynamic, min?, max?}` |
| `POST /rooms/{id}/broadcast` | Message shown on the queue page |
| `GET /rooms/{id}/stats/summary` / `GET /rooms/{id}/stats/series?metric=&from=&to=&step=` | Statistics |
| `GET /rooms/{id}/visitors/{qid}` / `POST /rooms/{id}/visitors/{qid}/cancel` | Visitor support (look up by qid or identity) |
| `GET/POST /integrations`, `POST /integrations/{id}/config/publish`, `GET /integrations/{id}/config/versions`, `POST …/rollback/{version}` | Integration rules with versioning and rollback |
| `GET/POST /access-rules`, `/invite-lists` | Abuse controls |
| `GET/POST /layouts`, `GET/PATCH /layouts/{id}` | Layouts (ADR-0018). A PATCH edits the draft `LayoutDoc`. |
| `POST /layouts/{id}/validate` | Schema, limits, sanitization, required slot, URL allowlist, contrast. Returns the sanitized document and warnings. |
| `POST /layouts/{id}/publish`, `POST /layouts/{id}/approve`, `GET /layouts/{id}/versions`, `POST /layouts/{id}/rollback/{version}` | Publish an immutable version (HTML mode needs approval first); versions and rollback |
| `POST /assets` (multipart) | Upload a logo, background or image: MIME sniffing, EXIF strip, re-encode, content-addressed storage |
| `PUT /rooms/{id}/layout` | `{layoutId, allowedLayoutIds}`. The room's state document carries `layoutRef` from the next tick. |
| `POST /keys/rotate?purpose=` | Key rotation workflow |
| `GET /audit` | Audit log |

**Internal events (RabbitMQ, exchange `flowgate`):** `flowgate.room.published`, `flowgate.room.phase_changed`, `flowgate.room.stats.minute`. FlowGate consumes `tazkarti.event.soldout`, `tazkarti.order.completed` and `tazkarti.checkout.health`.
