# 40 — Data Model & API Contracts (Proposed)

> These are design contracts for discussion, not code. Names and fields are proposals.

## 1. Redis data model (data plane, hot state)

**Slot strategy.**
- Every key belonging to one room uses the hash tag `{r:<roomId>}`. This keeps them in one cluster slot, so the room's Lua scripts are atomic.
- Per-visitor keys are hashed by `qid` and are therefore **spread across the cluster**.
- The enqueue path touches the room slot **only once per lease of 1,000 sequence numbers**, plus one cohort `ZADD` during the pre-queue. Pre-queue `ZADD`s all land on the room slot; see §1.3 for the mitigation.

### 1.1 Room-scoped keys (`{r:R}` slot)

| Key | Type | Content |
|---|---|---|
| `twr:{r:R}:state` | Hash | `phase` (idle, pre, queue, paused, post, dormant), `theta` (string decimal), `admittedCohort`, `admittedSeq`, `cohortN`, `seqLeased`, `redeemed`, `cancelled`, `activeSessions`, `outflowEff`, `cfgVersion`, `updatedAt`, `controllerEpoch` |
| `twr:{r:R}:lease` | String (PX TTL) | `controllerId:epoch`, the fencing token |
| `twr:{r:R}:seq` | String (int) | FIFO sequence counter; nodes `INCRBY 1000` to lease blocks |
| `twr:{r:R}:cohort` | ZSET | member `qid`, score = random key `k ∈ [0,1)`. Frozen at T0. |
| `twr:{r:R}:thetalog` | ZSET | member `tick timestamp`, score = θ. Used to find when a key became eligible. Trimmed to the validity window × 2. |
| `twr:{r:R}:inflow:{s}:{sec}` | String (int, TTL 120 s) | Sharded (s = 0..15) per-second inflow counters for safety-net detection |
| `twr:{r:R}:events` | Stream (MAXLEN ~1M) | Room-level events (phase change, tick metrics) |

### 1.2 Visitor-scoped keys (spread by `qid` / identity)

| Key | Type | TTL | Content |
|---|---|---|---|
| `twr:q:{qid}` | Hash | room end + 24 h | `rid`, `k`, `enqAt`, `status` (waiting, redeemed, cancelled, blocked, completed), `redirects`, `idh`, `iph`, `src` (web or app) |
| `twr:id:{R}:{idh}` | String | room end + 24 h | `qid`: dedupe, one place per identity per room (`SET NX`) |
| `twr:ev:{shard}` | Stream | capped | Visitor events (enqueued, redeemed, rejected, cancelled) for analytics |

### 1.3 Hot-spot mitigation for a large pre-queue
Cohort entries all go to one ZSET on one slot. A single slot handles about 80–100k `ZADD`/s, which is enough for the 50k/s target.

If we need more:
- **Option A:** shard the cohort into `S` ZSETs, `cohort:{s}`, placed on different slots. The visitor lands on shard `s = hash(qid) mod S`. At T0 the controller merges them in a k-way merge to compute θ. Since `k` is uniform, θ can also be found by binary search on `Σ ZCOUNT(cohort:s, 0, θ)`, costing O(S log N) per tick.
- **Option B:** don't store the cohort at all. The keys are uniform, so θ can be computed as `n / N` (the expected fraction). We then admit by threshold and accept a ±√N statistical deviation, about 0.07% at N = 2M. This is simplest, but admission counts become approximate.

**Proposal:** Option A with S = 1 by default, configurable up to 8.

### 1.4 Durability
- AOF `everysec`, one replica per primary across AZs.
- **What a failover can lose:** up to about 1 s of acknowledged writes. In practice that means:
  - some enqueues, whose visitors already hold *signed tickets*;
  - some redeem markers.
- **Recovery rules (ADR-0003):**
  - **Missing ticket.** A redeem whose `twr:q:{qid}` is missing but whose ticket signature is valid is **reconstructed** from the ticket. The identity dedupe is restored from `idh`.
  - **Sequence counter.** After a failover the controller bumps `seq` by `+leaseSize × nodes` so that numbers are never reused.
  - **θ.** It is never lower than the max in `thetalog` or the last published state (the controller also persists θ to PostgreSQL every 5 s as an extra floor).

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
     theme_id, default_locale, show_users_ahead bool, users_ahead_cap int,
     version int, created_by, updated_at)
room_config_version(room_id, version, snapshot jsonb, hash, signature, kid, published_at, published_by)
integration(id, tenant_id, name, hmac_kid, created_at)
integration_config_version(integration_id, version, rules jsonb, hash, signature, published_at, published_by)
   -- rules: ordered [{name, triggers:[{parts:[{validator, operator, value[], negate, ignoreCase}], logic}],
   --          action:{type: queue|cancel|ignore, roomId, cookieDomain, redirectLogic, forcedTarget, layout, locale}}]
access_rule(id, room_id|null, priority, conditions jsonb, action[block|challenge|bypass], expires_at)
invite_list(id, room_id, type[email|code|userId], ...) ; invite_entry(list_id, key_hash, used_at)
signing_key(kid, purpose[admission|ticket|snapshot], alg, public_key, status[active|next|retired], created_at)
audit_log(id, actor, action, entity, entity_id, before jsonb, after jsonb, at, ip)
room_stats_minute(room_id, minute, inflow, uniq_inflow, enqueued, redeemed, uniq_redeemed, cancelled,
     rejected_pow, rejected_captcha, rejected_rule, expired, noshow, queue_size, theta, outflow_target,
     outflow_eff, exp_wait_s, act_wait_p50_s, act_wait_p95_s)     -- MVP analytics (ClickHouse later)
queue_item_archive(room_id, qid, k, enq_at, redeemed_at, status, redirects, idh, iph, src)  -- partitioned by room
```

## 3. Token & ticket formats

All signed artefacts are **JWS compact, `alg: EdDSA` (Ed25519)**, with header `{alg, kid, typ}`. Verifiers **allowlist `alg` and `typ`** (no alg confusion). Claim names are kept short to save bytes.

### 3.1 Queue ticket (`typ: twr-ticket+jws`), held by the queue page

| Claim | Meaning |
|---|---|
| `rid` | room ID |
| `qid` | queue ID (128-bit random, base64url) |
| `k` | sort key: a decimal string `0.xxxx` (cohort) or an integer ≥ 1 encoded as `1+seq` |
| `iat` | issue time |
| `exp` | room end + grace |
| `idh` | optional: HMAC(identityPepper, userId), truncated to 16 B |
| `iph` | optional: HMAC(ipPepper, /24 or /64 prefix), for soft IP binding |
| `ph` | phase at enqueue (`pre` or `q`) |

### 3.2 Admission token (`typ: twr-adm+jws`), carried to the target as `?twr_token=`

| Claim | Meaning |
|---|---|
| `rid, qid` | room and queue ID |
| `rt` | reason: `queue`, `safetynet`, `bypass`, `idle`, `after`, `disabled`, `timeout`, `debug` (Queue-it parity) |
| `iat, exp` | `exp` is short (default 180 s): the window for arriving at the target |
| `sv` | session validity in minutes |
| `sm` | `f` (fixed) or `s` (sliding) |
| `idh?` | identity hash; the connector compares it with the logged-in user if the room needs it |
| `iph?` | IP-prefix hash (optional) |
| `jti` | unique ID. Connectors *may* keep a small LRU of used `jti`s to stop replay inside `exp`; this is best-effort. |

### 3.3 Connector session cookie `twr_s_{rid}`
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
  "theta": "1.000000|48211",    // cohort θ (decimal) or "1|<admittedSeq>" in the FIFO zone
  "cohortN": 1850000,
  "admittedCohort": 412000,
  "admittedSeq": 0,
  "rateTargetPerMin": 6000,
  "rateObservedPerMin": 5870,   // for ETA
  "usersAheadCap": null,
  "message": null,              // operator broadcast (localized keys)
  "sig": "<JWS of the above>"   // optional: lets clients/edge verify state authenticity
}
```
Headers: `Cache-Control: public, max-age=1, stale-while-revalidate=2, stale-if-error=30`.

**Client-side calculations:**
- **Eligible** if `k ≤ θ`.
- **Users ahead**:
  - cohort ticket: ≈ `k × cohortN − admittedCohort`;
  - FIFO ticket: `(cohortN − admittedCohort) + (seq − admittedSeq)`.
- **ETA** = usersAhead / `rateObservedPerMin`.

## 4. Data-plane API (Front API)

The base URL is `https://queue.tazkarti.com` (🔶 domain). JSON everywhere. Errors use RFC 7807 `application/problem+json` with a stable `code`.

| Method & path | Request | Response | Notes |
|---|---|---|---|
| `POST /v1/rooms/{rid}/challenge` | `{}` | `{challenge: JWS{rid, nonce, diff, exp}, algo:"sha256-lz"}` | Stateless. Difficulty is adaptive per room load and IP reputation. |
| `POST /v1/rooms/{rid}/enqueue` | `{challenge, solution, captchaToken?, target?: signedTargetRef, locale?}` + `Authorization: Bearer <tazkarti JWT>?` | `201 {ticket, qid, phase, k, stateUrl}` or `200` with the existing ticket (idempotent per identity) | 403 `ROOM_REQUIRES_LOGIN`, `CHALLENGE_FAILED`, `BLOCKED_BY_RULE`; 409 `ALREADY_IN_QUEUE` (returns the existing ticket); 410 `ROOM_ENDED`; 429 |
| `GET /v1/rooms/{rid}/state` | — | Room state document (§3.4) | CDN-cached |
| `GET /v1/rooms/{rid}/tickets/{qid}` | `X-TWR-Ticket` header | `{exactUsersAhead, status}` | Rate-limited to 1 request per 30 s per qid |
| `POST /v1/rooms/{rid}/redeem` | `{ticket}` | `200 {redirectUrl, admissionToken, expiresIn}` | 425 `NOT_YET_ELIGIBLE`, 410 `ELIGIBILITY_EXPIRED` (re-queue), 429 `MAX_REDIRECTS`, 423 `ROOM_PAUSED`, 403 `CANCELLED` |
| `POST /v1/rooms/{rid}/try-pass` | server-to-server; `X-TWR-Integration-Key` + HMAC request signature; `{clientIpHash, ua, url}` | `{decision: "pass", admissionToken}` or `{decision: "queue", queueUrl}` | Safety-net rooms |
| `POST /v1/rooms/{rid}/tickets/{qid}/cancel` | ticket, or internal service authentication | `204` | Leave the queue, or after-purchase cancel |
| `GET /.well-known/twr-jwks.json` | — | JWKS | Cached 1 h by connectors |
| `GET /v1/integrations/{iid}/config` | `Authorization: Bearer <integration read key>`; `If-None-Match` | Signed integration config snapshot | Also mirrored to the CDN or object storage |

**Connector ↔ client protocol (AJAX/SPA/mobile, parity with Queue-it):**
- Request header `X-TWR-Ajax: <current page URL>`.
- When the visitor must queue, the connector returns `200` with `X-TWR-Redirect: <queue URL>` and `Access-Control-Expose-Headers: X-TWR-Redirect`.
- Mobile apps open the queue URL in a WebView or a native screen, receive the admission token at the deep link `tazkarti://twr/return?twr_token=…`, and retry the API call with the `X-TWR-Token` header.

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
| `POST /keys/rotate?purpose=` | Key rotation workflow |
| `GET /audit` | Audit log |

**Internal events (RabbitMQ, exchange `twr`):** `twr.room.published`, `twr.room.phase_changed`, `twr.room.stats.minute`. TWR consumes `tazkarti.event.soldout`, `tazkarti.order.completed` and `tazkarti.checkout.health`.
