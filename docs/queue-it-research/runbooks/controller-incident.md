# Runbook: Flow controller incident (tick lag, no leader, lease flapping)

| | |
|---|---|
| **Purpose** | Diagnose and fix a room whose controller is late, absent, or changing hands repeatedly. |
| **Use when** | `flowgate_controller_tick_lag_seconds` > 3 s for 30 s; `/live` shows `controller: null`, a large `tickAgeMs` or `statePublished: false`; `flowgate_controller_lease_changes_total` rises steadily; the room is not admitting although the phase is `queue`. |
| **Prerequisites** | `kubectl` access to the `flowgate` namespace `[UNVERIFIED]` (names assume release `flowgate`); `$ADMIN`/`$TOKEN` as in the [index](README.md#where-things-are); Prometheus access `[UNVERIFIED]`. |
| **Who approves** | Diagnosis and a single pod restart: on-call. Pausing a live room: IC. Changing `CONTROLLER_LEASE_TTL_MS` or replica counts: on-call **and** the architect, outside a sale. |
| **Related** | [valkey-failover](valkey-failover.md), [incident-response](incident-response.md), ADR-0009 (leases and epochs), doc 30 §4 |

Markers as in the [index](README.md#how-to-read-the-markers).

## 1. How the controller works (what you need to know to debug it) **[REPO]**

- 3 replicas by default (`flowController.replicas: 3`, PDB `minAvailable: 1`). Each pod's `CONTROLLER_ID` is its pod name (`deployments.yaml`).
- Every replica runs a **runner per published room** (`status='published'` and `end_at` null or within the last hour; rediscovered every 5 s). Only **one replica per room holds the lease** and ticks. The others are standbys.
- **Lease**: Redis key `flowgate:{rid}:lease`, TTL `CONTROLLER_LEASE_TTL_MS` (default 3000 ms), renewed every `TTL/3` (1 s). A replica that does not hold it first checks the key exists and, if not, takes a **new epoch** from the PostgreSQL sequence `controller_epoch_seq` and tries to acquire. The epoch fences old leaders: a leader whose epoch is no longer current gets `FENCED` from `tick.lua` and stops.
- **Tick**: every `tickMs` (per room, 250..5000 ms) the leader runs one Lua call (`tick.lua`, Redis `TIME`), then signs and writes the state document (`flowgate:{rid}:statejws`, **TTL 10 × `tickMs`**). If ticks stop, the document expires and the Front API answers 503 `no_state` ([valkey-failover §1](valkey-failover.md#1-what-each-component-does-when-valkey-fails-from-the-code)).
- So a **single leader change (lease TTL 3 s plus a 1 s renew period) usually does not reach the visitor**: the previous state document outlives it when `tickMs` ≥ 400 ms (10 × tickMs ≥ 4 s). Whether that holds with your room's `tickMs` is a calculation, not a measurement `[UNVERIFIED]`.
- **Checkpoint**: every 1 s the leader writes θ, seq, phase etc. to PostgreSQL (`room_checkpoint_latest` and history). Failures log `checkpoint failed; will retry` and increment `flowgate_checkpoint_failures_total`.
- **Operator commands** are applied by the leader's next tick ([incident-response §4.2](incident-response.md#42-pause-and-resume)). With no leader, a `pause` sent from the console is not applied.
- **`/healthz`** on port 9100 (`CONTROLLER_PORT`) always returns `{"ok":true,"id":"<pod>","led":["<rid>",...]}`. The Helm chart uses it for readiness too, so **a pod that cannot lead anything still looks healthy**. The `led` list is the quickest way to see who leads what.

### Metrics: what exists and what is missing

| Metric | Notes |
|---|---|
| `flowgate_controller_tick_lag_seconds{rid}` | Per-room gauge, **only rendered on the replica that currently leads the room**. The last tick's delay against its schedule. |
| `flowgate_controller_leading{rid}` | 0/1. Series exist **only for rooms this replica has led at some time**. A replica that never led a room has no series. |
| `flowgate_controller_lease_changes_total{rid}` | Leadership gained or lost. |
| `flowgate_controller_rooms_led`, `_ticks_total`, `_tick_errors_total`, `_checkpoints_total`, `_tick_duration_seconds_sum` | Present in the code, **not in doc 60 §5.1**; useful, not a contract. |
| `flowgate_checkpoint_failures_total` | Counter. |
| `flowgate_redis_errors_total{instance,script}` | Controller and Front API. |

Alerting: the chart ships a `PrometheusRule` (`monitoring.prometheusRule.enabled`, on in `values-prod.yaml`; `templates/prometheusrule.yaml`; was F6) with `FlowGateControllerTickLag`, `FlowGateOutflowOffTarget`, `FlowGateRoomWithoutLeader`, `FlowGateLeaseChurn` and `FlowGateCheckpointFailures` for the controller. That they fire in this cluster is **[UNVERIFIED]**. Two limits to know:

- **"No leader for a room"** cannot be detected by `flowgate_controller_leading == 0` alone: after the leader dies, the old series disappear with it, or stay at 0 on a replica that lost the lease. `FlowGateRoomWithoutLeader` is `sum by (rid) (flowgate_controller_leading) < 1` for 1 min, which fires while a surviving replica still exports a 0 series but **not** when every series for the room has vanished. Do not rely on it alone: also poll `/live` (`controller: null`, `tickAgeMs`), and `FlowGateControllerTickLag` has the same blind spot (it needs the series).
- When a replica restarts, its counters start at zero; use `increase()`/`rate()`.

## 2. First look (2 minutes)

```sh
# Who leads what (one line per pod) [UNVERIFIED: kubectl access]
for p in $(kubectl -n flowgate get pods -l app.kubernetes.io/component=flow-controller -o name); do
  echo "$p"; kubectl -n flowgate exec "$p" -- node -e \
    'fetch("http://localhost:9100/healthz").then(r=>r.text()).then(console.log)'
done
# the room as the control plane sees it
curl -sS -H "Authorization: Bearer $TOKEN" "$ADMIN/rooms/<rid>/live"
# recent controller logs
kubectl -n flowgate logs -l app.kubernetes.io/component=flow-controller --since=10m --prefix | \
  grep -E 'leadership|FENCED|tick failed|tick rejected|missing|pinned|discovery failed|checkpoint failed|lease step'
```

(`node -e fetch` is used because the image may not have `curl`; `[UNVERIFIED]` which tools the image includes. Port-forwarding `9100` and using `curl` works too.)

In `/live` read: `controller.holder` (the pod), `controller.epoch`, `tickAgeMs` (healthy: about `tickMs`, a few hundred ms to 1–2 s), `statePublished`, `phase`.

## 3. Decision table

| Symptom | Likely cause | Go to |
|---|---|---|
| `led` is empty on **all** pods, room `published`, logs: `room is pinned to an unconfigured Redis instance` | The room's `redis_instance` is missing from `FLOWGATE_REDIS_INSTANCES` on the **controller**. The runner does not start, and **re-tries on each discovery (5 s)**. | §4.1 |
| Logs: `room discovery failed; keeping the previous room set` | PostgreSQL unreachable from the controller. Existing runners keep going; **new** rooms are not picked up. | PostgreSQL status ([backup-restore](backup-restore.md)) |
| Logs: `no room config in Redis yet; not ticking` | The room has no `flowgate:{rid}:config`, and no `room_config_version` was restorable (room never published, or config was never written). | §4.2 |
| Logs: `ROOM STATE MISSING IN REDIS … room is PAUSED` or `room state missing during tick` | Valkey lost the room's data. | [valkey-failover §5](valkey-failover.md#5-a-rooms-redis-data-is-gone-restore-from-postgresql) |
| Logs: `tick failed; retrying next tick` repeating, `flowgate_redis_errors_total` rising | Valkey unreachable or slow, or signing failed (state keyring). | [valkey-failover §3](valkey-failover.md#3-unplanned-failover-first-five-minutes); for signing see §4.4 |
| Logs: `tick rejected` | The Lua call refused the tick for a reason other than FENCED (read the logged `code`). | §4.3 |
| `leadership acquired` / `leadership lost … FENCED` alternating for one room, `lease_changes_total` climbing | **Lease flapping.** | §5 |
| Process crashes at start with `Invalid flow-controller configuration` | `FLOWGATE_KEK`/`FLOWGATE_KEK_ID` or the keyring missing or invalid. | §4.4 |
| Room error at setup: `room_secret for <rid> is encrypted under kek_id ...` | KEK mismatch. | [valkey-failover §6](valkey-failover.md#6-reveal-key-recovery-from-room_secret) |
| `tickAgeMs` high, but logs quiet, pod at CPU limit or `OOMKilled` | Resource starvation. | §4.5 |

## 4. Fixes

### 4.1 Unconfigured Redis instance on the controller

1. `GET $ADMIN/redis-instances` lists the names the **admin API** knows. The controller needs the same names.
2. Compare `FLOWGATE_REDIS_INSTANCES` in the controller's ConfigMap/Secret to the room's instance: `SELECT id, redis_instance FROM room WHERE id = '<rid>';`
3. Add the missing instance (and its `FLOWGATE_REDIS_PASSWORD_<NAME>` secret) to **front-api, flow-controller and admin-api** ([mega-onsale §2](mega-onsale.md#2-t-3-days-a-dedicated-valkey-instance-for-the-room)). Apply the change and **roll the controller pods**: the environment is read at startup, and **secret changes are not picked up automatically** [GAP F9] (the `checksum/config` annotation covers the ConfigMap only).
4. Verify: log `room discovered` for the rid, then `leadership acquired`, and `/live` shows a controller.

### 4.2 No room config

`restoreConfigIfMissing` takes the latest `room_config_version`. If none exists the room was never published: publish it from the console (this is a room-owner action, `rooms.publish`). Do not insert rows by hand.

### 4.3 Tick rejected

Read the full log entry. `FENCED` is normal during a leader change. Any other code: stop and escalate to the architect with the log lines; do not retry with workarounds.

### 4.4 Keys and configuration at startup

The controller needs at start: `DATABASE_URL`, Redis instances, `FLOWGATE_KEYS_STATE` (an `active` key to sign states), `FLOWGATE_KEK`, `FLOWGATE_KEK_ID`. The Vault table in `infra/README.md` §4 now lists both for the controller (review #96, was F8); see [key-rotation §1](key-rotation.md#1-what-lives-where). Check the pod's events and the first log lines: `kubectl -n flowgate logs <pod> --previous`.

### 4.5 Resource starvation

`kubectl -n flowgate top pod -l app.kubernetes.io/component=flow-controller` `[UNVERIFIED: needs metrics-server]`. Requests are 500m CPU / 256Mi, limit 512Mi memory, no CPU limit. Each pod runs a runner for **every** room, but only ticks for the rooms it leads. If a pod is `OOMKilled`, raise the limit in an approved values change and roll out ([release-and-deploy](release-and-deploy.md)). Do not scale controller replicas beyond need: more replicas means more standbys, not more throughput per room (one leader per room).

### 4.6 Restarting a pod (last resort for a stuck leader)

Deleting the **leading** pod hands the room over after at most the lease TTL (3 s) plus the next lease step (≤1 s). On the new leader, setup runs again: it re-checks config, state and the reveal key. `terminationGracePeriodSeconds` is 10 and the lease is deliberately left to expire.

```sh
kubectl -n flowgate delete pod <leader-pod>     # one pod, never all, PDB minAvailable: 1 does not stop a delete
```

Verify with §2: a different `controller.holder`, a **higher** `epoch`, `tickAgeMs` small. **Do not delete two pods at once**; **do not restart all controllers during a sale** unless the IC approves: during the gap the state document must outlive it (see §1).

Rollback: not applicable; a restart only moves leadership.

## 5. Lease flapping

Flapping means a leader keeps losing the lease before it can renew, or two replicas keep taking it from each other. Causes to check, in order:

1. **Valkey latency.** Renewal is a Lua call every 1 s with a 3 s TTL. If `flowgate_redis_command_duration_seconds{script="acquire_lease"}` has a p99 near or above ~1 s, or `WAIT failed` warnings appear, leases lapse. Cause: Valkey overload, CPU throttling, a slow replica with `REDIS_WAIT_REPLICAS=1` (the controller waits for a replica after taking a lease: a lagging replica slows every acquisition), or disk/persistence stalls `[UNVERIFIED]`.
2. **Controller CPU starvation or GC pauses** (§4.5): a paused event loop cannot renew in time.
3. **Clock or network partitions** between a pod and Valkey: the pod cannot renew, loses, then a standby takes over. Look at which pods change: if one node's pods are always the ones losing, suspect that node.
4. **TTL too short for your environment.** Raising `CONTROLLER_LEASE_TTL_MS` (for example to 5000) makes leases tolerate longer stalls but lengthens the gap after a real crash; it must stay below the state document lifetime (10 × `tickMs`) minus the renew period. This is an architect-approved config change made **outside** a sale (values: `flowController.env.CONTROLLER_LEASE_TTL_MS`, then roll out). The effect of a different TTL has **not been measured** `[UNVERIFIED]`.

Is it dangerous? A fenced leader stops writing. The epoch fence guarantees that **only one** controller's tick can change a room's state (ADR-0009). Flapping costs **liveness** (late state, 503 `no_state` if gaps exceed 10 × `tickMs`), not correctness. If flapping causes visitor-facing 503s, pause the room (IC approval) while you investigate; a pause is applied by the leader, so it only works in a gap between flaps `[UNVERIFIED]`.

## 6. Verification after any fix

| Check | Expected |
|---|---|
| `/live`: `controller.holder` set, `tickAgeMs` ≈ `tickMs`, `statePublished: true` | yes |
| `flowgate_controller_tick_lag_seconds{rid}` | < 3 s (alert threshold in doc 60) |
| `flowgate_controller_leading{rid}` | exactly one replica reports 1 |
| `flowgate_controller_lease_changes_total{rid}` | flat for 10 minutes |
| `flowgate_checkpoint_failures_total` | flat; `room_checkpoint_latest.at` within seconds |
| Front API `flowgate_fail_closed_total{rid}` | flat |

## 7. Not verified here

Every `kubectl` command and the behaviour under real load. The "single leader change is invisible" claim is arithmetic from the code's constants. A controller-kill game day (doc 60 §6 scenario 4) has not been run; its measured results should replace §1's estimate.
