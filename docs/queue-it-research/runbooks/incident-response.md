# Runbook: Incident response during a live room

| | |
|---|---|
| **Purpose** | Give the on-call team one order of work for any problem with a room that has visitors: decide severity, keep visitors informed, use the operator controls, and learn from it afterwards. |
| **Use when** | Any alert on an active room, any report that visitors are stuck, rejected or admitted wrongly, or any component below being down while a room is in `pre`, `queue` or `paused`. |
| **Prerequisites** | An admin-console or API account with the `operator` role (or `admin`). `$ADMIN` and `$TOKEN` as in the [runbooks index](README.md#where-things-are). |
| **Who approves** | `[ORG]` the incident commander (IC) approves anything that changes what visitors see or the order of admission. Pause, resume and broadcast need `rooms.operate` (`operator`, `admin`). Ending a room (`post`) needs `rooms.end` (`admin` only) and **cannot be undone**. |
| **Related** | [valkey-failover](valkey-failover.md), [controller-incident](controller-incident.md), [mega-onsale](mega-onsale.md), doc 30 §4.8, doc 60 |

Markers: **[REPO]**, **[UNVERIFIED]**, **[GAP F#]** as in the [runbooks index](README.md#how-to-read-the-markers). `[ORG]` marks things Tazkarti must define: the repository names no on-call roster, severity policy or contact tree.

## 1. Severity

The repository defines no severity scale. The table below is a **proposal** for Tazkarti to adopt or change `[ORG]`; the triggers are real signals from doc 60 §5.1.

| Level | Meaning | Example signals | Response |
|---|---|---|---|
| **SEV1** | Visitors of a live sale cannot join or are not being admitted, or admission looks **wrong** (early, duplicated, out of order). | `flowgate_fail_closed_total` rising on a room in `queue`; no leader for a room (`flowgate_controller_leading` not 1); `/readyz` failing on all Front API pods (since review #82 that means the room directory cannot load, for example PostgreSQL down at a pod's first start; a failed Valkey instance does not do this); `flowgate_controller_tick_lag_seconds` > 3 s for 30 s. | Page on-call and IC now. Start §3 immediately. |
| **SEV2** | Room runs but degraded: slow, throttled, or one capability missing. | Enqueue p99 > 300 ms for 5 min; effective outflow off target by > 15 % for 2 min; `flowgate_redis_errors_total` > 1 % of calls; `flowgate_checkpoint_failures_total` rising. | On-call investigates, IC informed. |
| **SEV3** | No visitor impact yet. | A room not leading outside any event; a failed CronJob; a cert or key expiring. | Next working day. |

## 2. The guarantee you can rely on: active rooms fail closed

Stated in `CLAUDE.md` and implemented in the Front API **[REPO]**: if Redis, the room directory or the state document is unavailable, the answer is **503 `UNAVAILABLE`, `retry-after: 2`**, never an admission. A missing state document is also a 503 (`no_state`). The queue page then shows its offline state. So during an incident **nobody gets in early because something broke.** Say that to the business with confidence. Say it about places only as far as §2's next paragraph allows.

What it does **not** guarantee is that every visitor keeps their place. Since review #81 a visitor who **holds a ticket** keeps it even after a Valkey data loss: `redeem.lua` rebuilds the lost item from the signed ticket. Three exceptions: an enqueue whose `201` never reached the visitor (no ticket) is lost; an item cancelled and then lost comes back; and the status call answers `INVALID_TICKET` for a lost item until it is redeemed ([valkey-failover §1](valkey-failover.md#1-what-each-component-does-when-valkey-fails-from-the-code), §5.2 for the eligible-visitor caveat). The rebuild has not been run against the real DC **[UNVERIFIED]**.

Only a dormant room's safety-net `try-pass` may fail open (doc 30 §4.8). It is not part of a live queue.

## 3. First 15 minutes

1. **Assign roles `[ORG]`:** IC (decides), operator (touches the room), scribe (writes the timeline with UTC times), communicator (writes to visitors and the business).
2. **Look at the room**: `GET $ADMIN/rooms/<rid>/live`. Read `phase`, `statePublished`, `controller`, `tickAgeMs`, `theta`, `waiting`. Open the same in the admin console.
3. **Find the failing layer** and go to its runbook:

   | What you see | Go to |
   |---|---|
   | `statePublished: false`, `tickAgeMs` large or `controller: null` | [controller-incident](controller-incident.md) |
   | Redis errors, `redis_error` fail-closed, Sentinel events, state key missing | [valkey-failover](valkey-failover.md) |
   | Pods NotReady after a deploy, 5xx on the Front API | [release-and-deploy §5](release-and-deploy.md#5-rollback) |
   | Connector rejects tokens (`token_rejected` events), after a key change | [key-rotation](key-rotation.md) |
   | Database errors in the admin API, publish/checkpoint failures, PostgreSQL unreachable (a new Front API pod cannot load the room directory and stays NotReady; running pods keep serving) | [backup-restore](backup-restore.md) |
   | Bots, a flood from few IPs, Cloudflare challenge pages | §5 below and the Cloudflare rate limits in `infra/cloudflare/terraform` |

4. **Decide whether to protect the room** (§4): pause if admissions could be wrong or the system is unstable; leave it running if it is only slow.
5. **Tell the visitors** (§4.1 and §6) within the first 10 minutes of a SEV1. A silent queue produces refresh storms.
6. Note every action in the scribe's timeline. The audit log records the commands too (§5.4), but not your reasoning.

## 4. Operator controls

All are admin API calls, one-to-one with buttons in the console's room page. **[REPO]** `packages/protocol/src/admin.ts`.

### 4.1 Message to visitors (broadcast)

Shown on the queue page in its own banner, in the visitor's language, falling back to English.

```sh
curl -sS -X PUT "$ADMIN/rooms/<rid>/broadcast" -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{"message":{"en":"We are fixing a problem. Keep this page open. Your place is kept.","ar":"<Arabic text, same meaning>"}}'
```

- Both `en` and `ar` are required, each at most **500** characters, or send `{"message":null}` to remove it.
- It **publishes a new config version** of the room (audit action `room.broadcast.set`), picked up by the Front API and controller via the `flowgate:config` channel or within 5 s, and put into the next state document. Expect about **a few seconds** plus the 1 s edge cache `max-age=1` before visitors see it. **[UNVERIFIED]** end-to-end time.
- **Only write what is true.** "Your place is kept" is true for visitors who already hold a ticket (their item is rebuilt when they redeem, review #81), including after a Valkey data loss, but not for someone whose join was lost before they received it. Say it only once the room is back and you have seen `rebuilt` rise or a test visitor redeem; until then, "keep this page open" is the safe wording.
- Rollback: send `{"message":null}`.

### 4.2 Pause and resume

```sh
curl -sS -X POST "$ADMIN/rooms/<rid>/commands" -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"cmd":"pause","reason":"INC-<n>: <why>"}'
# later
curl -sS -X POST "$ADMIN/rooms/<rid>/commands" -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"cmd":"resume","reason":"INC-<n>: resolved"}'
```

- Returns **202**: the command is queued in the room's Redis (`flowgate:{rid}:cmds`) and the **leading controller applies it on its next tick**. With no leader, or with Redis down, **nothing happens**, and the console does not tell you. Check `phase` in `/live` after a few seconds.
- While `paused`, admitted visitors who try to redeem get `ROOM_PAUSED`; the paused page copy is shown; joiners can still enqueue (`enqueue.lua` refuses only `post`, `idle` and `dormant`). Booking windows are timed from `max(eligible time, resume time)`, so a pause costs nobody their window **[REPO]** (`lastResumeAt` in `redeem.lua` and `ticket-status.lua`).
- Resume after a Redis data restore needs special care: [valkey-failover §5](valkey-failover.md#5-a-rooms-redis-data-is-gone-restore-from-postgresql).
- The other valid commands are `pre` and `queue` (phase changes) and `post`.

### 4.3 End the room (`post`): irreversible

```sh
curl -sS -X POST "$ADMIN/rooms/<rid>/commands" -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"cmd":"post","reason":"INC-<n>: <why>"}'
```

- `admin` only (`rooms.end`). The room moves to `post`; there is **no command back**. Choose it only when the IC and the business accept that the sale is over for the remaining visitors, or that a new room will replace it.
- The controller keeps looking after the room for one hour after `end_at`.

### 4.4 Change the admission rate

```sh
curl -sS -X PUT "$ADMIN/rooms/<rid>/outflow" -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"perMin": 600}'
```

Publishes a new config version (`rooms.operate`). Use it to **slow** admissions when the booking system behind the room is struggling. Verify: `flowgate_room_outflow_target_per_min{rid}` follows within a tick or two, and `flowgate_room_outflow_effective_per_min{rid}` follows the target. The controller is a feedback loop on no-shows, so the effective rate moves gradually. **[UNVERIFIED]** on a live room.

### 4.5 Look up or cancel one visitor

- `GET $ADMIN/rooms/<rid>/visitors/<qid>` (`visitors.read`: `operator`, `admin`).
- `POST $ADMIN/rooms/<rid>/visitors/<qid>/cancel` with `{"reason":"..."}` (`visitors.cancel`): the reason is required and is audited. Use it for a confirmed abuse case, not for a mass action; there is no bulk endpoint.

## 5. Other situations

### 5.1 Bots or a flood

- Cloudflare rate limits are the first layer (defaults challenge 10 / enqueue 5 / redeem 10 requests per 10 s per IP, 10 s block, in `infra/cloudflare/terraform`). Review blocks in the Cloudflare dashboard **[UNVERIFIED]**, and the Front API metrics `flowgate_enqueue_total{result="blocked"|"challenge_failed"|"captcha_required"}`.
- Tightening a limit is a Terraform change (`terraform plan` / `apply`, with `CLOUDFLARE_API_TOKEN`), approved by the IC and `[ORG]` the security owner. Do it with the Cloudflare dashboard only if Terraform is not available, and write the change back to Terraform afterwards, or the next apply will undo it.
- The Front API sheds load per pod and Valkey instance (review #114, was F19): above `FRONT_REDIS_MAX_INFLIGHT` concurrent script calls it answers `429 TOO_MANY_REQUESTS` with a `Retry-After` of 1–3 s, counted in `flowgate_shed_total{instance,route}`. Watch `rate(flowgate_shed_total[1m])`: a sustained non-zero rate means the pods or the Valkey primary are saturated (add Front API replicas first; a Valkey primary at its ceiling needs a dedicated instance for the room). The queue page and connectors retry on 429. Raising `FRONT_REDIS_MAX_INFLIGHT` is a config change and a rollout; it moves the limit, not the capacity.

### 5.2 Connector or origin site problems (not FlowGate)

The room's connector on the Tazkarti site is separate. Its `consumeFailPolicy` (closed or open) decides what a visitor sees if FlowGate's `consume` call fails. **Keep it `closed` for a live sale.** Changing it publishes a new integration config; connectors pick it up on their next refresh (about an hour, `[UNVERIFIED]` for the exact interval) [GAP F13 for the field name].

### 5.3 Rolling back a bad layout

Layout changes affect only the look of the page: roll back from the console's layout page, "Versions" → the previous version → rollback. It republishes the old version without re-approval ([theme-porting-guide §Roll back](../theme-porting-guide.md#12-roll-back)). It takes effect when the next state document carries the older `layoutRef`.

### 5.4 Audit log

`GET $ADMIN/audit?entity=room&entityId=<rid>` (`audit.read`: `operator`, `room_editor`, `layout_publisher`, `admin`). Every mutation (commands, broadcast, outflow, publish, cancel) has an entry with actor, before and after. Use it for the timeline and for the review.

## 6. Communication templates

`[ORG]` Tazkarti owns the final wording, the Arabic review, and the channels (email, social, the site banner). The templates below are starting points in plain language. Replace `<…>`. **Have a native Arabic speaker approve each Arabic text before the sale: the Arabic below is a draft and has not been reviewed.**

**Visitor banner: short delay (broadcast, §4.1)**

- EN: `There is a short delay. Please keep this page open. We will continue as soon as we can.`
- AR: `هناك تأخير بسيط. يرجى إبقاء هذه الصفحة مفتوحة. سنواصل في أقرب وقت ممكن.`

**Visitor banner: paused for a fix**

- EN: `The queue is paused while we fix a problem. Keep this page open. We will resume at about <HH:MM> (Cairo time) or sooner.`
- AR: `تم إيقاف الطابور مؤقتًا لإصلاح مشكلة. يرجى إبقاء هذه الصفحة مفتوحة. سنستأنف الساعة <HH:MM> (بتوقيت القاهرة) تقريبًا أو قبل ذلك.`

**Visitor banner: some people must rejoin (after a data loss, only if true)**

Since review #81 visitors with a ticket keep their place, so use this only when you know that some joins were lost (for example enqueues that were never acknowledged, or tickets that expired). Do not tell everybody to rejoin: that sends them to the back.

- EN: `Because of a technical problem, some places in the queue were lost. If you see an error, please reload this page and join again. We are sorry.`
- AR: `بسبب مشكلة تقنية، فُقدت بعض الأماكن في الطابور. إذا ظهرت لك رسالة خطأ، يرجى إعادة تحميل الصفحة والانضمام مرة أخرى. نعتذر عن ذلك.`

**Visitor banner: the sale has ended early (before `post`)**

- EN: `This sale has ended: <reason, for example "tickets are no longer available">. Thank you for your patience.`
- AR: `انتهى هذا البيع: <السبب>. نشكركم على صبركم.`

**Internal update (every 15–30 minutes during SEV1)**

```
INC-<n> | SEV<1-3> | <HH:MM UTC> | room <rid> (<event name>)
Status: <investigating | mitigating | monitoring | resolved>
Impact: <who cannot do what, since when>; admission is <running | paused | ended>
Cause (known / suspected): <one line, mark suspected as such>
Next step and owner: <action> / <name>, next update at <HH:MM>
Visitor message live: <yes, text | no>
```

**Business or partner note**

```
Subject: [<Event>] Queue incident <INC-n>: <status>
What happened: <two sentences, facts only>
What visitors see: <paused / slower / must rejoin>
What we are doing: <action>
When we will update you again: <time>
```

## 7. Post-incident review

Within 5 working days of any SEV1 or SEV2 `[ORG]` (blameless; the IC owns it).

1. **Timeline** from the scribe's notes, the audit log (`GET /audit`), Prometheus graphs for the room (`flowgate_room_theta`, `flowgate_room_waiting`, `flowgate_fail_closed_total`, `flowgate_controller_tick_lag_seconds`), and pod logs. Save the logs: pod logs are not kept beyond the cluster's retention `[UNVERIFIED]`.
2. **Impact numbers**: minutes of fail-closed, visitors affected (from `flowgate_fail_closed_total` and `flowgate_enqueue_total`), whether any places were lost (`flowgate_redeem_total{result="invalid"}`), whether anything was admitted wrongly (should be none; investigate if any).
3. **Cause and contributing factors.** Mark what is proven and what is a theory.
4. **What worked and what did not** in these runbooks. Fix the runbook in the same pull request as the action items; mark steps that were run for real as `[REPO]` or "verified on <date>".
5. **Action items** with an owner and date. Anything that contradicts the design docs goes to the architect as a finding (see the [findings table](README.md#known-codedoc-disagreements-findings)).
6. Update the measured numbers (failover time, recovery time) in doc 60.
