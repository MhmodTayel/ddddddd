# Runbook: Valkey (Sentinel) failover and room recovery

| | |
|---|---|
| **Purpose** | Handle a Sentinel failover of a room's Valkey instance (planned or not), check that the room came back correctly, and, if a room's Redis data is gone, restore it from PostgreSQL. |
| **Use when** | `flowgate_redis_errors_total` or `flowgate_fail_closed_total` rise; Sentinel logs `+switch-master`; a Valkey node must be patched or moved; a room's state key is missing. |
| **Who approves** | Planned failover: `[ORG]` platform on-call **and** the `[ORG]` incident commander if any room is `queue` or `pre`. **Never during a sale without explicit approval.** Resuming a restored room: `operator`/`admin` (`rooms.operate`) **and** the incident commander. Ending it: `admin` (`rooms.end`). |
| **Related** | [controller-incident](controller-incident.md), [incident-response](incident-response.md), [backup-restore](backup-restore.md), doc 40 §1.4, doc 60 §4, ADR-0003, ADR-0009 |

Markers: **[REPO]**, **[UNVERIFIED]**, **[GAP F#]** as defined in the [runbooks index](README.md#how-to-read-the-markers).

> **The real failover has never been measured.** Spike 4 (Sentinel failover under an enqueue burst) is open in
> `infra/README.md` §6. Every number about failover time below is a design target (doc 60 §1.2: "≤ 30 s for a
> failure-domain loss, to be proven in game days"), not a measurement.

## 1. What each component does when Valkey fails (from the code)

| Component | Behaviour | Source |
|---|---|---|
| **Front API**, any data-plane call on the room's instance | Fails **closed**: HTTP 503 `UNAVAILABLE` with `retry-after: 2`; `flowgate_redis_errors_total{instance,script}` and `flowgate_fail_closed_total{rid,reason="redis_error"}` increase. Never admits anyone on error. ioredis uses `maxRetriesPerRequest: 2`. | `services/front-api/src/app.ts` (`withRedis`, `unavailable`), `packages/redis-pool/src/pool.ts` |
| **Front API**, room directory (room → instance) unavailable | 503, `reason="directory_unavailable"`. The map is held in memory and refreshed every 5 s from PostgreSQL; with PostgreSQL down the last map keeps serving. | `packages/redis-pool/src/directory.ts` |
| **Front API** `/state` | The signed state document lives in Redis (`flowgate:{rid}:statejws`, TTL 10 × `tickMs`, so about 10 s). If it is missing: 503 `UNAVAILABLE`, `reason="no_state"`, `cache-control: max-age=1`. Cloudflare may serve the last copy for up to 30 s (`stale-if-error=30`) **[UNVERIFIED]**. After that the page shows its offline state. | `app.ts`, `STATE_CACHE` |
| **Front API** `/readyz` | Does **not** ping any instance or PostgreSQL (review #82). It is 200 as soon as the room directory has loaded once, so a failing instance does **not** pull pods out of the Service: its own rooms answer 503 per request (rows above) and rooms on healthy instances keep serving. | `services/front-api/src/redisRouter.ts` (`ready()`), `app.ts` (`/readyz`) |
| **Flow controller** | A failed tick logs `tick failed; retrying next tick`, increments the tick error count and **never publishes a guessed state**. The old state document expires (above) and the Front API fails closed. When Valkey is back it carries on; the lease is renewed against the new primary, or taken again with a **new epoch from the PostgreSQL sequence** (`controller_epoch_seq`), so a stale writer is fenced. | `services/flow-controller/src/roomRunner.ts` |
| **Sentinel-aware client** | ioredis follows the Sentinel group `name` to the new primary and reconnects when it gets a `READONLY` reply. Sentinel password = the same `FLOWGATE_REDIS_PASSWORD[_<NAME>]`. | `packages/redis-pool/src/pool.ts` |

**What can be lost.** Replication is asynchronous (ADR-0003). The controller waits for one replica (`WAIT 1 100`) only after acquiring a lease and after θ advances, and only when `REDIS_WAIT_REPLICAS=1` (set in the chart for `flowController.env`, `values.yaml`) **[REPO]**. Visitor writes (enqueue, redeem, cancel) are **not** waited for. So after a failover the room can be missing the last moments of visitor activity.

**Lost items are rebuilt from the visitor's ticket at redeem time (review #81, was F2) [REPO].** If the item hash for a ticket is missing, `redeem.lua` recreates it from the signed ticket. The Front API verifies the signature and expiry first and passes the ticket's key `k`, target and remaining lifetime; the item comes back `waiting` with the ticket's original key, so the visitor keeps their place in the order. The room's `rebuilt` counter (in the state hash) counts these. The queue page ignores errors from the ticket-status call (`apps/queue-page/src/app/useQueue.ts`), so a visitor does not get thrown out of the queue when their item is missing. This only happens for a room in `queue`: while it is `paused`, `redeem` answers `ROOM_PAUSED` and the rebuild waits for the resume. Caveats to say honestly:

- **An enqueue whose `201` never reached the visitor is lost.** The visitor has no ticket, so nothing can be rebuilt. They are not in the queue, and the code has no way to find them; whether the page notices and joins them again is not verified **[UNVERIFIED]**.
- **An item that was cancelled and then lost comes back** when its ticket is redeemed (rare; accepted in review #81).
- **`GET /tickets/{qid}` answers `INVALID_TICKET` for a lost item until it is redeemed** (`ticket-status.lua` does not rebuild). Support staff looking at a visitor's status will see "invalid" for someone who is in fact fine.
- Rebuilding restores the item, not the θ history (`thetalog`, which a wipe also loses): see §5.2 for what that does to visitors who were already eligible.

Visitors who joined before a failover and hold a ticket therefore keep their place. Plan the message for the others ([incident-response §6](incident-response.md#6-communication-templates)).

**Why the queue order should still hold (reasoning, not a test) [UNVERIFIED].** Valkey replication is one ordered stream, so a promoted replica should hold a prefix of the old primary's history: if a θ advance made it across, the enqueues before it did too. That is why θ and the FIFO counter should stay consistent after a plain failover. The PostgreSQL checkpoint and the `seq` margin are used **only when the room's state hash is missing entirely** (see §5); after a failover where the state survived, nothing re-applies them. Confirm this in spike 4 before relying on it.

## 2. Planned failover (maintenance, patching, moving a node)

**Do it outside any sale.** If a room is in `queue` or `pre`, get explicit approval and prefer another date.

Prerequisites:

- Replica in sync, quorum healthy. **[UNVERIFIED]** standard commands, adapt hosts and names (the group `name` is the `name` in `FLOWGATE_REDIS_INSTANCES`):
  ```sh
  valkey-cli -h <sentinel> -p 26379 SENTINEL get-master-addr-by-name <group>
  valkey-cli -h <sentinel> -p 26379 SENTINEL ckquorum <group>
  valkey-cli -h <sentinel> -p 26379 SENTINEL replicas <group>      # one replica, flags without s_down / disconnected
  valkey-cli -h <primary> -a "$PASS" INFO replication              # connected_slaves:1, slave0 lag 0..1 s
  ```
- Baseline captured for every room on that instance: `GET $ADMIN/rooms/<rid>/live` (phase, `theta`, `seq`, `waiting`, `controller`) and the Prometheus values `flowgate_room_theta{rid}`, `flowgate_room_waiting{rid}`.
- PostgreSQL healthy, last checkpoint recent: `SELECT room_id, epoch, theta, seq_hwm, phase, at FROM room_checkpoint_latest WHERE room_id = '<rid>';` (`at` within a few seconds while the controller leads the room) **[REPO]** (`packages/db/migrations/0001_init.sql`).
- If any room is `queue`: tell the incident commander, post the visitor message if the event is public, and consider `pause` first (`POST $ADMIN/rooms/<rid>/commands {"cmd":"pause","reason":"planned Valkey failover"}`, `rooms.operate`): no admissions are mid-flight and redeem returns `ROOM_PAUSED`. **The pause command itself is a Redis list entry on the same instance**: after the failover, check the phase is still `paused` and re-send if not.

Steps:

1. `valkey-cli -h <sentinel> -p 26379 SENTINEL FAILOVER <group>` **[UNVERIFIED]** (standard Sentinel command; it promotes a replica without asking the other Sentinels for agreement on the failure, so use it only for planned work).
2. Watch for `+switch-master <group>` in the Sentinel logs, and run the checks in §4.
3. Once healthy, the old primary rejoins as a replica; wait until `INFO replication` on the new primary shows `connected_slaves:1` and lag near 0 **before** any further maintenance (until then there is no second copy, and `min-replicas-to-write 1` in `10-valkey-values.yaml` makes the new primary **refuse writes** without a replica: a second failure is an outage).
4. If you paused the room, `resume` it (§5, step 8) after the checks.

Rollback: you cannot undo a failover. You can fail back the same way once the old node is a healthy replica. Do not fail back during a sale.

## 3. Unplanned failover: first five minutes

1. **Name the incident** and open [incident-response](incident-response.md). Rooms on that instance are failing **closed**: visitors see "keep this page open" or the offline state; nobody gets in early. That is the intended behaviour. Do not try to "open the gate".
2. Confirm it is a failover and not something else:
   - Sentinel: `+sdown`, `+odown`, `+try-failover`, `+switch-master` events **[UNVERIFIED]**.
   - `flowgate_redis_errors_total{instance="<name>"}` rate, `flowgate_fail_closed_total{reason="redis_error"}` rate, `flowgate_controller_tick_errors_total`. With `monitoring.serviceMonitors.enabled` (on in `values-prod.yaml`) Prometheus scrapes the Front API `metrics` port (`frontApi.metricsPort`, 9101), and the `FlowGateFailClosed` and `FlowGateRedisErrorRate` alerts exist (`templates/prometheusrule.yaml`, `monitoring.prometheusRule.enabled`) **[REPO]**; that the scrape and the alerts work in this cluster is **[UNVERIFIED]**. Without Prometheus, read them from a pod: `kubectl -n flowgate port-forward <front-api-pod> 9101:9101` then `curl -s localhost:9101/metrics | grep -E 'fail_closed|redis_errors'`.
   - `GET $ADMIN/redis-instances`: `pingMs: null` for the instance.
3. **Expect 503 on that instance's rooms only (review #82).** What operators see: visitors of rooms on the failed instance get 503 `UNAVAILABLE` (`retry-after: 2`); `flowgate_fail_closed_total{reason="redis_error"}` and `flowgate_redis_errors_total{instance="<name>"}` rise, and the `FlowGateFailClosed` and `FlowGateRedisErrorRate` alerts fire. Front API pods stay Ready (`kubectl -n flowgate get pods -l app.kubernetes.io/component=front-api` shows READY 1/1) and rooms on other instances keep serving. If pods **do** go NotReady, that is not this failure: the room directory could not load at all (first start with PostgreSQL down), or something else is wrong: [release-and-deploy §5](release-and-deploy.md#5-rollback).
4. Wait for Sentinel to finish (design target: a few seconds to tens of seconds, never measured). If it does not complete within the failover timeout (`failoverTimeout: 10000` ms and `downAfterMilliseconds: 3000` in the example values), the platform on-call takes over: Sentinel quorum (`quorum: 2` of 3) may be lost, for example if two Sentinels sit in the same failure domain (D16).
5. Run §4.

## 4. After any failover: checks

Run them for **each room pinned to the instance** (`GET $ADMIN/rooms?status=published`, then `/live`; or `SELECT id FROM room WHERE redis_instance = '<name>' AND status = 'published'`).

| # | Check | How | Expected |
|---|---|---|---|
| 1 | New primary is the only primary | `SENTINEL get-master-addr-by-name <group>`; `INFO replication` on it | `role:master`, `connected_slaves:1` once the old node is back |
| 2 | Services reach it | `GET $ADMIN/redis-instances` | `pingMs` is a number; `flowgate_fail_closed_total{reason="redis_error"}` stops rising (`/readyz` does not test instances, so it is 200 either way) |
| 3 | Controller leads each room | `GET $ADMIN/rooms/<rid>/live` → `controller: {holder, epoch}`; `flowgate_controller_leading{rid}` = 1 on one pod | `epoch` higher than before if leadership changed; `tickAgeMs` < 3000 |
| 4 | State is published again | `RoomLive.statePublished` true; `GET /v1/rooms/<rid>/state` 200 | within about one tick |
| 5 | θ and queue size did not jump | compare `theta`, `waiting`, `seq` with your baseline / Prometheus before the failover | θ equal or slightly **lower** (never use a higher θ than before); `seq` equal or slightly lower |
| 6 | Checkpoint vs Redis | `SELECT theta, seq_hwm, phase, at FROM room_checkpoint_latest WHERE room_id='<rid>'` | Redis `theta` ≥ checkpoint θ. If Redis is **below** the checkpoint and the state key exists, escalate: the code does not re-apply the checkpoint in that case (§1) |
| 7 | Checkpoints are written | `flowgate_checkpoint_failures_total` flat, `flowgate_controller_checkpoints_total` rising | yes |
| 8 | Lease key | `GET flowgate:{<rid>}:lease` on the room's primary | `<controllerPod>:<epoch>` |
| 9 | Reveal key present (rooms past T0 or in `pre`) | see §6 | present, equals the PostgreSQL value |
| 10 | Redis phase is what you expect | `HGET flowgate:{<rid>}:state phase` or `/live.phase` | the pre-failover phase (a replica can be a moment behind: a `pause` sent just before may be missing) |

Log lines to look for (controller): `leadership acquired`, `leadership lost` / `FENCED`, `tick failed; retrying next tick`, `room config missing in Redis: restored from PostgreSQL`, `reveal key restored into Redis from PostgreSQL`, `REVEAL KEY IN REDIS DIFFERS FROM POSTGRESQL`, `ROOM STATE MISSING IN REDIS`. `kubectl -n flowgate logs -l app.kubernetes.io/component=flow-controller --since=15m | grep -E 'leader|FENCED|restored|MISSING|DIFFERS'`.

Then tell the incident commander what the visitors lost: everyone whose enqueue was acknowledged to them keeps their place (their ticket rebuilds the item at redeem time), but anyone whose `201` was lost with the write has no ticket and has to join again. There is no way to list them.

## 5. A room's Redis data is gone: restore from PostgreSQL

Applies when both the primary and replica were lost, the instance was flushed or replaced by an empty one, or a single room's keys were deleted. The controller does the restore **by itself** the next time it sets the room up; the operator's job is to verify and to decide **when and whether to resume**.

### 5.1 What the controller restores **[REPO]**

In `RoomRunner.setupRoom` (`services/flow-controller/src/roomRunner.ts`), for every `published` room (discovery re-checks every 5 s and covers rooms with no `end_at` or one less than an hour old, `controller.ts`):

1. **Room config.** If `flowgate:{rid}:config` is missing: the latest `room_config_version` snapshot is written back (`SET NX`) and announced on `flowgate:config` (`restoreConfigIfMissing`). The log says `room config missing in Redis: restored from PostgreSQL`.
2. **Room state.** If the state hash is missing: it is created `idle` with a fresh redeem bucket, then `restore.lua` raises θ, `admittedCohort`, `admittedSeq`, `cohortN` and `epoch` to the **PostgreSQL checkpoint** values (never lowers anything), sets the FIFO counter to at least `seq_hwm + CONTROLLER_RESTORE_SEQ_MARGIN` (default **100000**, so new arrivals can never be given a key at or below the restored θ, review finding #4), and sets the phase to **`paused`** when the checkpoint was taken in a live phase (`queue`, `paused`, `post`). A checkpoint taken in `idle`, `pre` or `dormant` is restored **in that phase** (`restore.lua` takes the phase as an optional argument; review #94), so the schedule, the cohort freeze at T0 and the hiding of the reveal key still apply. If the checkpoint phase was `post`, the controller then ends the room. The log line is `ROOM STATE MISSING IN REDIS: restored from PostgreSQL checkpoint; room is PAUSED, operator must resume` for a live phase, and `ROOM STATE MISSING IN REDIS: restored from PostgreSQL checkpoint in phase <idle|pre|dormant> (before T0)` otherwise. If there is **no checkpoint row**, nothing is restored: the room is created empty (`idle`, or `dormant` for a safety-net room, θ and the FIFO counter at 0) with the log line `created room in phase …`, and it is **not** paused.
3. **Reveal key.** From `room_secret` (KEK-encrypted, §6).
4. The checkpoint is written once a second, so it is at most about a second old while the controller was healthy. If the controller was down, it is as old as its last write (`at` column).

A room that was live (`queue`/`paused`) therefore **comes back paused and stays paused until an operator resumes it**. That is intended. A room that was before T0 comes back in its old phase and carries on by its schedule; nobody had been admitted, so there is nothing to protect.

### 5.2 What is lost, and what comes back **[REPO]**

Lost with the wipe: every visitor item, the cohort set, the θ history (`thetalog`), the redeem bucket's current tokens (recreated full from config), PoW single-use nonces (a replay window), `jti` single-use marks (an admission token already issued could be consumed again until it expires, at most `admissionTtlSec`), and the pod-local inflow counters.

**Visitors who hold a ticket keep their place (review #81, was F2).** When the room is back in `queue` (after `resume`), each visitor's `redeem` rebuilds their item from the verified, unexpired ticket, with its original key. The queue page keeps waiting through the `INVALID_TICKET` that the status call returns meanwhile. Caveats:

- **No ticket, no place.** An enqueue whose `201` never reached the visitor is lost; they must join again. New joiners get FIFO keys above the margin, which are behind the restored θ.
- **A ticket that expired cannot rebuild** (the rebuild lifetime is the ticket's remaining lifetime). That visitor must join again.
- **A cancelled item that was then lost comes back** when its ticket is redeemed.
- **`GET /tickets/{qid}` answers `INVALID_TICKET`** for a lost item until it has been redeemed.
- `waiting` stays meaningless until visitors have redeemed (it is counted from the counters whose items were lost).
- **Visitors who were already eligible before the loss** (their key is at or below the restored θ) may get `ELIGIBILITY_EXPIRED` on redeem until θ has advanced again, because the θ history that gives their eligibility time is gone (`redeem.lua` looks it up after the rebuild). This is read from the code, not tested **[UNVERIFIED]**: rehearse it (§7) before telling the business that "everyone keeps their place" after a wipe.

### 5.3 Steps

1. **Stop and decide first.** This is a business decision, not only a technical one: after the restore, visitors with a ticket should keep their place (§5.2) but nobody has verified that in this DC, and visitors without a ticket have to join again, behind the restored θ. Options: (a) resume and tell visitors to keep the page open (and to reload and rejoin only if the page asks them to); (b) end the room (`post`, admin only) and run a new one; (c) keep it paused until the business decides. The incident commander decides. Post the visitor message ([incident-response §6](incident-response.md#6-communication-templates)).
2. **Check the checkpoint phase before anything else:**
   ```sql
   SELECT room_id, phase, theta, seq_hwm, cohort_n, admitted_cohort, admitted_seq, at FROM room_checkpoint_latest WHERE room_id = '<rid>';
   ```
   - `phase` is `queue` or `paused`: the room comes back `paused`; go on.
   - `phase` is `idle`, `pre` or `dormant` (review #94, was F3): the room comes back **in that phase**, not paused. Go on; there is no `resume` step for it (skip step 8), and the controller moves it on by its schedule. The cohort set (the pre-queue draw) is gone with the wipe and is only rebuilt per item at redeem time, after T0, so what the T0 cohort freeze sees is **[UNVERIFIED]**: tell the architect and rehearse it (§7).
   - **There is no checkpoint row:** **STOP and escalate to the architect.** Nothing is restored: the room is created empty in `idle`/`dormant` with θ = 0 and the FIFO counter at 0, and it is **not** paused. If T0 has already passed, its next tick moves it straight to `queue` (`tick.lua`) with an empty cohort. If it is in `queue` and you must stop admissions while the architect decides, send `pause` immediately.
3. Confirm the Valkey instance is healthy and reachable (§4 checks 1–2) and that the controller replicas are `Running`.
4. Wait for the controller log line above (about 5 s of discovery plus the lease TTL of 3 s). If it does not appear: [controller-incident](controller-incident.md).
5. Verify with `GET $ADMIN/rooms/<rid>/live`:
   - `phase: "paused"` (for a checkpoint taken in a live phase; otherwise the checkpoint's phase), `statePublished: true`, `controller` not null, `tickAgeMs` small;
   - `theta` ≥ the checkpoint θ; `seq` ≥ `seq_hwm + margin`; `admittedCohort`/`admittedSeq` as the checkpoint;
   - `waiting` is **meaningless** now (it is computed from counters whose items are gone).
6. Verify the reveal key (§6).
7. **Tell visitors** (broadcast, incident-response §4). The room's paused page is shown automatically in the `paused` state.
8. When approved, **resume** (the state is `paused` in the controller, the operator command goes to the room's own instance):
   ```sh
   curl -sS -X POST "$ADMIN/rooms/<rid>/commands" -H "Authorization: Bearer $TOKEN" \
     -H 'content-type: application/json' -d '{"cmd":"resume","reason":"restored after Valkey loss, INC-<n>"}'
   ```
   Returns 202; the controller applies it on its next tick (`services/flow-controller/src/roomRunner.ts`, `popCommand`). Booking windows are measured from `max(time eligible, resume time)`, so the pause costs nobody their window (`lastResumeAt` in `redeem.lua`, `ticket-status.lua`).
9. Watch §4 checks and the doc 60 SLO alerts for 15 minutes. Expect the room's `rebuilt` counter to climb as visitors redeem, and some `flowgate_redeem_total{result="invalid"}` or `expired` from visitors who cannot be rebuilt (see §5.2).

Rollback: there is none for a restore. If resuming goes badly, `pause` again.

## 6. Reveal key recovery from `room_secret`

Each room's AES-256 **reveal key** encrypts the pre-queue cohort keys inside visitors' tickets (`ke`) and is published in `/state` only from T0 (commit-reveal, ADR-0007). It is generated by the controller, kept in Redis (`flowgate:{rid}:reveal`) **and** in PostgreSQL `room_secret` (finding #40). PostgreSQL is the source of truth.

- **Format [REPO]** (`packages/protocol/src/node/kek.ts`): `base64url(iv[12] ‖ AES-256-GCM(key[32]) ‖ tag[16])` under a KEK from `FLOWGATE_KEKS` (legacy `FLOWGATE_KEK`), **AAD = the room id**, `kek_id` stored next to it. A ciphertext copied to another room's row does not decrypt.
- **Automatic recovery.** `ensureRevealKey` runs each time the controller sets a room up: it loads the key from `room_secret`; if absent, it inserts the one in Redis (so rooms created before the table keep their tickets) or a fresh one; then writes it to Redis if Redis has none (`reveal key restored into Redis from PostgreSQL`) or a different one (`REVEAL KEY IN REDIS DIFFERS FROM POSTGRESQL` at error level, and PostgreSQL wins).
- **It never generates a new key when PostgreSQL already has one.** If the KEK is wrong it **throws** and the room does not start ("A wrong KEK throws here: never fall back to generating a new key"). If `room_secret.kek_id` is not in the `FLOWGATE_KEKS` keyring, the error is `room_secret for <rid> is encrypted under kek_id "<a>", which is not in the KEK keyring (known: ...)`. Add the missing KEK to the ring as `retired` (Vault `flowgate/prod/flow-controller` property `FLOWGATE_KEKS`) and roll the controller; never edit the table. Re-encrypt with `pnpm --filter @flowgate/db rekey` ([key-rotation §8](key-rotation.md#8-kek-and-room-secrets-flowgate_keks--rekey), F11 fixed).
- **Check it:**
  ```sql
  SELECT room_id, kek_id, created_at FROM room_secret WHERE room_id = '<rid>';
  ```
  and that Redis has the key without printing it: `valkey-cli -h <primary> -a "$PASS" GET 'flowgate:{<rid>}:reveal' | sha256sum`, compare with the same hash taken from a decrypted PostgreSQL value only in a controlled session. **Never paste the key into a ticket or chat**: before T0 it lets anyone read the order of the pre-queue draw.
- **Not recoverable:** if the KEK is lost **and** Redis no longer has the key, tickets issued with `ke` cannot be decrypted. Do not create a new key for a room whose pre-queue has issued tickets. Escalate to the architect; the practical options are to run a new room.
- To force a re-sync after a Valkey event without a wipe, kill the leading controller pod: another replica acquires the lease after the 3 s TTL, `acquired` is true, so `setupRoom` runs again and `ensureRevealKey` re-writes the key **[REPO reasoning, UNVERIFIED in the cluster]**.

## 7. Game-day / spike 4 script **[UNVERIFIED]**

Run on staging with the same chart, one room in `queue` under load, `REDIS_WAIT_REPLICAS=1`:

1. Record baseline (§2 baseline).
2. `kubectl -n valkey delete pod <primary-pod> --grace-period=0 --force` (unplanned), or `SENTINEL FAILOVER <group>` (planned).
3. Record: time until `+switch-master`; time until `/state` is 200 again; that `/readyz` stays 200 on all Front API pods throughout (review #82); the number of `INVALID_TICKET` and `ELIGIBILITY_EXPIRED` answers afterwards, and the room's `rebuilt` counter (visitors holding a ticket should be rebuilt at redeem; enqueues whose `201` was lost cannot be); θ/`seq` before and after; whether `flowgate_fail_closed_total` stopped rising.
4. Repeat with the replica pod, with a Sentinel pod, and with the whole failure domain of the primary.
5. Then wipe a staging room's keys (`valkey-cli --scan --pattern 'flowgate:{<rid>}:*'` then `UNLINK`) and walk §5, once with a room that was in `queue` and once with one in `pre` (review #94). Check that a visitor who was eligible before the wipe can still redeem after the resume (§5.2).
6. Write the measured numbers into doc 60 §1.2 and this runbook, replacing the design targets.
