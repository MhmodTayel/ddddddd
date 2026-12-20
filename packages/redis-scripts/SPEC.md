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
5 rebuildTtlMs ("" = never rebuild), 6 tgt (wave 4, review #81), 7 cap, 8 sessionMs,
9 enqAtMs (wave 7, review #124: optional trailing; epoch ms, "" = none), 10 outcomesMaxLen (review H11, default 100000)
KEYS (appended, review H11): 7 outcomes (`flowgate:{R}:outcomes` stream)

1. phase: nil → `ROOM_NOT_FOUND`; `paused` → `ROOM_PAUSED`; `post` → `ROOM_ENDED`; `pre`/`idle` → `NOT_YET_ELIGIBLE`.
   **`dormant` (review H15)** is handled like `queue`: a safety-net room that deactivated still lets a visitor who was
   already eligible (`k ≤ θ`, still valid) redeem; anyone else gets `NOT_YET_ELIGIBLE` from step 4.
2. Item missing: if rebuildTtlMs = "" or ticketK = "" → `INVALID_TICKET`. Otherwise **rebuild from the signed
   ticket** (the API has verified its signature and expiry, so the item was lost to a failover or wipe):
   `HSET item k=ticketK ph=(pre|q) status=waiting redirects=0 tgt rebuilt=1` plus `enqAt=enqAtMs` when given (#124: the
   archive and wait-time stats skip items without `enqAt`). The ticket has no separate enqueue time, so front-api
   passes the ticket's `iat × 1000` (issued at enqueue) as `enqAtMs`, `PEXPIRE item rebuildTtlMs`,
   cohort tickets also `ZADD cohort NX ticketK qid`, `HINCRBY state rebuilt 1`; then continue as `waiting`.
   Known trade-off: an item cancelled and then lost comes back (rare; accepted).
   If ticketK ≠ "" and ≠ item.k → `INVALID_TICKET`.
   If `k < FIFO_BASE` and `ZSCORE cohort qid` ≠ k → `INVALID_TICKET`.
3. status `cancelled` → `CANCELLED`; `blocked` → `BLOCKED_BY_RULE`; `completed` → `ALREADY_USED`.
   `waiting` and `redeemed` continue (re-redeem = "token lost" fallback).
4. `theta = HGET state theta`. If `k > theta` → `{"NOT_YET_ELIGIBLE","theta",theta}`.
5. First thetalog entry with score ≥ k (`ZRANGEBYSCORE thetalog k +inf WITHSCORES LIMIT 0 1`). None → `ELIGIBILITY_EXPIRED`.
   **Validity (review H6)** counts elapsed queue time, not time since the last resume:
   `elapsedValidMs = (nowMs − tEligible) − (pausedTotalMs_now − pausedTotalMs_at_tEligible)`; if it is
   `> validityMs` → `ELIGIBILITY_EXPIRED`. `tEligible` and `pausedTotalMs_at_tEligible` come from the thetalog member
   `"<tickMs>:<pausedTotalMs>"` (see tick.lua); `pausedTotalMs_now` is the state field (the room is in `queue`/`dormant`
   here, so it is current). A pause therefore extends the window by exactly its length, and a resume never revives
   an expired window. A **legacy** member (just `"<tickMs>"`, written before H6) keeps the old rule
   `nowMs − max(tEligible, lastResumeAt or 0)`.
6. If redirects ≥ maxRedirects → `MAX_REDIRECTS`.
7. Bucket: if `tokens < 1` → `{"RATE_LIMITED","retryAfterMs", ceil((1-tokens)/ratePerMs)}`, using bucket field
   `ratePerMs` (default 1000 ms when it is 0). Otherwise `HINCRBYFLOAT bucket tokens -1`.
8. `HINCRBY item redirects 1`. If status was `waiting`: `HSET item status redeemed`, `HINCRBY state redeemed 1`,
   and return `first=1`, and `XADD outcomes MAXLEN ~ outcomesMaxLen * qid <qid> status redeemed redirects <n> at <nowMs>`
   (review H11: durable outcome record on the room's own instance, same Lua call; the controller drains it).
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
   - queue→paused (`pausedAt = now`); paused→queue (`lastResumeAt = now`, `pausedTotalMs += now - pausedAt`;
     `pausedTotalMs` is a monotonically increasing integer, ms spent in `paused`, Redis `TIME`);
   - any → post; idle↔dormant; dormant→queue.
3. Advance (only when phase = `queue` and advanceN > 0):
   - `a = min(advanceN, cohortN - admittedCohort)`. If a > 0: `admittedCohort += a`;
     `candidate = score of ZRANGE cohort (admittedCohort-1) (admittedCohort-1) WITHSCORES`.
   - remaining `n = advanceN - a`. If n > 0: `b = min(n, (GET seq or 0) - admittedSeq)`; `admittedSeq += b`;
     if admittedSeq > 0 then `candidate = FIFO_BASE + admittedSeq`.
   - `theta = max(theta, candidate)` (monotonic). If theta increased: `ZADD thetalog theta "<nowMs>:<pausedTotalMs>"`
     (score = theta; review H6: member = Redis-TIME ms and the state's `pausedTotalMs` at that moment, both
     integers, so validity can subtract the pause time elapsed since θ reached k), then
     `ZREMRANGEBYRANK thetalog 0 -(maxLogEntries+1)`.
   - Edge case: when the cohort is fully admitted and FIFO is empty, theta stays put.
4. Bucket: `tokens = min(cap, tokens + refillTokens)`; `HSET bucket tokens cap refilledAt=now ratePerMs`.
5. `HSET state updatedAt now`. Return `{"OK", <all state fields as k/v>, "tokens", tokens, "seq", seqValue}`.

**Wave 2 extension (backward compatible; optional ARGV, "" = off):**
ARGV 9 `autoPreAtMs`, 10 `autoT0AtMs`, 11 `autoEndAtMs` (epoch ms from the room schedule).
Evaluated with Redis TIME **before** step 2 and only when ARGV 7 is "": idle and now ≥ autoPreAtMs → pre;
(idle or pre) and now ≥ autoT0AtMs → queue (the T0 transition, same fields as above); phase ∉ {post} and
now ≥ autoEndAtMs → post. At most one automatic transition per tick, except idle→queue when both pre and T0
are due. Step 5 also does `HINCRBY state sv 1` and returns it as `sv` (the RoomStateDoc `v`; floored by restore, review H5).

## consume.lua (single-use admission)

KEYS: 1 `jti:{jti}` ARGV: 1 ttlMs → `SET NX PX`: OK → `{"OK"}`, exists → `{"ALREADY_USED"}`.

## cancel.lua

KEYS: 1 state, 2 item, 3 outcomes (review H11) ARGV: 1 reason (`cancelled` | `completed` | `blocked`), 2 qid, 3 outcomesMaxLen (default 100000)

- Item missing → `INVALID_TICKET`. Otherwise `HSET status reason`; `HINCRBY state cancelled 1` when reason = cancelled.
  When the status actually changed (`old ≠ reason`): `XADD outcomes MAXLEN ~ max * qid <qid> status <reason> redirects <item redirects> at <nowMs>`.
  Return `{"OK","previous",oldStatus}`.

## rank.lua (exact users ahead; rate-limited by the API)

KEYS: 1 state, 2 item, 3 cohort, 4 seq

- cohort item: `ahead = ZCOUNT cohort -inf (k` (exclusive), minus admittedCohort, floored at 0.
- FIFO item: `ahead = (cohortN - admittedCohort) + (seq_k - 1 - admittedSeq)`, floored at 0.
- Return `{"OK","ahead",n}`.

## restore.lua (DR / failover floor, doc 60 §1.2)

KEYS: 1 state, 2 seq, 3 thetalog ARGV: 1 epoch, 2 theta, 3 seqHwm, 4 margin, 5 cohortN, 6 admittedCohort, 7 admittedSeq, 8 phase (optional),
9 checkpointAtMs (review H5/H6: Redis-clock ms of the checkpoint, "" = unknown), 10 mode (`restore` default | `floor`, review H8)

- **Review H5:** when `checkpointAtMs` is given, `sv = max(sv, checkpointAtMs)` (the state version never goes
  backwards across a restore; the next tick increments it).
- **Review H6 (restore mode):** the outage counts as a pause: `pausedTotalMs += max(0, now − checkpointAtMs)`; a room that
  comes back `paused` also gets `pausedAt = now` (the downtime is already counted, a later resume adds only the time
  paused after the restore). The thetalog seed (below) uses member `"<nowMs>:<pausedTotalMs>"` with the updated total,
  so nobody's window burns during the outage.
- **Review H8 (`mode = floor`):** used by the controller on every lease acquisition when Redis is behind the latest
  checkpoint (seq < seqHwm, or θ / cohortN / admittedCohort / admittedSeq below the checkpoint: writes lost in a failover).
  It applies only the monotonic floors (seq, epoch, θ, cohortN, admittedCohort, admittedSeq, sv) in one atomic call. It
  does **not** change the phase, `pausedTotalMs`, `pausedAt` or the cohort-quantile flags, and seeds thetalog only when θ
  actually moved. Returns `{"OK"}`.

- `seq = max(GET seq or 0, seqHwm + margin)`. Then `theta`, `admittedCohort`, `admittedSeq` and `cohortN` = max(current, given).
- Set `phase = ARGV[8]` when it is `idle`, `pre` or `dormant` (checkpoint taken before anyone was admitted); otherwise `phase = paused` (live rooms come back paused for an operator).
- Review #104 (as amended by H6): if `theta > 0`, `ZADD thetalog theta "<nowMs>:<pausedTotalMs>"` (Redis TIME), so
  already-eligible visitors get a validity window counted from the restore instead of `ELIGIBILITY_EXPIRED`.
- Review #105: restored with phase `idle`/`pre` and `cohortN > 0` → `HSET cohortBase=cohortN cohortQuantile=1`;
  any other phase with `cohortN > admittedCohort` → `HSET cohortQuantile=1`. Return `{"OK"}`.

**Quantile cohort (tick.lua, review #105):** at T0, `cohortN = ZCARD(cohort) + cohortBase` (cohortBase 0 normally).
While `cohortQuantile = 1`, the cohort part of an advance sets `candidate = min(2^52 − 1, floor(admittedCohort /
cohortN × 2^52))` instead of the rank lookup: cohort keys are uniform, so lost members (rebuilt at redeem from their
signed tickets) keep their order. Exact rank is unavailable, so `usersAhead` is an estimate for those rooms.

## ticket-status.lua (wave 2; `GET /tickets/{qid}`, rate-limited by the API)

KEYS: 1 state, 2 item, 3 cohort, 4 seq, 5 thetalog ARGV: 1 qid, 2 validityMs

- Item missing → `INVALID_TICKET`. Cohort item not in cohort (ZSCORE ≠ k) → `INVALID_TICKET`.
- `ahead`: same as rank.lua. Before T0 (phase `pre`/`idle`) for a cohort item, return ahead `""` (unknown; D10).
- `eligible = phase ∈ {queue, paused, dormant} and k ≤ theta` (`dormant` added by review H15).
- If eligible: first thetalog entry with score ≥ k (same as redeem). Review H6:
  `eligibleUntil = tEligible + validityMs + (pausedTotalMs_now − pausedTotalMs_at_tEligible)` (member
  `"<tickMs>:<pausedTotalMs>"`); a legacy member keeps `max(tEligible, lastResumeAt) + validityMs`. While paused, return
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

- `roomKeys(rid)` → all key names (incl. `outcomes`, review H11); `itemKey(rid,qid)`, `powKey(rid,nonce)`, `jtiKey(rid,jti)`.
- `registerScripts(redis: Redis)` → `defineCommand` for each script.
- Typed functions: `enqueue`, `redeem`, `acquireLease`, `tick`, `consume`, `cancel`, `rank`, `restore` (`checkpointAtMs`, `mode`), `drainOutcomes`/`readOutcomes`. Each returns a
  discriminated union `{ ok: true, ... } | { ok: false, code: ApiErrorCode | "FENCED", ... }`.
- `createRoom(redis, rid, init)`: test/dev helper that writes the initial state (`phase`, `theta=0`, counters) and bucket.

## Outcomes stream (review H11)

`flowgate:{R}:outcomes` is a Redis STREAM on the room's own instance. Entries: `qid`, `status`
(`redeemed|cancelled|completed|blocked`), `redirects`, `at` (Redis TIME, epoch ms). Writers: `redeem.lua` (first redeem →
`redeemed`) and `cancel.lua` (status change). Both `XADD ... MAXLEN ~ 100000` (`OUTCOMES_MAXLEN`; ≈ 10 MB worst case
per room: a bound for a stalled drain, not a retention policy). `complete.lua` does not write the stream: the event-bridge
inserts the `completed`/`cancelled` row for `order.completed` directly in PostgreSQL.

Drain (`drainOutcomes(redis, db, rid, batch=500)`, called by the leading flow controller after every tick):
`XRANGE - + COUNT n` → `INSERT INTO queue_item_outcome ... ON CONFLICT DO NOTHING` (PRIMARY KEY `(room_id, qid, status)`)
→ `XDEL` the ids, in that order. No consumer group or last-id field is needed: a crash, a failover or two drainers just
re-insert the same rows. The Front API no longer keeps an in-memory outbox.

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
   Review H15: deactivation needs `waiting ≤ 0` (everyone admitted), but admitted visitors may not have redeemed yet;
   after it `redeem.lua` and `ticket-status.lua` still honour `k ≤ θ` visitors within validity (see redeem step 1).
6. Returns `{"OK","transition","activated"|"deactivated"|"","inflow",n,"lowSince",ms,"ph",phase}`.

## Wave 6 (phase 3) — contract for the builders

All keys are on the room's instance (`flowgate:{R}:` prefix, `roomKeys`). Each data-plane request stays ONE
atomic call; new work is added to the existing script for that request, never a second round trip.

### enqueue.lua additions (invite-only rooms, notifications)

New KEYS appended: 6 `invites`, 7 `notify`. New ARGV appended: 9 `inviteHash` ("" = none), 10 `inviteMode`
("" = public room, "set" = the room is invite-only and the invite is a code/token hash, "user" = invite-only
and the visitor's `userId` list hash was already checked by the Front API against the room's `invites` set — see
below), 11 `notifyUid` ("" = no opt-in).

Order (after dedupe so an idempotent retry needs no invite; before the PoW single-use check):

1. Existing steps 1–2 (phase, dedupe → `ALREADY_IN_QUEUE`).
2. If `inviteMode ≠ ""`: `inviteHash == ""` → `INVITE_REQUIRED`; `SREM invites inviteHash` = 0 → `INVITE_INVALID`.
   (`userId` lists use the same set; the Front API computes `ih` from the verified login, so the hash is the
   same SREM and a user id is single-use too.)
3. Existing PoW step. **If PoW fails after the SREM, `SADD invites inviteHash` back before returning**
   (the script is atomic, so nobody else can observe the gap).
4. Existing enqueue steps; then if `notifyUid ≠ ""`: `HSET item uid notifyUid`, `ZADD notify k qid`.

### redeem.lua addition (concurrency cap)

New KEYS appended: 6 `active`. New ARGV appended: 7 `cap` ("" = no cap), 8 `sessionMs` (fixed session length).
Before taking a bucket token: `ZREMRANGEBYSCORE active -inf (now − sessionMs)`; if `ZCARD active ≥ cap` →
`RATE_LIMITED` with `retryAfterMs` = (oldest score + sessionMs − now), and the bucket is untouched. On success
(same place the item becomes `redeemed`): `ZADD active nowMs qid`. A rebuilt item (#81) counts like any other.

### complete.lua (new; `order.completed`, called by event-bridge)

KEYS: 1 state, 2 item, 3 active, 4 cohort, 5 notify. ARGV: 1 qid. Effects: `ZREM active qid`, `ZREM notify qid`;
if the item exists and `status = waiting` → `status = cancelled` and `ZREM cohort qid`; if `redeemed` →
`status = completed`. Returns `{"OK","was",<previous status or "missing">}`. Idempotent.

### notify sweep (controller, not on the data plane)

Each tick, the leading controller computes `horizon = θ + leadSec × effectivePerMin / 60` in key space (cohort:
the quantile/rank equivalent; FIFO: `FIFO_BASE + admittedSeq + n`) and runs `notify-pop.lua`:
KEYS: 1 notify, 2 state. ARGV: 1 horizon, 2 max (≤ 500). `ZRANGEBYSCORE notify -inf horizon LIMIT 0 max`, then for
each qid `HGET q:{qid} uid` and `ZREM notify qid`; returns `[qid, uid, k, ...]`. The controller writes one
`flowgate.visitor.notify` row per entry into `event_outbox` (PostgreSQL), so a crash after the pop loses at most
that batch's notifications (accepted: notifications are best-effort, the queue page remains the source of truth).

**notify-pop.lua as built (wave 6):** the reply is `{"OK", qid, uid, k, qid, uid, k, ...}` (a flat triple list after
the status, not key/value pairs; `k` comes from the ZSET score, exact below 2^53). `uid` is `""` when the item
hash is gone (the entry is still removed). The room prefix is derived from `KEYS[2]` (`…:state`) to read
`q:{qid}`. `max` is capped at 500; the controller loops while a pop returns a full batch. TS wrapper:
`notifyPop(redis, {rid, horizon, max})`. The controller computes the horizon outside Lua: cohort part = score at
rank `admittedCohort + n − 1` (`ZRANGE`) while the cohort is intact, `floor((admittedCohort+n)/cohortN × 2^52)`
when `cohortQuantile = 1`; FIFO part = `FIFO_BASE + admittedSeq + (n − cohort remaining)`; `n = floor(leadSec × perMin / 60)`;
never below θ.

### config-push.lua (review H14; control plane, not on the data plane)

KEYS: 1 config. ARGV: 1 version, 2 json. Compare-and-set: `GET config`; when it is missing (or not decodable) or
its `version` is lower than ARGV 1, `SET config json` and return `{"OK","1"}`; otherwise (equal or newer stored)
return `{"OK","0",<stored version>}` and leave the key untouched. So two concurrent publishes can never leave the
older snapshot in Redis, and re-pushing the same version is a no-op. TS wrapper: `configPush(redis, {rid, version, json})`
(used by `pushSnapshotToRedis`; the pub/sub announce stays in the caller and is sent either way).

### Dynamic outflow (controller)

Effective outflow is persisted in the room state hash as `dynOutflow` (per minute, decimal string) by the tick
(new optional tick ARGV 12 `dynOutflow`, "" = unchanged). On leadership the controller reads it back; when absent,
it starts from `outflowPerMin` clamped to `[minPerMin, maxPerMin]`.

**As built:** tick ARGV 12 is `dynOutflow` (decimal string, per minute; `""`/absent = leave the field alone). The
controller passes it on every tick of a `dynamicOutflow` room (the value that tick used) and `RoomStateDoc.rateTargetPerMin`,
the bucket refill and cap, and `flowgate_room_outflow_target_per_min` all use that effective value. A newly
published `outflowPerMin` (operator `PUT /outflow`) seen while leading is clamped and becomes the AIMD start; a
new leader would not otherwise tell a changed `outflowPerMin` from the stored one.

**Wave 7 (#126):** tick ARGV 13 `dynOutflowBase` (decimal string, optional; `""`/absent = unchanged) persists the
published `outflowPerMin` the AIMD start was derived from, as state field `dynOutflowBase`. The controller sends it on
every tick of a `dynamicOutflow` room. On takeover, if `dynOutflowBase` exists and differs from the current
`outflowPerMin`, an operator edited it while no controller led: AIMD restarts from the clamped new value instead of
the stored `dynOutflow`. A missing base (state written before wave 7) keeps the stored `dynOutflow`.

## Hardening wave C1: controller-side rules that rely on these scripts

- **H7:** the controller `LPOP`s an operator command before the fenced tick. On `FENCED` / `ROOM_NOT_FOUND` (the tick did
  not run) it `LPUSH`es the raw entry back to the head of `flowgate:{R}:cmds` for the next leader; a `BAD_REQUEST` (invalid
  transition) is dropped with a warn log containing the command.
- **H8:** `WAIT n 100` results are checked; fewer acks than `n` increment `flowgate_controller_wait_short_total` and log at
  warn. On every lease acquisition with an existing room hash, the controller compares Redis (`seq`, θ, counters) with the
  latest PostgreSQL checkpoint and, when behind, calls `restore` with `mode = floor` (counter
  `flowgate_controller_failover_floors_total`).
- **H5/H6:** the controller passes `checkpointAtMs = checkpoint.atMs` to `restore` (wipe restore and floor mode).
