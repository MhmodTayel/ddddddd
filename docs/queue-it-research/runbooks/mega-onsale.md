# Runbook: preparing a mega on-sale

| | |
|---|---|
| **Purpose** | Get one very large room (design point: up to 2M waiters, doc 20 N1) through its start with the capacity, isolation and fail-closed behaviour the architecture assumes. |
| **Use when** | A room is expected to exceed what the shared Valkey instance and the baseline Front API pool handle comfortably, or the business calls the sale "mega". Start at **T-7 days**. |
| **Who approves** | Go/no-go at T-1h: `[ORG]` incident commander for the sale **and** `[ORG]` platform on-call (Kubernetes, Valkey, PostgreSQL, Vault) **and** a FlowGate `admin`. Room publish needs `rooms.publish` (`room_editor`/`admin`); operating the room at T0 needs `rooms.operate` (`operator`/`admin`); ending it needs `rooms.end` (`admin`). Cloudflare changes need the `[ORG]` Cloudflare account owner. |
| **Related** | [valkey-failover](valkey-failover.md), [controller-incident](controller-incident.md), [incident-response](incident-response.md), [release-and-deploy](release-and-deploy.md), [`infra/README.md`](../../../infra/README.md) §3 "Pre-scaling", doc 60 §1–§2 and §4a, [integration guide](../integration-guide.md) §7 |

Markers: **[REPO]** checked against code/config here, **[UNVERIFIED]** needs the real DC/Cloudflare/Vault, **[GAP F#]** see the
[findings](README.md#known-codedoc-disagreements-findings).

## 0. Read this first: what is and is not proven

- **Nothing in this repository has run against the real DC.** The go-live checklist in `infra/README.md` §6 (spikes 1, 2, 4 and 5, D16 failure domains, Vault, game days) is **entirely unticked** at this commit. A mega on-sale must not go ahead until those are done on the real platform. They are the evidence the numbers below depend on.
- The capacity numbers in doc 20 are labelled `[ASSUMPTION, to benchmark]` (3–6k enqueue req/s per vCPU for Node/Fastify; 25–40k enqueue/s per Valkey primary). **No benchmark has been run.** Section 1 shows the arithmetic; replace the assumptions with your spike 1 numbers.
- Doc 40 §1.3 and doc 20 §3.3 say the app smooths a burst above the Valkey ceiling with `429 + Retry-After`. **That now exists as per-pod, per-instance shedding** (review #114, was F19): above `FRONT_REDIS_MAX_INFLIGHT` (default 2000) concurrent script calls per Valkey instance a Front API pod answers 429 with a jittered `Retry-After` and counts it in `flowgate_shed_total`. It is a safety valve, not a capacity plan: the limit is per pod (not per room) and has not been calibrated against the real DC. Set it from your spike 1 numbers so that pods x limit stays below what the Valkey primary sustains, and rehearse it. Cloudflare rate limits remain the first brake.
- Two behaviours to know before the event. First, a failing Valkey instance fails **its own rooms** closed (503 `UNAVAILABLE`) and does not pull Front API pods out of service: `/readyz` no longer pings instances or PostgreSQL (review #82, was F1), so a dedicated mega instance cannot take other rooms down with it. Second, a Valkey item lost at a failover or wipe is rebuilt from the visitor's signed ticket when they redeem (review #81, was F2), but an enqueue whose `201` never reached the visitor is lost, and an item that was cancelled and then lost comes back ([valkey-failover §1](valkey-failover.md#1-what-each-component-does-when-valkey-fails-from-the-code)). Neither has been measured in the real DC.

## 1. T-7 days: capacity check

1. **Get the expected peak.** Enter it in the room's `expectedPeak` field (console: room editor). It is informational only: nothing reads it [GAP F4]. The numbers that matter:
   - `W` = peak concurrent waiters (design point 2,000,000);
   - `E` = peak enqueue rate in requests/s at T0 (design point 50,000/s offered, doc 20 N2);
   - outflow target in visitors/min (`outflowPerMin`, design range 3,000–20,000, doc 70 D1).
2. **Valkey primary.** Memory about 400 B per visitor, so `W` = 2M needs under 2 GB with overhead (doc 20 §3.3). The current example values give the pool 16 GiB (`infra/k8s/platform/10-valkey-values.yaml`). Throughput: if `E` is above the primary's measured ceiling (assumption 25–40k/s) the room cannot absorb the burst; pods shed above `FRONT_REDIS_MAX_INFLIGHT` with 429 (F19 fixed). Decide with the business whether that is acceptable (pre-queue arrivals lose nothing by arriving late; FIFO arrivals after T0 do).
3. **Front API replicas.** Arithmetic, with the assumption written out:
   ```
   per_pod_req_s   = vCPU_request_per_pod × req_per_vCPU        # prod values: cpu "2" (values-prod.yaml); req_per_vCPU = 3,000 (doc 20, ASSUMPTION, low end)
   replicas_needed = ceil( E / per_pod_req_s )                  # 50,000 / 6,000 → 9
   replicas_to_set = replicas_needed × 1.5                      # peak + 50 % headroom (D18)  → 14
   ```
   The result must be **≤ `frontApi.autoscaling.maxReplicas`** (40 in `values-prod.yaml`), or the CronJob patch is rejected, and must fit in the **pre-provisioned data-plane node pool** (no node autoscaling on-prem, doc 60 §1.2). Ask platform on-call to confirm free CPU/memory for `replicas_to_set × (2 CPU, 1 GiB)` on pool label `flowgate.tazkarti.com/pool=data-plane` **[UNVERIFIED]**.
4. **Ingress, DC uplink, Cloudflare Tunnel.** Spike 5 measures them; get the written result **[UNVERIFIED]**. If there is none, the event is not ready.
5. **PostgreSQL.** Not on the hot path, but the controller checkpoints once a second per room and the flow controller drains outcome rows from each room's `outcomes` stream into `queue_item_outcome`. Confirm `max_connections` (300 in `20-cnpg-cluster.yaml`) covers all pods **[REPO]/[UNVERIFIED]**.
6. **Tick:** `tickMs` default 1000, allowed 250–5000. `bucketBurstSec × outflowPerMin ≥ 60`, otherwise publish is refused (HTTP 422, issue `bucket.capacity`) **[REPO]** (`services/admin-api/src/rooms/draft.ts`).

## 2. T-3 days: a dedicated Valkey instance for the room

Every room is pinned to one named Valkey instance (`room.redis_instance`). A mega room gets its own primary + replica + 3 Sentinels so a bot storm or saturation elsewhere cannot touch it, and it cannot touch other rooms' data (doc 60 §1.1).

> **What a dedicated instance does when it fails (review #82):** only the rooms pinned to it fail closed (503 `UNAVAILABLE`, `flowgate_fail_closed_total{reason="redis_error"}` and `flowgate_redis_errors_total{instance="mega-1"}` rise). Front API pods stay Ready and rooms on other instances keep serving. The directory (room → instance) is read from PostgreSQL every 5 s and held in memory; `/readyz` only needs it to have loaded once. Still do not add the instance until it is healthy and failover-tested: the mega room itself has no fallback.

### 2.1 Deploy the instance (platform team) **[UNVERIFIED]**

1. Copy `infra/k8s/platform/10-valkey-values.yaml` to a new values file and change at least: `fullnameOverride` (for example `valkey-mega-1`), `sentinel.masterSet` (for example `mega-1`), the `auth.existingSecret`, and the node pool (`flowgate.tazkarti.com/pool: valkey` or a reserved pool). Keep `min-replicas-to-write 1`, `maxmemory-policy noeviction`, no CPU limit, anti-affinity and the failure-domain spread (D16 is **open**: confirm the real label first). Install it as its own release in the `valkey` namespace so the existing NetworkPolicy label selector (`app.kubernetes.io/name: valkey`) matches.
2. The example files target a Bitnami-style chart whose images are licence-restricted (review log #63): the platform team decides chart/images/operator.
3. Confirm 3 Sentinels in 3 different failure domains. With only 2 domains the third must live elsewhere (doc 60 §1.2, D16).
4. From a pod in the `flowgate` namespace (or a debug pod with the same network access), check Sentinel and replication. Standard commands, adapt the host:
   ```sh
   valkey-cli -h <mega-sentinel-host> -p 26379 SENTINEL get-master-addr-by-name mega-1
   valkey-cli -h <mega-sentinel-host> -p 26379 SENTINEL ckquorum mega-1
   valkey-cli -h <mega-primary-host> -a "$PASS" INFO replication     # role:master, connected_slaves:1, lag small
   valkey-cli -h <mega-primary-host> -a "$PASS" CONFIG GET min-replicas-to-write
   ```
5. **Fail it over once on purpose, before the event** (this is spike 4): `valkey-cli -h <sentinel> -p 26379 SENTINEL FAILOVER mega-1`, then follow [valkey-failover](valkey-failover.md) §7 to record the measured failover time and what Front API / controller did. **Never leave this untested.**

### 2.2 Register the instance with the services **[REPO]**

The instance map is the JSON env `FLOWGATE_REDIS_INSTANCES` (`packages/redis-pool/src/config.ts`). It must be present, identical, in **front-api, flow-controller and admin-api**. An instance named `default` is required. `REDIS_URL` is ignored once this variable is set.

In `values-prod.yaml` (non-secret: hosts and group names only), for all three components:

```yaml
frontApi:
  env:
    FLOWGATE_REDIS_INSTANCES: '{"default":{"sentinels":[{"host":"<default-sentinel-host>","port":26379}],"name":"flowgate-default"},"mega-1":{"sentinels":[{"host":"<mega-sentinel-host>","port":26379}],"name":"mega-1"}}'
flowController:
  env:
    FLOWGATE_REDIS_INSTANCES: '<same JSON>'
adminApi:
  env:
    FLOWGATE_REDIS_INSTANCES: '<same JSON>'
```

- Instance names: lowercase `[a-z0-9-]`, up to 63 characters. `name` is the Sentinel master-group name (`sentinel.masterSet` in the platform values).
- Passwords are **not** in the JSON. Put `FLOWGATE_REDIS_PASSWORD_MEGA_1` (name upper-cased, `-` to `_`) and the default instance's `FLOWGATE_REDIS_PASSWORD` into the Vault objects of **all three components** (`flowgate/prod/front-api`, `…/flow-controller`, `…/admin-api`). The same password is also used for Sentinel auth (`sentinelPassword` in `packages/redis-pool/src/pool.ts`), so Sentinel and Valkey must share it **[REPO]**.
- Hosts and ports in `<…-sentinel-host>` are whatever Service DNS names the platform chart/operator creates **[UNVERIFIED]**.
- **Network:** the chart's NetworkPolicies allow egress to the Valkey data port **and** the Sentinel port (`networkPolicy.valkey.port` 6379, `sentinelPort` 26379), and to further instances listed in `networkPolicy.valkey.additional` (`[{namespace, podLabels, port, sentinelPort}]`) **[REPO]** (`infra/helm/flowgate/templates/networkpolicies.yaml`, `values.yaml`; was F5). Add an `additional` entry with the mega pool's namespace and pod labels in the same `values-prod.yaml` change, or pods will not reach it. That your CNI enforces and matches these policies is **[UNVERIFIED]**: test from a pod.
- Services read this env **at start**: a `helm upgrade` (config change rolls pods via the ConfigMap checksum) and Vault changes need a restart [GAP F9]. This is a deploy: do it **before the freeze (§5)**, in a normal release window.
- Check it took effect: `GET $ADMIN/redis-instances` (permission `rooms.read`) lists every instance with `kind` (`sentinel`), `roomCount` and `pingMs` (`null` = no answer within 1.5 s) **[REPO]**.

### 2.3 Pin the room to it **[REPO]**

`redisInstance` (room editor, or API) must name a configured instance. It **cannot be changed once the room is published and live** (phase not `idle`/`post`): the API answers 409 `CONFLICT` (`services/admin-api/src/rooms/rooms.service.ts`, `assertMovable`). Do it while the room is a draft:

```sh
curl -sS -X PATCH "$ADMIN/rooms/<rid>" -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -H 'If-Match: "<revision>"' \
  -d '{"redisInstance":"mega-1"}'
```

`<revision>` comes from `GET $ADMIN/rooms/<rid>` (`revision`); a missing header gives 428, a stale one 409. The Front API and controller learn the mapping from PostgreSQL within about 5 s (`RoomDirectory`, ttl 5 s) **[REPO]**. Then publish the room (`POST $ADMIN/rooms/<rid>/publish`).

## 3. T-2 days: room, layout and connector configuration

Review every item with the room owner and write it into the go/no-go sheet.

| Check | Where | Expected |
|---|---|---|
| `failPolicy` (snapshot name `consumeFailPolicy`) | Room draft [GAP F13] | **`closed`** (default). Review finding #73: mega on-sales must keep `closed`. `open` only weakens single-use of an already-issued admission token, but the decision belongs to the room owner and must be written down. |
| Active rooms fail closed | Architecture rule (doc 30 §4.8) | Nothing to configure. Do not look for a switch: there is none for queueing rooms. |
| `identityPolicy` | Room draft | `required` for a hot room if the business decided D6 that way. Needs the connector's `getUserId` and `TAZKARTI_JWKS_URL` on the Front API (`values-prod.yaml` has a `TODO(platform)` for the URL) **[UNVERIFIED]**. |
| `pow`, `captcha` | Room draft | Chosen with the abuse owner. `captcha.mode: always` needs `FRONT_TURNSTILE_SECRET` in Vault, otherwise **CAPTCHA rooms deny everyone in production** (`infra/README.md` §4). |
| Schedule | `schedule.prequeueStartAt`, `startAt`, `endAt`, `timezone` (default `Africa/Cairo`) | T0 matches the business start. The controller moves the room by itself at those times, on **Redis `TIME`** (`lua/tick.lua`). |
| Redeem bucket | `outflowPerMin`, `bucketBurstSec` | `bucketBurstSec × outflowPerMin ≥ 60` |
| `queueNumberValiditySec`, `pollAfterSec`, `usersAheadCap` | Room draft | Agreed with the owner; poll interval must be well below the validity window (doc 90 #14) |
| `redisInstance` | Room draft | `mega-1` (§2.3) |
| Layout | Room `layoutId`, published layout | Published, previewed in **every** state (theme porting guide §5), and reachable: the layout JSON and images are served from the **assets host** (chart `ingress.assets`, MinIO policy `31-minio-assets-policy.json`; F15 fixed). Open one published `layouts/<id>/<version>.json` URL through Cloudflare. |
| Integration rules | Admin console, integrations | Every URL and API that books tickets matches a `queue` rule (integration guide §6). A missing rule is a queue bypass. |
| Connector `FLOWGATE_CONNECTOR_MODE` | Each protected Tazkarti service | `enforce` for the event; see §6. |

### Cloudflare checks (`infra/cloudflare`) **[UNVERIFIED]**

- `terraform plan` in `infra/cloudflare/terraform` shows no drift (`tunnel`, `cache`, `ratelimit`, `turnstile`). Applying needs the scoped API token from Vault.
- `GET /v1/rooms/<rid>/state` through Cloudflare: repeated requests with random query strings return the **same cache entry** (`CF-Cache-Status: HIT`), edge TTL 1 s (spike 2 item). The origin sends `cache-control: public, max-age=1, stale-while-revalidate=2, stale-if-error=30` **[REPO]** (`services/front-api/src/app.ts`, `STATE_CACHE`).
- Rate limits (`var.rate_limits`; defaults 10 / 5 / 10 requests per 10 s per client IP for challenge / enqueue / redeem). The comment in `ratelimit.tf` calls them "conservative human-traffic defaults". Many visitors behind one carrier NAT share an IP: confirm with the load test that the enqueue limit does not block real users, and that the plan (D17) accepts the values.
- Tunnel: `cloudflared.enabled: true`, 2 replicas; check the tunnel shows healthy connectors in the Cloudflare dashboard.
- The admin host is **not** published through Cloudflare (`infra/cloudflare/README.md`).

## 4. T-24h: pre-scaling and the deploy freeze

### 4.1 Pre-scale CronJobs **[REPO]** (`infra/helm/flowgate/templates/prescale.yaml`)

`prescale.enabled: true` in `values-prod.yaml`. Each entry in `prescale.schedules` becomes a CronJob that patches the Front API HPA `minReplicas` (RBAC limited to that one HPA). `timeZone` is `Africa/Cairo`.

Use a values file for the event, **not** `--set-json` (which replaces the whole list and is easy to get wrong under pressure):

```yaml
# values-event-<rid>.yaml
prescale:
  schedules:
    - { name: "<rid>-up",   schedule: "30 17 28 12 *", minReplicas: 14 }   # T0 − 30 min
    - { name: "<rid>-down", schedule: "5 19 28 12 *",  minReplicas: 6 }    # T0 + 65 min; baseline = frontApi.autoscaling.minReplicas
```

```sh
helm upgrade flowgate infra/helm/flowgate -n flowgate \
  -f infra/helm/flowgate/values-prod.yaml -f values-event-<rid>.yaml --set global.imageTag=<the running tag>
kubectl -n flowgate get cronjob | grep prescale
kubectl -n flowgate get hpa flowgate-front-api
```

- Do this upgrade **with the running image tag**, so it changes nothing else (release-and-deploy §2). The HPA is named `<release>-front-api`.
- `scaleDown` is delayed 3600 s and removes 1 pod per 120 s (`hpa.yaml`), so the "down" job only lowers the floor; pods leave slowly afterwards.
- CronJobs: `startingDeadlineSeconds: 600`, `concurrencyPolicy: Forbid`. A job that misses its window by more than 10 minutes does not run.
- **Manual fallback** (same effect as the job; marked unverified because it was never run on the cluster):
  ```sh
  kubectl -n flowgate patch hpa flowgate-front-api --type=merge -p '{"spec":{"minReplicas":14}}'
  ```
- Dry run: put a schedule a few minutes ahead on staging, watch `kubectl get hpa -w`, then remove it **[UNVERIFIED]**.

### 4.2 Deploy freeze **[REPO]**

`helm upgrade` resets the HPA's `minReplicas` to `frontApi.autoscaling.minReplicas` (`infra/README.md` §3, review log #61). So:

- Freeze **all** `helm upgrade`, image changes, ConfigMap/Vault changes that roll pods, and Terraform applies from **T-24h until the "down" job has run** (T0 + 65 min), unless the incident commander approves an emergency change.
- If an emergency upgrade happens anyway, **re-apply the pre-scale immediately** (manual `kubectl patch` above) and tell the incident commander.
- Optionally tell GitOps to ignore `/spec/minReplicas` on that HPA (`infra/README.md`), if you run GitOps **[UNVERIFIED]**.
- A deploy rolls pods (`maxUnavailable: 0`, `maxSurge: 25%`): during the sale that is capacity you do not want to risk.

### 4.3 Game-day rehearsal **[UNVERIFIED]**

Kill a Front API pod, a controller pod, the mega Valkey primary, and (if D16 gives you domains) one failure domain, **on staging with the same shape**, under load. Required evidence: failover time, no double leader, `flowgate_fail_closed_total` behaviour, that `/readyz` stays 200 on every Front API pod while the mega primary is down (review #82) and that only the mega room answers 503. The load generator (k6/Gatling, doc 60 §6) is **not in this repository**; build it first. The e2e smoke (`pnpm --filter @flowgate/e2e smoke`) checks correctness on the local stack, not capacity.

## 5. Shadow-mode rehearsal

Shadow mode (`FLOWGATE_CONNECTOR_MODE=shadow`) computes every decision but changes nothing for the visitor (integration guide §7): it validates **rules and URL coverage**, not capacity. Use it first on a real, smaller on-sale (Phase 1 exit criterion, doc 80), then compare `redirect` / `ajax-queue` / `native-queue` counts with expectations and investigate any `ignore` on a protected URL, any `unknown_room` and any `token_rejected:*`. **Never switch to `enforce` for a mega on-sale without one clean shadow run and one clean low-risk enforce event** (integration guide §12).

## 6. Checklists

### T-24h

- [ ] All §0 prerequisites done (spikes 1, 2, 4, 5; D16 answered; Vault policies); results attached **[UNVERIFIED]**
- [ ] §1 capacity numbers agreed and written down
- [ ] Mega Valkey healthy, failover rehearsed, instance registered, `GET $ADMIN/redis-instances` shows `pingMs` for both instances
- [ ] Room published, pinned to `mega-1`, `failPolicy: closed`, schedule correct, layout published and previewed
- [ ] Connector in `enforce`, rules cover every booking URL/API
- [ ] Pre-scale CronJobs listed (`kubectl get cronjob`), minReplicas ≤ maxReplicas
- [ ] **Freeze started** (message sent to all teams)
- [ ] Cloudflare plan/drift/cache/rate-limit checks done
- [ ] On-call names and the contact tree for the incident, communication drafts ready ([incident-response §6](incident-response.md#6-communication-templates))
- [ ] PostgreSQL backup status checked: last successful base backup and WAL archiving (backup-restore §3)

### T-1h (go/no-go)

- [ ] Pre-scale "up" job ran (T-30) or is manually applied: `kubectl get hpa flowgate-front-api` shows the target `MINPODS` and the pods are `Running` and **Ready**
- [ ] Node pool has free capacity at the target replica count
- [ ] `flowgate_controller_leading{rid="<rid>"}` is 1 on exactly one controller pod; `flowgate_controller_tick_lag_seconds{rid="<rid>"}` < 3 s; `flowgate_checkpoint_failures_total` not increasing (from Prometheus when `monitoring.serviceMonitors.enabled` is on; otherwise from the pod: `kubectl -n flowgate port-forward <controller-pod> 9100:9100`, then `curl -s localhost:9100/metrics`)
- [ ] `GET $ADMIN/rooms/<rid>/live`: `statePublished: true`, `controller` not null, `tickAgeMs` < 3000
- [ ] `GET /v1/rooms/<rid>/state` through Cloudflare returns a signed document (not 503)
- [ ] `/readyz` is 200 on every Front API pod (it only proves the room directory loaded, not that Valkey answers); `GET $ADMIN/redis-instances` shows both instances answering
- [ ] No open incident on PostgreSQL, Valkey, Vault, Cloudflare
- [ ] **Decision recorded: GO / NO-GO, who, when**

### T0

- [ ] Phase is `pre` (if a pre-queue is used) then flips to `queue` by itself at `startAt`: watch `flowgate_room_waiting`, `flowgate_room_theta` and `GET $ADMIN/rooms/<rid>/live` (`phase`, `t0At`)
- [ ] `flowgate_enqueue_total{rid,result}`: `ok` dominates; investigate sustained `challenge_failed`, `captcha_required`, `blocked`
- [ ] `flowgate_fail_closed_total{rid}` **flat**. Any increase on an active room means visitors are being turned away: go to [incident-response](incident-response.md)
- [ ] `flowgate_redeem_total{rid,result}`: `ok` at about the target outflow; `throttled` is normal (the redeem bucket); `expired` and `invalid` should be small
- [ ] `flowgate_room_outflow_effective_per_min` within 15 % of `flowgate_room_outflow_target_per_min` (the doc 60 §5 SLO)
- [ ] Booking back end healthy: if it degrades, **lower** the outflow (`PUT $ADMIN/rooms/<rid>/outflow {"perMin":N}`, `rooms.operate`) or pause; never raise it to "drain" the queue

### T+ (after the start)

- [ ] Watch the room until waiting visitors are near zero; keep the freeze
- [ ] "Down" job ran at T+65 min (`kubectl get hpa`), pods drain slowly (scale-in is delayed one hour)
- [ ] `post` (end) the room when finished (admin role `rooms.end`): `POST $ADMIN/rooms/<rid>/commands {"cmd":"post"}`. Redis items expire 24 h after the room ends (doc 40 §1.2)
- [ ] Lift the freeze; announce it
- [ ] Post-event review within a few days: [incident-response §7](incident-response.md#7-post-incident-review) (use it for the event too, incident or not)

## 7. Verification (what "good" looks like, with the real names)

| Question | Metric / endpoint | Source |
|---|---|---|
| Is a controller leading the room? | `flowgate_controller_leading{rid}` = 1 (one pod); `RoomLive.controller` | `services/flow-controller/src/metrics.ts`, `/live` |
| Are ticks on time? | `flowgate_controller_tick_lag_seconds{rid}` < 3; `RoomLive.tickAgeMs` | same |
| Is the state signed and fresh? | `RoomLive.statePublished`; `GET /v1/rooms/<rid>/state` 200 | `/live`, Front API |
| Are visitors being turned away? | `flowgate_fail_closed_total{rid,reason}` increasing | `services/front-api/src/metrics.ts` |
| Is Valkey healthy? | `flowgate_redis_command_duration_seconds{instance,script}` p99, `flowgate_redis_errors_total{instance,script}` | both services |
| Is the redeem rate as planned? | `flowgate_room_outflow_effective_per_min` vs `…_target_per_min`; `flowgate_redeem_total` | controller, Front API |
| Are checkpoints being written? | `flowgate_checkpoint_failures_total` flat; `flowgate_controller_checkpoints_total` rising | controller |

The chart ships these alerts (`monitoring.prometheusRule.enabled`, on in `values-prod.yaml`; `infra/helm/flowgate/templates/prometheusrule.yaml`; was F6) **[REPO]**:

| Alert | Fires when |
|---|---|
| `FlowGateControllerTickLag` | tick lag > 3 s for 30 s (critical) |
| `FlowGateOutflowOffTarget` | effective vs target outflow differs by > 15 % for 2 min, on a led room (warning) |
| `FlowGateRoomWithoutLeader` | no controller holds the room's lease for 1 min (critical) |
| `FlowGateLeaseChurn` | more than 4 leadership changes in 10 min (warning) |
| `FlowGateCheckpointFailures` | any checkpoint failure in 10 min (warning) |
| `FlowGateEnqueueLatencyP99` | enqueue p99 > 300 ms for 5 min (warning) |
| `FlowGateFailClosed` | any fail-closed response in 2 min on a room a controller leads (critical) |
| `FlowGateRedisErrorRate` | more than 1 % of script calls to an instance fail for 5 min (critical) |
| `FlowGateValkeyMemoryHigh` | memory above 70 % of `maxmemory` for 5 min (warning); needs the Valkey exporter and is off with `monitoring.prometheusRule.valkeyMemoryAlert: false` |

Thresholds are `monitoring.prometheusRule.thresholds`. That Prometheus selects the rule (`labels: {release: kube-prometheus-stack}` in `values-prod.yaml`), scrapes the Front API `metrics` port and routes these alerts to a pager is **[UNVERIFIED]**: fire each one on staging before the event. There is no alert for "Valkey instance unreachable" other than `FlowGateRedisErrorRate` and `FlowGateFailClosed`.

## 8. Rollback and abort

| Situation | Action |
|---|---|
| Unsure at T-1h | NO-GO. Move `startAt` (draft edit, then publish) or keep the room unpublished. Do not improvise. |
| Room should not start | Before T0: set `enabled: false` or move `startAt` and publish (new config reaches the data plane within one tick, connectors within about 30 s). To stop a running room: `pause` (`rooms.operate`), or end it with `post` (`rooms.end`). `post` is not reversible. |
| Too much load on the booking system | Lower outflow; `pause` if needed; resume when stable. A pause does not consume visitors' booking window (doc 90 #14). |
| Pre-scale did not happen | Manual `kubectl patch` (§4.1). |
| A bad release during the freeze | `helm rollback` only after re-checking minReplicas (it resets again) (release-and-deploy §5). |
| Connector or rule problem | Set `FLOWGATE_CONNECTOR_MODE=shadow` and restart the affected service, or disable the room/rule in the console (about 30 s). This **opens the gate to everyone**: only the incident commander may decide it (integration guide §7). |
