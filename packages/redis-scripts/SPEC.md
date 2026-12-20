# @flowgate/redis-scripts — Lua contract (ARCHITECT-OWNED)

Source of truth: docs/queue-it-research/30 §4 and 40 §1. Keys use the prefix `flowgate:{R}:` (R = room id).
All scripts run on **one** Valkey/Redis instance per room (no Cluster). Each data-plane request makes **one** EVALSHA.

Shared rules:

- Time = `redis.call('TIME')` → `nowMs = sec*1000 + floor(usec/1000)`. Never pass time from Node.
- Numbers: every `k` and `theta` < 2^53 (cohort `k ∈ [0, 2^52)`, FIFO `k = 2^52 + seq`).
  Store them in hashes as integer strings. `FIFO_BASE = 4503599627370496`.
- Return format: a Lua table `{status, ...}`, where `status` is `"OK"` or an `ApiErrorCode` from
  `packages/protocol/src/contract.ts`, followed by named values as **flat key/value pairs**
  (e.g. `{"OK","k","123","ph","pre"}`). The TS wrapper turns this into a typed object.
- The state hash `flowgate:{R}:state` fields are listed in doc 40 §1.1. Missing hash → `ROOM_NOT_FOUND`.

## enqueue.lua

KEYS: 1 state, 2 item `q:{qid}`, 3 cohort, 4 seq, 5 pow `pow:{nonce}` (or a dummy key when PoW is off; ARGV[7]=0)
ARGV: 1 qid, 2 kRand (CSPRNG integer < 2^52, decimal string), 3 tgt, 4 idh ("" if none), 5 iph ("" if none),
6 itemTtlMs, 7 powEnabled (0/1), 8 powTtlMs

**Wave 3 order (finding #35):** dedupe runs before the PoW single-use check, so a retry of a lost reply
returns the same place.

1. `phase = HGET state phase`. nil → `ROOM_NOT_FOUND`; `post` → `ROOM_ENDED`; `idle`/`dormant` → `ROOM_NOT_OPEN`.
   `pre`, `queue` and `paused` accept enqueues.
2. Dedupe: if item exists → return `{"ALREADY_IN_QUEUE","k",k,"ph",ph,"enqAt",enqAt}` (no PoW check). Idempotent:
   the Front API re-issues the same ticket.
3. If powEnabled: `SET pow 1 NX PX powTtlMs`. If it returns nil → `CHALLENGE_FAILED` (replayed challenge for a
   different place).

The Front API makes anonymous retries land on the same item by deriving the qid deterministically:
identified → `deterministicQid(roomSecret, rid, idh)`; anonymous →
`deterministicQid(roomSecret, rid, "anon:" + challengeNonce + ":" + idempotencyKey)`. Replaying a challenge with
the same idempotency key therefore returns the same place; any other replay fails at step 3.
4. `pre` → `k = kRand`, `ZADD cohort k qid`, `ph = "pre"`. Otherwise → `seq = INCR seq`, `k = FIFO_BASE + seq`, `ph = "q"`.
5. `HSET item k ph enqAt=nowMs status=waiting redirects=0 tgt [idh] [iph]`, then `PEXPIRE item itemTtlMs`.
6. Return `{"OK","k",k,"ph",ph,"enqAt",nowMs}`.

## redeem.lua

KEYS: 1 state, 2 item, 3 cohort, 4 thetalog, 5 bucket
ARGV: 1 qid, 2 ticketK ("" when the ticket carries `ke` and the API has not decrypted it), 3 validityMs, 4 maxRedirects,
5 rebuildTtlMs ("" = never rebuild), 6 tgt (wave 4, review #81)

1. phase: nil → `ROOM_NOT_FOUND`; `paused` → `ROOM_PAUSED`; `post` → `ROOM_ENDED`; `pre`/`idle`/`dormant` → `NOT_YET_ELIGIBLE`.
2. Item missing: if rebuildTtlMs = "" or ticketK = "" → `INVALID_TICKET`. Otherwise **rebuild from the signed
   ticket** (the API has verified its signature and expiry, so the item was lost to a failover or wipe):
   `HSET item k=ticketK ph=(pre|q) status=waiting redirects=0 tgt rebuilt=1`, `PEXPIRE item rebuildTtlMs`,
   cohort tickets also `ZADD cohort NX ticketK qid`, `HINCRBY state rebuilt 1`; then continue as `waiting`.
   Known trade-off: an item cancelled and then lost comes back (rare; accepted).
   If ticketK ≠ "" and ≠ item.k → `INVALID_TICKET`.
   If `k < FIFO_BASE` and `ZSCORE cohort qid` ≠ k → `INVALID_TICKET`.
3. status `cancelled` → `CANCELLED`; `blocked` → `BLOCKED_BY_RULE`; `completed` → `ALREADY_USED`.
   `waiting` and `redeemed` continue (re-redeem = "token lost" fallback).
4. `theta = HGET state theta`. If `k > theta` → `{"NOT_YET_ELIGIBLE","theta",theta}`.
5. `tEligible` = member (tick ms) of `ZRANGEBYSCORE thetalog k +inf WITHSCORES LIMIT 0 1`. None → `ELIGIBILITY_EXPIRED`.
   `start = max(tEligible, lastResumeAt or 0)`. If `nowMs - start > validityMs` → `ELIGIBILITY_EXPIRED`.
6. If redirects ≥ maxRedirects → `MAX_REDIRECTS`.
7. Bucket: if `tokens < 1` → `{"RATE_LIMITED","retryAfterMs", ceil((1-tokens)/ratePerMs)}`, using bucket field
   `ratePerMs` (default 1000 ms when it is 0). Otherwise `HINCRBYFLOAT bucket tokens -1`.
8. `HINCRBY item redirects 1`. If status was `waiting`: `HSET item status redeemed`, `HINCRBY state redeemed 1`,
   and return `first=1`.
9. Return `{"OK","k",k,"redirects",n,"first",0|1}`.

## lease.lua (acquire or renew the controller lease)

KEYS: 1 lease, 2 state ARGV: 1 controllerId, 2 epoch, 3 ttlMs

- If the lease is absent → `SET lease "id:epoch" PX ttl`, return `{"OK","acquired","1"}`.
- If the lease equals `"id:epoch"` → `PEXPIRE`, return `{"OK","acquired","0"}`.
- Otherwise → `{"FENCED","holder",value}`.
- Also, if `HGET state epoch` > epoch → `FENCED` (a newer epoch exists). The caller runs `WAIT 1` afterwards.

## tick.lua (controller only; fenced)

KEYS: 1 state, 2 lease, 3 thetalog, 4 bucket, 5 cohort, 6 seq
ARGV: 1 controllerId, 2 epoch, 3 advanceN (non-negative integer: positions to make eligible this tick),
4 refillTokens (float), 5 bucketCap (float), 6 ratePerMs (float, refill rate for Retry-After),
7 phaseCmd ("" | "pre" | "queue" | "pause" | "resume" | "post" | "dormant" | "idle"), 8 maxLogEntries

1. Fencing: the lease must equal `"id:epoch"` and `HGET state epoch` ≤ epoch, otherwise return `{"FENCED"}`.
   `HSET state epoch epoch`.
2. Phase command (only valid transitions; others → `{"BAD_REQUEST","reason","transition"}`):
   - idle→pre; idle→queue; pre→queue (**T0**: `HSET phase queue t0At now cohortN=ZCARD cohort` atomically);
   - queue→paused (`pausedAt = now`); paused→queue (`lastResumeAt = now`, `pausedTotalMs += now - pausedAt`);
   - any → post; idle↔dormant; dormant→queue.
3. Advance (only when phase = `queue` and advanceN > 0):
   - `a = min(advanceN, cohortN - admittedCohort)`. If a > 0: `admittedCohort += a`;
     `candidate = score of ZRANGE cohort (admittedCohort-1) (admittedCohort-1) WITHSCORES`.
   - remaining `n = advanceN - a`. If n > 0: `b = min(n, (GET seq or 0) - admittedSeq)`; `admittedSeq += b`;
     if admittedSeq > 0 then `candidate = FIFO_BASE + admittedSeq`.
   - `theta = max(theta, candidate)` (monotonic). If theta increased: `ZADD thetalog theta nowMs`
     (member = nowMs as string, score = theta), then `ZREMRANGEBYRANK thetalog 0 -(maxLogEntries+1)`.
   - Edge case: when the cohort is fully admitted and FIFO is empty, theta stays put.
4. Bucket: `tokens = min(cap, tokens + refillTokens)`; `HSET bucket tokens cap refilledAt=now ratePerMs`.
5. `HSET state updatedAt now`. Return `{"OK", <all state fields as k/v>, "tokens", tokens, "seq", seqValue}`.

**Wave 2 extension (backward compatible; optional ARGV, "" = off):**
ARGV 9 `autoPreAtMs`, 10 `autoT0AtMs`, 11 `autoEndAtMs` (epoch ms from the room schedule).
Evaluated with Redis TIME **before** step 2 and only when ARGV 7 is "": idle and now ≥ autoPreAtMs → pre;
(idle or pre) and now ≥ autoT0AtMs → queue (the T0 transition, same fields as above); phase ∉ {post} and
now ≥ autoEndAtMs → post. At most one automatic transition per tick, except idle→queue when both pre and T0
are due. Step 5 also does `HINCRBY state sv 1` and returns it as `sv` (the RoomStateDoc `v`).

## consume.lua (single-use admission)

KEYS: 1 `jti:{jti}` ARGV: 1 ttlMs → `SET NX PX`: OK → `{"OK"}`, exists → `{"ALREADY_USED"}`.

## cancel.lua

KEYS: 1 state, 2 item ARGV: 1 reason (`cancelled` | `completed` | `blocked`)

- Item missing → `INVALID_TICKET`. Otherwise `HSET status reason`; `HINCRBY state cancelled 1` when reason = cancelled.
  Return `{"OK","previous",oldStatus}`.

## rank.lua (exact users ahead; rate-limited by the API)

KEYS: 1 state, 2 item, 3 cohort, 4 seq

- cohort item: `ahead = ZCOUNT cohort -inf (k` (exclusive), minus admittedCohort, floored at 0.
- FIFO item: `ahead = (cohortN - admittedCohort) + (seq_k - 1 - admittedSeq)`, floored at 0.
- Return `{"OK","ahead",n}`.

## restore.lua (DR / failover floor, doc 60 §1.2)

KEYS: 1 state, 2 seq ARGV: 1 epoch, 2 theta, 3 seqHwm, 4 margin, 5 cohortN, 6 admittedCohort, 7 admittedSeq, 8 phase (optional)

- `seq = max(GET seq or 0, seqHwm + margin)`. Then `theta`, `admittedCohort`, `admittedSeq` and `cohortN` = max(current, given).
- Set `phase = ARGV[8]` when it is `idle`, `pre` or `dormant` (checkpoint taken before anyone was admitted); otherwise `phase = paused` (live rooms come back paused for an operator). Return `{"OK"}`.

## ticket-status.lua (wave 2; `GET /tickets/{qid}`, rate-limited by the API)

KEYS: 1 state, 2 item, 3 cohort, 4 seq, 5 thetalog ARGV: 1 qid, 2 validityMs

- Item missing → `INVALID_TICKET`. Cohort item not in cohort (ZSCORE ≠ k) → `INVALID_TICKET`.
- `ahead`: same as rank.lua. Before T0 (phase `pre`/`idle`) for a cohort item, return ahead `""` (unknown; D10).
- `eligible = phase ∈ {queue, paused} and k ≤ theta`.
- If eligible: `tEligible` = score-ordered first thetalog entry with score ≥ k (same as redeem);
  `eligibleUntil = max(tEligible, lastResumeAt) + validityMs`. While paused, return
  `eligibleUntil = ""` (clock stopped). Otherwise `""`.
- Return `{"OK","status",status,"k",k,"ahead",n|"","eligible","1"|"0","eligibleUntil",ms|"","now",nowMs}`.

## publish-state.lua (wave 2; controller only; fenced)

KEYS: 1 lease, 2 statejws ARGV: 1 controllerId, 2 epoch, 3 jws, 4 ttlMs

- Lease must equal `"id:epoch"`, otherwise `{"FENCED"}`. `SET statejws jws PX ttlMs`. Return `{"OK"}`.
- ttlMs is about 10 × tick, so a dead controller's state disappears and the Front API answers
  `503` (fail closed) rather than serving a stale θ forever.

## Room config and state (wave 2)

- `flowgate:{R}:config`: `RoomConfigSnapshot` JSON (contract.ts), written by the control plane, announced on
  pub/sub `flowgate:config` (message = rid). Not used inside Lua.
- `flowgate:{R}:statejws`: latest signed `RoomStateDoc`, written only by publish-state.lua.

## TypeScript wrapper (src/)

- `roomKeys(rid)` → all key names; `itemKey(rid,qid)`, `powKey(rid,nonce)`, `jtiKey(rid,jti)`.
- `registerScripts(redis: Redis)` → `defineCommand` for each script.
- Typed functions: `enqueue`, `redeem`, `acquireLease`, `tick`, `consume`, `cancel`, `rank`, `restore`. Each returns a
  discriminated union `{ ok: true, ... } | { ok: false, code: ApiErrorCode | "FENCED", ... }`.
- `createRoom(redis, rid, init)`: test/dev helper that writes the initial state (`phase`, `theta=0`, counters) and bucket.

## Safety net (wave 5; doc 30 §4.7, §5.4)

### try-pass.lua (Front API; read-only)

KEYS: 1 state. `phase` nil → `ROOM_NOT_FOUND`. `queue`/`paused` → `{"OK","decision","queue","ph",phase}`;
every other phase (`dormant`, `idle`, `pre`, `post`: the net is not engaged) → `decision "pass"`.
It writes nothing and counts nothing: inflow is counted **in pod memory** (every `try-pass` request,
whatever the answer) and flushed by `inflow-flush.lua`. The route needs no `rt` from Lua: PASS → `rt=safetynet`.

### inflow-flush.lua (Front API, once per second per room per pod)

KEYS: 1 `flowgate:{R}:inflow` ARGV: 1 podId, 2 count, 3 hashTtlSec
`HINCRBY inflow "{podId}:{epochSec}" count` (epochSec from Redis `TIME`), then `EXPIRE inflow hashTtlSec` (default 900 s,
a backstop only). Cleanup of old fields is done by the controller in `safetynet.lua`.

### safetynet.lua (controller only; fenced; one call per tick for `mode = safety_net` rooms)

KEYS: 1 state, 2 lease, 3 inflow, 4 cohort, 5 seq
ARGV: 1 controllerId, 2 epoch, 3 activatePerMin, 4 deactivatePerMin, 5 deactivateAfterMin, 6 windowSec (60), 7 minuteMs (60000)

1. Fencing as in tick.lua. Missing state → `ROOM_NOT_FOUND`.
2. `inflow` = sum of fields `{pod}:{sec}` with `sec > now-windowSec` (Redis TIME). Fields with `sec ≤ now-2·windowSec`
   (or malformed) are `HDEL`ed.
3. `dormant` and `inflow ≥ activatePerMin` → `HSET phase queue t0At now cohortN ZCARD(cohort) snLowSince 0 snActivatedAt now`,
   `HINCRBY snActivations 1`. Enqueues issue FIFO keys (`2^52 + seq`) from that moment.
4. `queue`: `waiting = (cohortN - admittedCohort) + (seq - admittedSeq)`. If `waiting ≤ 0` and `inflow < deactivatePerMin`:
   first time sets `snLowSince = now` (persisted in the room hash, so a controller failover keeps the streak);
   once `now - snLowSince ≥ deactivateAfterMin·minuteMs` → `phase dormant`, `snLowSince 0`. Any other tick resets `snLowSince` to 0.
5. Other phases (`paused`, `idle`, `pre`, `post`) are left alone. A transition does `HINCRBY sv 1`.
6. Returns `{"OK","transition","activated"|"deactivated"|"","inflow",n,"lowSince",ms,"ph",phase}`.
