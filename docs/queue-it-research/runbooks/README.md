# FlowGate operations runbooks

Seven runbooks for the people who run FlowGate on-prem (Huawei DC, Kubernetes, Cloudflare in front; ADR-0015).
Written against the code and configuration **in this repository** at the commit that added them. Where a step needs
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
| Front API metrics | `FRONT_METRICS_PORT` (default 9101), **not exposed by the chart** [GAP F6] |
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
the owner decides. Numbers are stable so runbooks can point at them.

| # | Finding | Evidence | Effect on operations |
|---|---|---|---|
| F1 | **`/readyz` pings every configured Valkey instance and PostgreSQL** (1 s timeout each). One instance or PostgreSQL being down turns **every** Front API pod NotReady, so rooms on healthy instances lose the data plane too. The comment in `services/front-api/src/redisRouter.ts` says the readiness probe uses the default instance only; the code does not. | `services/front-api/src/app.ts` `/readyz`; chart probe in `infra/helm/flowgate/templates/deployments.yaml` (`periodSeconds: 5`, `failureThreshold: 2`) | A Sentinel failover of **any** instance, or a PostgreSQL failover, can pull all Front API pods out of the Service for the duration (about 10 s plus the failover time). Adding a dedicated mega instance adds one more thing that can do this. Rehearse it (valkey-failover §6). Needs an architect decision. |
| F2 | **Lazy rebuild of a lost queue item from the visitor's signed ticket is not implemented.** Doc 40 §1.4, doc 60 §1.2/§4, doc 70 and N8 say a redeem for a missing item with a valid ticket rebuilds it. In code, `redeem.lua` and `ticket-status.lua` return `INVALID_TICKET` when the item hash is missing, nothing in `services/front-api` rebuilds items, and I found no code in `apps/queue-page/src` that re-joins the visitor on `INVALID_TICKET`. | `packages/redis-scripts/lua/redeem.lua`, `ticket-status.lua`; grep for rebuild in `services/front-api/src` | Whatever Valkey loses (unreplicated writes at a failover, or a whole wipe) is **lost for the visitor**: their place is gone. The tickets do not save them. Runbooks say so plainly instead of promising recovery. |
| F3 | **Restoring a wiped room always sets the phase to `paused`, whatever phase the checkpoint had** (only `post` is re-applied). For a checkpoint taken in `idle` or `pre`, `buildDoc` in `roomRunner.ts` publishes the reveal key as soon as the phase is not `idle`/`pre` (it is `paused`), which breaks commit-reveal (ADR-0007), and `resume` sends the room straight to `queue` without the T0 cohort freeze. | `packages/redis-scripts/lua/restore.lua`; `services/flow-controller/src/roomRunner.ts` (`setupRoom`, `buildDoc`); `lua/tick.lua` | Restore is only designed for a room that was in `queue`/`paused`. For `idle`/`pre`, stop and escalate (valkey-failover §5). Needs an architect decision. |
| F4 | `RoomDraft.expectedPeak` is stored and shown in the console but **nothing reads it**. Doc 60 §4a says it drives the pre-scale schedule. The only pre-scaling is the Helm `prescale.schedules` list that a human fills in. | `grep expectedPeak`: only `admin-api` draft code and the console form | Pre-scale counts and times are always manual (mega-onsale §4). |
| F5 | **The chart's NetworkPolicies allow egress to Valkey on one port (`networkPolicy.valkey.port`, 6379) and select one label set in one namespace.** Sentinel listens on 26379 and `FLOWGATE_REDIS_INSTANCES` makes pods connect to it. The chart has no value for a Sentinel port or a second Valkey namespace/labels. | `infra/helm/flowgate/templates/networkpolicies.yaml`, `values.yaml` | With the shipped policies and default-deny, pods probably cannot reach Sentinels [UNVERIFIED: depends on the CNI enforcing policies]. Add an egress rule for 26379 (and for a dedicated pool's labels) before the first rehearsal. |
| F6 | **The chart does not expose or scrape the Front API metrics port.** `FRONT_METRICS_PORT` (9101) is not a `containerPort`, not a Service port, not in a ServiceMonitor, and the NetworkPolicy admits only the app port. The controller has an optional ServiceMonitor (`flowController.serviceMonitor.enabled`, default false). Doc 60 §5.1 says a PrometheusRule ships in the chart: **there is no PrometheusRule template**. `infra/README.md` "Known gaps" item 3 ("Front API exposes no /metrics") is stale. | `deployments.yaml`, `servicemonitor.yaml`, `networkpolicies.yaml` | Dashboards and alerts for `flowgate_fail_closed_total`, `flowgate_enqueue_total` and so on do not exist until the platform team adds scraping and rules. Treat the verification checks below as "check on the pod" until then. |
| F7 | `infra/README.md` "Known gaps" items 1 and 2 (no Sentinel, no room-to-instance routing) and the header of `infra/k8s/platform/10-valkey-values.yaml` ("services read a single REDIS_URL") are **stale**: wave 4 added `FLOWGATE_REDIS_INSTANCES`. `.env.example` still lists `REDIS_SENTINELS` / `REDIS_SENTINEL_NAME` (commented) which **no code reads**. | `packages/redis-pool/src/config.ts` | Use `FLOWGATE_REDIS_INSTANCES` only. `REDIS_URL` is ignored when it is set. |
| F8 | The Vault property table in `infra/README.md` §4 is out of date. The **controller needs `FLOWGATE_KEK` and `FLOWGATE_KEK_ID`** (it refuses to start without them: `loadKek`) but the table does not list them for `flow-controller`. It lists `FLOWGATE_KEK` for `admin-api`, which does not read it. `FLOWGATE_REDIS_INSTANCES` and `FLOWGATE_REDIS_PASSWORD[_<NAME>]` are not listed at all. | `services/flow-controller/src/config.ts`, `services/admin-api/src/config.ts` | Use the corrected table in [key-rotation §1](key-rotation.md#1-what-lives-where). |
| F9 | **Secrets are not hot-reloaded.** Services read env at start. The chart's rollout annotation (`checksum/config`) covers only the ConfigMap, and the ExternalSecret refresh interval is 1 h. | `deployments.yaml`, `values.yaml` (`externalSecrets.refreshInterval`) | Any secret change needs a forced ExternalSecret sync **and** a rolling restart of the affected Deployments. |
| F10 | **The queue page imports the JWKS once per page load** and does not re-fetch when it meets an unknown `kid`. Doc 50 §3 only mentions publishing the next key ahead of time. | `apps/queue-page/src/client/http.ts` | Rotating the **state** key while a room is queueing can leave open pages unable to verify state until reloaded (what the page then shows is not verified). Rotate the state key only while no room is queueing. |
| F11 | **No KEK rotation tooling and no multi-KEK support.** The controller throws for a room whose `room_secret.kek_id` differs from `FLOWGATE_KEK_ID`, and there is no script that re-encrypts `room_secret`. | `services/flow-controller/src/roomSecrets.ts`; `packages/db/scripts` has only `migrate.ts` and `seed-dev.ts` | KEK rotation cannot be done with shipped code. See key-rotation §7. |
| F12 | `integration.hmac_kid` is a label. The Front API checks connector signatures against `FRONT_INTEGRATION_KEYS` (env), and the connector against its own keyring. `integration-guide.md` §10 step 1, "add the new key as `next` in FlowGate admin", describes something the admin API does not do. | `packages/db/src/repos.ts`, `services/front-api/src/config.ts`, `packages/protocol/src/node/connector-auth.ts` | Integration key rotation touches Vault (`FRONT_INTEGRATION_KEYS`) and each connector's own secret store (key-rotation §5). |
| F13 | Naming: the room field edited in the admin API/console is **`failPolicy`** (`open`/`closed`, default `closed`); the integration snapshot the connector reads calls it **`consumeFailPolicy`** (`packages/db/src/publish.ts`). Docs (review log #73, integration guide) use the snapshot name. | `services/admin-api/src/rooms/draft.ts`, `packages/db/src/publish.ts` | Same setting. Mega on-sales: leave it `closed`. |
| F14 | **The admin image is probably built in mock mode.** `infra/docker/static-nginx.Dockerfile`, `build.sh` and CI pass `VITE_ADMIN_API_URL`, but `apps/admin/src/client/index.ts` reads `VITE_ADMIN_API` (and `VITE_QUEUE_PAGE_ORIGIN` for the preview frame, which no build passes). `isMock` is `!API`. Also the default `ADMIN_API_ORIGIN` (`flowgate-admin-api.tazkarti.internal`) has no ingress: the chart serves `/admin/v1` on `adminHost`. | `apps/admin/src/client/index.ts`, `infra/docker/*`, `.github/workflows/ci.yml`, `ingress.yaml` | Verify the built console talks to the real API before relying on it (release-and-deploy §3). Until fixed, operate through the admin API. |
| F15 | `infra/k8s/platform/30-minio-tenant.yaml` says public reads of `flowgate-assets` are for the prefixes `published/` and `uploads/`. The admin API writes `assets/<sha256>.<ext>`, `layouts/<id>/<version>.json` and `presets/…`. The chart has **no Ingress for the assets host**, although the Terraform tunnel routes that host to the ingress controller. | `services/admin-api/src/assets`, `layouts`; `ingress.yaml`; `tunnel.tf` | Layout JSON and images only reach visitors once the platform team exposes those prefixes. Check this in the pre-event run (mega-onsale §3). |
| F16 | CI builds images but **has no deploy job**, tags them `<git sha>` and `main` (not a version), and the chart default tag is `0.1.0`. Pushing needs the `REGISTRY_URL` secret and happens only on `main`. | `.github/workflows/ci.yml`, `values-prod.yaml` | Releases are a manual `helm upgrade` with an explicit tag (release-and-deploy §2). |
| F17 | **No writer exists for `room_stats_minute` or `queue_item_archive`** (doc 40 §2, doc 60 §5 "per-minute stats"). The admin `GET /rooms/:id/stats` only reads the table. | `grep` in `services/*/src` | The console's stats chart is empty today; use Prometheus and the live view. Nothing to back up or restore there yet. |
| F18 | Doc 40 §2 describes a `signing_key` table (public keys and status). It exists in the schema but **nothing reads or writes it**: the keyrings live only in env (`FLOWGATE_KEYS_*`). Doc 50 §3's rotation intervals (ticket 90 d, admission 30–90 d, PoW challenge daily) have no automation and no expiry in the code. | `packages/db/migrations/0001_init.sql`, `packages/protocol/src/node/keyring.ts` | Rotation is a manual, scheduled operation; the calendar is yours to keep. |
| F19 | Doc 40 §1.3 and doc 20 §3.3 describe `429 + Retry-After` smoothing once a room exceeds its Valkey primary's ceiling. In `services/front-api` I found only a per-ticket status limiter and the redeem bucket: **no per-room overload shedding**. | `services/front-api/src/app.ts`, `rateLimit.ts` | Capacity above the ceiling is not smoothed by the app; Cloudflare rate limits are the only brake. Size and rehearse accordingly. |

If you fix one of these, update this table and the runbook that points at it in the same change.
