# FlowGate operations runbooks

Seven runbooks for the people who run FlowGate on-prem (Huawei DC, Kubernetes, Cloudflare in front; ADR-0015).
Written against the code and configuration **in this repository** at the commit that added them, and corrected after the architect fixed findings F1, F2, F3, F5, F6, F8, F10 and F14 (see the Status column below; each fix was checked in the code). Where a step needs
the real data centre, cluster, Cloudflare zone, Vault or Sentinel, it is marked so, because none of those existed when
this was written and nothing here was ever run against them.

| Runbook | Use it when |
|---|---|
| [mega-onsale](mega-onsale.md) | Preparing a very large on-sale (dedicated Valkey, pre-scaling, deploy freeze, go/no-go) |
| [valkey-failover](valkey-failover.md) | A room's Valkey primary fails over (planned or not), or a room's Redis data is lost |
| [controller-incident](controller-incident.md) | Tick lag, no leader for a room, or lease flapping |
| [incident-response](incident-response.md) | Anything that hurts visitors: severity, broadcast, pause / resume / end, communication, review |
| [key-rotation](key-rotation.md) | Rotating any signing key, HMAC secret, read key, KEK or the Turnstile secret |
| [backup-restore](backup-restore.md) | PostgreSQL backups, what Valkey loss costs, restoring |
| [release-and-deploy](release-and-deploy.md) | Shipping a new version, canary, rollback, deploy freezes |

The visitor-facing theme work has its own guide: [theme porting guide](../theme-porting-guide.md).

## How to read the markers

Every runbook uses the same three markers. A step with no marker is a plain description or a check on something that
exists in this repository.

| Marker | Meaning |
|---|---|
| **[REPO]** | The step follows code or config in this repository. The file is named, so you can re-check it. |
| **[UNVERIFIED]** | The step depends on the real DC, cluster, Cloudflare, Vault, Sentinel or Prometheus. It has never been run. Confirm it in a rehearsal before an on-sale. Standard tool commands (`kubectl`, `helm`, `valkey-cli`, `pg_*`) are marked this way too: their syntax is standard, their effect on this DC is not known. |
| **[GAP F#]** | The code and the docs disagree, or something a step needs does not exist yet. The numbered list below says what and what to do. |

Roles named in "Who approves" are the FlowGate admin roles from `packages/protocol/src/admin.ts`
(`viewer`, `operator`, `room_editor`, `layout_editor`, `layout_publisher`, `admin`; permissions such as
`rooms.operate`, `rooms.end`). Organisational roles (incident commander, platform on-call, change authority) are
**not defined in this repository**: Tazkarti must name them, and every runbook marks them `[ORG]`.

Metric names are the ones in [doc 60 §5.1](../60-scalability-infrastructure-deployment.md) and were checked against
`services/front-api/src/metrics.ts` and `services/flow-controller/src/metrics.ts`. The controller exposes more names
than doc 60 lists (`flowgate_controller_rooms_led`, `flowgate_controller_ticks_total`,
`flowgate_controller_tick_errors_total`, `flowgate_controller_checkpoints_total`,
`flowgate_controller_tick_duration_seconds_sum`).

## Where things are

| What | Where |
|---|---|
| Front API (data plane), `/readyz`, `/healthz`, JWKS | Service `<release>-front-api`, port 8080 (`FRONT_PORT`) |
| Front API metrics | `FRONT_METRICS_PORT` (default 9101; chart value `frontApi.metricsPort`): container and Service port `metrics`, scraped when `monitoring.serviceMonitors.enabled` |
| Flow controller `/healthz`, `/metrics` | Service `<release>-flow-controller`, port 9100 (`CONTROLLER_PORT`) |
| Admin API | `https://<adminHost>/admin/v1/...` (internal ingress class only; `adminHost` default `flowgate-admin.tazkarti.internal`) |
| Admin console | `https://<adminHost>/` |
| Release name | `flowgate` in `infra/README.md`. Workload names are `<release>-<component>`, for example `flowgate-front-api` |

Admin API calls below use `$ADMIN` for `https://<adminHost>/admin/v1` and `$TOKEN` for a bearer token. In production
the admin API runs with `ADMIN_AUTH_MODE=oidc` (the Tazkarti SSO issuer); how an operator obtains a token is **not
defined in this repository** [UNVERIFIED]. The console's login screen is a token-paste form today (OIDC login is a
`TODO` in `apps/admin/src/screens/Login.tsx`).

## Known code/doc disagreements (findings)

These were found while writing the runbooks. They are not worked around here: each runbook says what to do until
the owner decides. **Status** is "Fixed (review #NN)" only where the fix was checked in the code (review numbers are from [the review log](../90-review-log.md)); everything else is "Open". A fixed finding keeps its number and its row, so old references stay valid, and some rows keep a remaining caveat. Numbers are stable so runbooks can point at them.

| # | Status | Finding | Evidence | Effect on operations |
|---|---|---|---|---|
| F1 | Fixed (review #82) | **`/readyz` used to ping every configured Valkey instance and PostgreSQL**, so one failed instance turned every Front API pod NotReady. Now `/readyz` is 200 when the room directory can answer; it pings no instance and not PostgreSQL after the first directory load. A failing instance fails its own rooms closed per request (503 `UNAVAILABLE`) and pods stay in service. | `services/front-api/src/redisRouter.ts` `ready()`; `services/front-api/src/app.ts` `/readyz` | Operators see 503 `UNAVAILABLE` on that instance's rooms, `flowgate_fail_closed_total` and `flowgate_redis_errors_total{instance}` rising (alerts `FlowGateFailClosed`, `FlowGateRedisErrorRate`). `/readyz` is no evidence that Valkey answers: use `GET $ADMIN/redis-instances` and those metrics. A pod that starts while PostgreSQL is down cannot load the directory and stays NotReady. Not measured in the real DC: rehearse (valkey-failover §7). |
| F2 | Fixed (review #81) | **A lost queue item is rebuilt from the visitor's signed ticket at redeem time.** `redeem.lua` recreates the item from the verified, unexpired ticket (counter `rebuilt` in the room state). The queue page ignores ticket-status errors and keeps waiting. Still true: `ticket-status.lua` (`GET /tickets/{qid}`) answers `INVALID_TICKET` for a lost item until it is redeemed. | `packages/redis-scripts/lua/redeem.lua`; `services/front-api/src/app.ts` (`rebuildTtlMs`); `apps/queue-page/src/app/useQueue.ts` | Visitors holding a ticket keep their place after a Valkey data loss. Caveats: an enqueue whose `201` never reached the visitor is lost; an item cancelled and then lost comes back; visitors who were eligible before a wipe may get `ELIGIBILITY_EXPIRED` until θ advances (read from the code, not run). Rebuild only happens in phase `queue` (a paused room answers `ROOM_PAUSED`). |
| F3 | Fixed (review #94) | **Restore keeps `idle`/`pre`/`dormant` checkpoints in their phase.** `restore.lua` takes an optional phase; `setupRoom` passes it for those three phases. Checkpoints taken in live phases (`queue`, `paused`, `post`) still come back `paused`. With **no checkpoint row** nothing is restored: the room is created empty (`idle`, or `dormant` for safety-net rooms) and not paused. | `packages/redis-scripts/lua/restore.lua`; `services/flow-controller/src/roomRunner.ts` `setupRoom` | Only the "no checkpoint row" case still needs the architect (valkey-failover §5.3). What the T0 cohort freeze sees after a pre-T0 restore, with the cohort set wiped, is not verified. |
| F4 | Open || `RoomDraft.expectedPeak` is stored and shown in the console but **nothing reads it**. Doc 60 §4a says it drives the pre-scale schedule. The only pre-scaling is the Helm `prescale.schedules` list that a human fills in. | `grep expectedPeak`: only `admin-api` draft code and the console form | Pre-scale counts and times are always manual (mega-onsale §4). |
| F5 | Fixed (HA wave, review #98) | **NetworkPolicies now allow the Sentinel port and further Valkey instances.** `networkPolicy.valkey.sentinelPort` (26379) is allowed next to `port`, and `networkPolicy.valkey.additional` (`[{namespace, podLabels, port, sentinelPort}]`) adds targets such as a dedicated mega pool. | `infra/helm/flowgate/templates/networkpolicies.yaml`, `values.yaml` | Add an `additional` entry for each dedicated instance (mega-onsale §2.2). Whether the CNI enforces and matches the policies is [UNVERIFIED]. |
| F6 | Fixed (HA wave, review #98) | **The chart now exposes and scrapes the Front API metrics port and ships alerts.** `frontApi.metricsPort` (9101) is a container and Service port, the NetworkPolicy admits the monitoring namespace on it, `monitoring.serviceMonitors.enabled` renders ServiceMonitors for Front API and controller, and `monitoring.prometheusRule.enabled` renders the PrometheusRule (`FlowGateControllerTickLag`, `FlowGateOutflowOffTarget`, `FlowGateRoomWithoutLeader`, `FlowGateLeaseChurn`, `FlowGateCheckpointFailures`, `FlowGateEnqueueLatencyP99`, `FlowGateFailClosed`, `FlowGateRedisErrorRate`, `FlowGateValkeyMemoryHigh`). Both are `false` in `values.yaml` and `true` in `values-prod.yaml`. | `templates/deployments.yaml`, `servicemonitor.yaml`, `prometheusrule.yaml`, `networkpolicies.yaml` | Alerts exist in the chart; that Prometheus picks them up and that they page anyone is [UNVERIFIED]: fire each on staging (mega-onsale §7). `FlowGateRoomWithoutLeader` and the tick-lag alert cannot fire when every series for a room has vanished (controller-incident §1). Without Prometheus, `port-forward` to the pod's metrics port still works. |
| F7 | Open || `infra/README.md` "Known gaps" items 1 and 2 (no Sentinel, no room-to-instance routing) and the header of `infra/k8s/platform/10-valkey-values.yaml` ("services read a single REDIS_URL") are **stale**: wave 4 added `FLOWGATE_REDIS_INSTANCES`. `.env.example` still lists `REDIS_SENTINELS` / `REDIS_SENTINEL_NAME` (commented) which **no code reads**. | `packages/redis-pool/src/config.ts` | Use `FLOWGATE_REDIS_INSTANCES` only. `REDIS_URL` is ignored when it is set. |
| F8 | Fixed (review #96) | The Vault property table in `infra/README.md` §4 was corrected against `services/*/src/config.ts`: `FLOWGATE_KEK` and `FLOWGATE_KEK_ID` are listed for `flow-controller` (required at startup), not for `admin-api`, and Valkey passwords are noted below the table. | `infra/README.md` §4; `services/flow-controller/src/config.ts`, `services/admin-api/src/config.ts` | Use `infra/README.md` §4; [key-rotation §1](key-rotation.md#1-what-lives-where) has the same content plus the keyring details. |
| F9 | Open || **Secrets are not hot-reloaded.** Services read env at start. The chart's rollout annotation (`checksum/config`) covers only the ConfigMap, and the ExternalSecret refresh interval is 1 h. | `deployments.yaml`, `values.yaml` (`externalSecrets.refreshInterval`) | Any secret change needs a forced ExternalSecret sync **and** a rolling restart of the affected Deployments. |
| F10 | Fixed (review #97) | **The queue page refetches the JWKS once on an unknown `kid`**, rate-limited to once a minute, instead of importing it once per page load. Doc 50 §3's "publish the next key ahead of time" still applies, because the refetch can only see what the (Cloudflare-cached, 1 h) JWKS holds. | `apps/queue-page/src/client/http.ts` (`getState`, `lastKidRefresh`) | State-key rotation no longer needs a room to be idle, but keep the sequence publish `next` → wait for the JWKS caches → promote (key-rotation §6). Pages built before #97 still need a reload. Not rehearsed against a queueing room. |
| F11 | Open || **No KEK rotation tooling and no multi-KEK support.** The controller throws for a room whose `room_secret.kek_id` differs from `FLOWGATE_KEK_ID`, and there is no script that re-encrypts `room_secret`. | `services/flow-controller/src/roomSecrets.ts`; `packages/db/scripts` has only `migrate.ts` and `seed-dev.ts` | KEK rotation cannot be done with shipped code. See key-rotation §7. |
| F12 | Open || `integration.hmac_kid` is a label. The Front API checks connector signatures against `FRONT_INTEGRATION_KEYS` (env), and the connector against its own keyring. `integration-guide.md` §10 step 1, "add the new key as `next` in FlowGate admin", describes something the admin API does not do. | `packages/db/src/repos.ts`, `services/front-api/src/config.ts`, `packages/protocol/src/node/connector-auth.ts` | Integration key rotation touches Vault (`FRONT_INTEGRATION_KEYS`) and each connector's own secret store (key-rotation §5). |
| F13 | Open || Naming: the room field edited in the admin API/console is **`failPolicy`** (`open`/`closed`, default `closed`); the integration snapshot the connector reads calls it **`consumeFailPolicy`** (`packages/db/src/publish.ts`). Docs (review log #73, integration guide) use the snapshot name. | `services/admin-api/src/rooms/draft.ts`, `packages/db/src/publish.ts` | Same setting. Mega on-sales: leave it `closed`. |
| F14 | Fixed (review #95) | **The admin image now receives `VITE_ADMIN_API` and `VITE_QUEUE_PAGE_ORIGIN`.** The Dockerfile, `build.sh` and the CI `admin` job pass them (the old `VITE_ADMIN_API_URL` is gone). Remaining: the build default for `ADMIN_API_ORIGIN` (`flowgate-admin-api.tazkarti.internal`) is not the host the chart serves `/admin/v1` on (`ingress.adminHost`). | `infra/docker/static-nginx.Dockerfile`, `build.sh`, `.github/workflows/ci.yml`; `apps/admin/src/client/index.ts`; `templates/ingress.yaml` | Set `ADMIN_API_ORIGIN` per environment to the origin that reaches admin-api. Keep the "Mock data" chip check after each release as a sanity check (release-and-deploy §3). The built image was not opened. |
| F15 | Open || `infra/k8s/platform/30-minio-tenant.yaml` says public reads of `flowgate-assets` are for the prefixes `published/` and `uploads/`. The admin API writes `assets/<sha256>.<ext>`, `layouts/<id>/<version>.json` and `presets/…`. The chart has **no Ingress for the assets host**, although the Terraform tunnel routes that host to the ingress controller. | `services/admin-api/src/assets`, `layouts`; `ingress.yaml`; `tunnel.tf` | Layout JSON and images only reach visitors once the platform team exposes those prefixes. Check this in the pre-event run (mega-onsale §3). |
| F16 | Open || CI builds images but **has no deploy job**, tags them `<git sha>` and `main` (not a version), and the chart default tag is `0.1.0`. Pushing needs the `REGISTRY_URL` secret and happens only on `main`. | `.github/workflows/ci.yml`, `values-prod.yaml` | Releases are a manual `helm upgrade` with an explicit tag (release-and-deploy §2). |
| F17 | Open || **No writer exists for `room_stats_minute` or `queue_item_archive`** (doc 40 §2, doc 60 §5 "per-minute stats"). The admin `GET /rooms/:id/stats` only reads the table. | `grep` in `services/*/src` | The console's stats chart is empty today; use Prometheus and the live view. Nothing to back up or restore there yet. |
| F18 | Open || Doc 40 §2 describes a `signing_key` table (public keys and status). It exists in the schema but **nothing reads or writes it**: the keyrings live only in env (`FLOWGATE_KEYS_*`). Doc 50 §3's rotation intervals (ticket 90 d, admission 30–90 d, PoW challenge daily) have no automation and no expiry in the code. | `packages/db/migrations/0001_init.sql`, `packages/protocol/src/node/keyring.ts` | Rotation is a manual, scheduled operation; the calendar is yours to keep. |
| F19 | Open || Doc 40 §1.3 and doc 20 §3.3 describe `429 + Retry-After` smoothing once a room exceeds its Valkey primary's ceiling. In `services/front-api` I found only a per-ticket status limiter and the redeem bucket: **no per-room overload shedding**. | `services/front-api/src/app.ts`, `rateLimit.ts` | Capacity above the ceiling is not smoothed by the app; Cloudflare rate limits are the only brake. Size and rehearse accordingly. |

If you fix one of these, update this table and the runbook that points at it in the same change.
