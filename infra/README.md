# FlowGate infrastructure

Infrastructure as code for the on-prem Huawei DC (Kubernetes) with Cloudflare in front (ADR-0015, doc 60).
No real cluster was available when this was written: everything below was validated statically and on the local
Docker stack (see "Validation status").

```
infra/
  docker/                 Dockerfiles + nginx configs + build.sh
  docker-compose.yml      local stack (Valkey, PostgreSQL, RabbitMQ, SeaweedFS S3)
  docker-compose.app.yml  overlay: runs the built application images against that stack
  docker-compose.ha.yml   local HA Valkey: primary + replica + 3 Sentinels (failover tests, game-day drills)
  load/                   k6 load scripts + local results (see load/README.md)
  helm/flowgate/          the Helm chart (+ values-dev.yaml, values-prod.yaml)
  k8s/platform/           example manifests for the platform team (Valkey+Sentinel, CloudNativePG, MinIO, Vault store)
  cloudflare/             Terraform + README (cache rules, WAF rate limits, Tunnel, Turnstile)
../.github/workflows/     ci.yml, security.yml
../scripts/bundle.mjs     esbuild bundler used by every service's `build` script
```

## 1. Build

Every Node workspace has a `build` script: `node ../../scripts/bundle.mjs <entry> [--lua]`, esbuild → `dist/main.mjs`
(platform node, ESM, target node22, native modules such as `sharp` external, a `createRequire` / `__dirname` banner for
CJS dependencies). `@flowgate/redis-scripts` reads its Lua files at `new URL("../lua/…", import.meta.url)`, so `--lua`
copies them to `<package>/lua` next to the bundle's folder (git-ignored). `packages/db` bundles the migration runner to
`dist/migrate.mjs` and finds `migrations/` at `../migrations`.

```sh
pnpm install && pnpm -r --if-present build          # bundles + queue page
LOG_LEVEL=error pnpm --filter @flowgate/e2e bundle-smoke   # starts the bundles on the local stack: /readyz, /healthz
infra/docker/build.sh                                # all images, tag dev (TAG=1.2.3 REGISTRY=registry.tazkarti.local/flowgate)
```

| Image                                                                     | Dockerfile                       | Contents                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------- | -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `front-api`, `flow-controller`, `event-bridge`, `db-migrate`, `admin-api` | `docker/node-service.Dockerfile` | `node:22-bookworm-slim`, **only** `dist/main.mjs` + `lua/` (+ `migrations/`): no node_modules, no pnpm. User `10001`, `tini` (checksum-pinned static binary, amd64 and arm64), `HEALTHCHECK`, nothing writable (`readOnlyRootFilesystem`). `admin-api` gets `sharp` via `NATIVE_DEPS`. |
| `queue-page`, `admin`                                                     | `docker/static-nginx.Dockerfile` | `nginxinc/nginx-unprivileged` (uid 101, port 8080), fixed config, writable `/tmp` only, security headers and a strict CSP baked in                                                                                                                                                     |

Behind a proxy or private CA (common in a DC): `DOCKER_BUILD_EXTRA="--build-arg HTTPS_PROXY=… --secret id=ca,src=ca.crt"`.

**CSP.** Placeholders in `docker/nginx/*.headers.inc` are filled at build time from `API_ORIGIN`, `ASSETS_ORIGIN`,
`ADMIN_ORIGIN`. Queue page: `default-src 'self'; script-src 'self' https://challenges.cloudflare.com; …`. Turnstile
(`script-src`, `frame-src`, `connect-src` → `https://challenges.cloudflare.com`) is **always** allowed because a static
server cannot vary per room; the assets origin is added to `img-src` and `connect-src`; `frame-ancestors` allows the admin
origin (the layout builder previews the page in an iframe). Admin: no Turnstile, `frame-ancestors 'none'`,
`frame-src` = the queue page origin. `style-src 'unsafe-inline'` is required by the layout engine (`<style id="fg-theme">`,
html layouts) and is the same trade-off documented in `apps/queue-page/README.md`.

## 2. Run locally with Docker Compose

```sh
pnpm infra:up                                   # Valkey, PostgreSQL, RabbitMQ, SeaweedFS
infra/docker/build.sh
cp .env.example .env                            # fill the keys: pnpm --filter @flowgate/protocol keygen
docker compose -f infra/docker-compose.yml -f infra/docker-compose.app.yml --env-file .env up -d
# Front API :8080 (/readyz) · Controller :9100 (/healthz) · Queue page :8081
```

The overlay runs every container read-only, without capabilities, as the images ship.

### 2.1 Local HA topology, failover test and game-day drills

```sh
pnpm infra:ha:up          # primary :6390 (min-replicas-to-write 1), replica :6391, Sentinels :26390-26392, group "flowgate-ha"
FLOWGATE_TEST_SENTINEL=1 pnpm --filter @flowgate/redis-pool exec vitest run sentinel   # RedisPool failover test
pnpm --filter @flowgate/e2e drill:redis           # kill the primary under traffic (DRILL_FAULT=failover for SENTINEL FAILOVER)
pnpm --filter @flowgate/e2e drill:controller      # SIGKILL the leading controller of two (default stack only)
pnpm infra:ha:down
```

Host networking, so the addresses Sentinel announces (`127.0.0.1:<port>`) work from host processes. With only one replica
and `min-replicas-to-write 1`, a promoted primary refuses writes (`NOREPLICAS`, fail closed) until the old node is back:
the tests restart it. Services use `FLOWGATE_REDIS_INSTANCES='{"default":{"sentinels":[{"host":"127.0.0.1","port":26390},…],"name":"flowgate-ha"}}'`.
Drills print a PASS/FAIL table for: θ never decreases, no qid admitted twice, tickets eligible before the fault still
redeem, 503 only during the gap, recovery time. Load tests: `infra/load/README.md`.

## 3. Deploy with Helm

Prerequisites (platform team, `k8s/platform/`): namespaces, external-secrets + Vault store, Valkey + Sentinel, CloudNativePG,
MinIO, an internal ingress class for the queue and a **separate** internal one for the admin, node pool labels.

```sh
helm lint infra/helm/flowgate -f infra/helm/flowgate/values-prod.yaml
helm template flowgate infra/helm/flowgate -f infra/helm/flowgate/values-prod.yaml | kubeconform -strict …
helm upgrade --install flowgate infra/helm/flowgate -n flowgate -f infra/helm/flowgate/values-prod.yaml
```

What the chart creates: Deployments (+ ServiceAccount, Service, PodDisruptionBudget) for `front-api` (HPA on CPU, RPS
metric optional), `flow-controller` (3 replicas; leases decide, `CONTROLLER_ID` = pod name), `event-bridge` (2 replicas; RabbitMQ consumers + outbox relay), `admin-api`, `queue-page`,
`admin`; ConfigMaps from `values.*.env`; **ExternalSecrets** (one Vault object per component at
`<vaultPathPrefix>/<component>`, every property becomes an env var; no secret is in the chart); two Ingresses (queue:
`/v1` + `/.well-known` → front-api, `/` → queue page; admin: internal class only); NetworkPolicies (default deny, DNS,
front-api → Valkey + PostgreSQL only, event-bridge → RabbitMQ (`networkPolicy.rabbitmq`) + PostgreSQL + Valkey, admin-api → PostgreSQL + Valkey + S3, queue page and admin: no egress, nothing
from Cloudflare or the queue ingress reaches the admin); optional `cloudflared`; optional pre-scale CronJobs; and a
**pre-install/pre-upgrade migration Job** (`db-migrate` image, advisory-locked and idempotent) with its own hook ExternalSecret
(`<prefix>/migrate`, a DDL-capable `DATABASE_URL`).

Scheduling: `global.topologyKey` (D16 is open: any node label that identifies a rack / hall / power feed) is the
`topologySpreadConstraints` key for every workload, plus spreading across hosts; `global.dataPlane.nodeSelector` /
`tolerations` pin front-api and flow-controller to the dedicated pre-provisioned pool. Front API pods have **no CPU limit**
(CFS throttling on the hot path) and `scaleDown` is delayed by an hour.

### Queue page runtime config (#67)

One `queue-page` image serves every environment. At container start `docker/nginx/40-flowgate-runtime.sh` (nginx image
`/docker-entrypoint.d`) renders from env, into `/tmp/flowgate` (the only writable path): `config.json`
(`{"frontApiUrl","assetsBaseUrl"}`, served at `/config.json` with `Cache-Control: no-store`) and the CSP headers (`connect-src`
and `img-src` follow `FRONT_API_URL` / `ASSETS_BASE_URL`, `frame-ancestors` gets `ADMIN_ORIGIN`). The page reads `/config.json`
at boot and falls back to the `VITE_*` build values (dev servers). The Helm `queuePage.env` carries those three variables;
the `CSP_*` build args are only baked defaults. Verified: the image runs `--read-only --tmpfs /tmp` and returns different
`config.json` / CSP for different env.

### Monitoring

`monitoring.serviceMonitors.enabled` renders ServiceMonitors for the Front API (metrics port `frontApi.metricsPort` =
`FRONT_METRICS_PORT`, 9101, own container/Service port, NetworkPolicy allows only the monitoring namespace) and the controller
(`/metrics` on its port). `monitoring.prometheusRule.enabled` renders the alerts of doc 60 §5 / §5.1 (tick lag > 3 s, outflow off
target > 15 % for 2 min, enqueue p99 > 300 ms, fail-closed on an active room, Redis error rate > 1 %, Valkey memory > 70 % via the
Valkey exporter, plus no-leader, lease churn and checkpoint failures). `monitoring.dashboards.enabled` renders two Grafana
dashboards (`dashboards/operator.json` per room: θ, waiting, outflow target vs effective, enqueue/redeem results, fail-closed;
`dashboards/platform.json`: HTTP latency, Redis latency/errors/memory, tick lag, lease changes) as ConfigMaps labelled
`grafana_dashboard` for the Grafana sidecar. Validated: `helm lint`, `helm template | kubeconform -strict` against the CRD
catalog (the rules also pass `promtool check rules`).

### Pre-scaling a big on-sale (doc 60 §2)

`prescale.schedules` renders one CronJob per entry that patches the front-api HPA `minReplicas` (RBAC limited to that
HPA). A typical pair for T0 = 18:00: `30 17 D M *` → N replicas, `5 19 D M *` → baseline. N comes from the room's expected
peak (doc 20 §3.4). Pass it per event, e.g.
`helm upgrade … --set-json 'prescale.schedules=[{"name":"final-up","schedule":"30 17 28 12 *","minReplicas":24},{"name":"final-down","schedule":"5 19 28 12 *","minReplicas":6}]'`.
`helm upgrade` resets `minReplicas` to `frontApi.autoscaling.minReplicas`: **freeze deploys during an on-sale** (doc 60 §4a)
or tell GitOps to ignore `/spec/minReplicas`.

## 4. Required secrets (Vault KV, one object per component)

Path `<externalSecrets.vaultPathPrefix>/<component>` (`flowgate/prod/front-api`, …). Generate keys with
`pnpm --filter @flowgate/protocol keygen`; 32-byte secrets are base64url.

| Component         | Properties                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `front-api`       | `DATABASE_URL`, `FLOWGATE_KEYS_TICKET`, `FLOWGATE_KEYS_ADMISSION`, `FLOWGATE_KEYS_STATE` (verify only; serves the JWKS), `FLOWGATE_KEYS_CHALLENGE`, `FLOWGATE_KEYS_SNAPSHOT` (verify), `FLOWGATE_ROOM_SECRET`, `FLOWGATE_HASH_PEPPER`, `FRONT_INTEGRATION_KEYS`, `TAZKARTI_JWT_ISSUER` + `TAZKARTI_JWT_AUDIENCE` (non-secret env; required with `TAZKARTI_JWKS_URL`), `FRONT_CAPTCHA_FAIL_POLICY` (`closed`\|`open`), `FRONT_CAPTCHA_TIMEOUT_MS`, `FRONT_TURNSTILE_SECRET` (without it CAPTCHA rooms deny everyone in production), `PLAY_INTEGRITY_CREDENTIALS_JSON` (only when Android attestation is on) |
| `flow-controller` | `DATABASE_URL`, `FLOWGATE_KEYS_STATE` (must contain the active signing key), **`FLOWGATE_KEK` and `FLOWGATE_KEK_ID` (required at startup: they decrypt `room_secret`)**                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `event-bridge`    | `AMQP_URL` (credentials for vhost with exchanges `tazkarti`, `flowgate`, `flowgate.dlx`; needs configure/write/read), `DATABASE_URL`, `FLOWGATE_ROOM_SECRET` and `FLOWGATE_HASH_PEPPER` (**the same values as `front-api`**: it re-derives the qid of a completed order)                                                                                                                                                                                                                                                                                                                                   |
| `admin-api`       | `DATABASE_URL`, `FLOWGATE_KEYS_SNAPSHOT` (active key signs; mandatory with `NODE_ENV=production`), `FLOWGATE_HASH_PEPPER` (same value as `front-api`; mandatory with `NODE_ENV=production`: invite hashes), `FLOWGATE_KEYS_INVITE` (active key signs invite tokens; `front-api` verifies), `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`. No KEK (the code does not read one). `ADMIN_DEV_TOKENS` must never exist in production (`ADMIN_AUTH_MODE=oidc`).                                                                                                                                                    |
| `migrate`         | `DATABASE_URL` (a role that may run DDL)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `cloudflared`     | `TUNNEL_TOKEN` (from `terraform output -raw tunnel_token`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| platform          | Valkey password, PostgreSQL app credentials, MinIO root/config, PostgreSQL backup S3 credentials, registry pull secret                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

Checked against `services/*/src/config.ts` (review #96; runbook finding F8). Valkey passwords: add `FLOWGATE_REDIS_PASSWORD` (or `FLOWGATE_REDIS_PASSWORD_<NAME>` per instance, name upper-cased, `-` → `_`)
to the `front-api`, `flow-controller`, `event-bridge` and `admin-api` objects. The instance list itself (`redis.instances`, Sentinel hosts and
master group names) is non-secret and rendered as `FLOWGATE_REDIS_INSTANCES`; `REDIS_URL` in those objects is only the
fallback when it is unset.

Non-secret settings are in `values*.yaml` → `<component>.env` (public base URL, CORS origins, OIDC issuer, S3 endpoint,
`REDIS_WAIT_REPLICAS=1`, lease TTL, …).

## 5. CI / security

`.github/workflows/ci.yml`: Biome, typecheck + tests of every package with service containers (Valkey 8, PostgreSQL 17,
SeaweedFS and RabbitMQ as steps because service containers cannot take a command), production build, the queue-page
size gate (`node scripts/size.mjs --enforce`), the production-bundle start check, the e2e smoke, image builds (matrix; **push
only on `main` and only when `secrets.REGISTRY_URL` is set**, with `REGISTRY_USERNAME` / `REGISTRY_PASSWORD`), `helm
lint` + `helm template | kubeconform`, `terraform fmt/validate`, `actionlint`. Optional repository variables:
`API_ORIGIN`, `ASSETS_ORIGIN`, `ADMIN_ORIGIN`, `ADMIN_API_ORIGIN`. `admin-api` / `admin` images are skipped until those
workspaces exist.
`.github/workflows/security.yml`: weekly and on lockfile/Dockerfile changes: `pnpm audit --prod` (report only, artifact) and
Trivy (`aquasecurity/trivy-action@0.28.0`): SARIF report of fixable HIGH+CRITICAL, gate on fixable CRITICAL.

## 6. Go-live checklist (needs the real DC)

- [ ] **Spike 1:** Lua enqueue/redeem on one Valkey primary on the DC's Kubernetes nodes: p99 under load, pod-network latency; if it is not steady, use Valkey on VMs (ADR-0015 fallback).
- [ ] **Spike 2:** Cloudflare: `/state` path-only cache at 1 s, `stale-if-error`, plan features (D17), Tunnel vs allowlist + AOP; apply `infra/cloudflare/terraform` to a staging zone first.
- [ ] **Spike 4:** Sentinel failover under an enqueue burst: measured failover time, `WAIT 1`, checkpoint + `seq` margin recovery. Local rehearsal: `pnpm infra:ha:up` + `drill:redis` (section 2.1); the real run needs the DC.
- [ ] **Spike 5:** node headroom, DC uplink and ingress throughput at the enqueue burst; size `maxReplicas`, the data-plane pool (peak + 50 %, D18), and Front API CPU requests.
- [ ] **D16:** failure domains: how many, and the node label. Set `global.topologyKey` and the Valkey / CNPG / MinIO spread keys; with 2 domains place the third Sentinel / PostgreSQL witness elsewhere and set `topologySpreadPolicy: ScheduleAnyway`.
- [ ] D15 (DR site) is still open: the chart is single-site; PostgreSQL WAL archives in MinIO are the DR-ready piece.
- [ ] Vault: policies, the Kubernetes auth role `flowgate-external-secrets`, secret objects from section 4; plan the move from env-seed signing keys to Vault transit / HSM (D18).
- [ ] Rehearse: kill a Front API pod / controller / Valkey primary / a failure domain (game day); run the pre-scale CronJobs on staging; a cold-start burst (doc 60 §4a).
- [ ] Network policies: confirm CNI enforcement; narrow the egress CIDRs (Turnstile siteverify, JWKS, OIDC) or route them via the platform egress gateway.

## Validation status (what was actually run)

See the delivery report: bundles start against the local stack; all images build; compose overlay healthy; `helm lint`,
`helm template` and `kubeconform` (with the CRD catalog) pass for default, dev and prod values; `terraform fmt`/`validate`
pass against the real `cloudflare` 5.12.0 provider schema; `actionlint` passes. **Not run:** anything against a cluster,
Cloudflare or Vault.

## Known gaps in the application (for the architect, not worked around here)

1. ~~Sentinel support, room → instance routing, Front API `/metrics`~~ landed in wave 4 (`@flowgate/redis-pool`, `FLOWGATE_REDIS_INSTANCES`); the RPS-based HPA metric can now come from `flowgate_http_requests_total`.
2. ~~`/readyz` is a PING~~ superseded by review #82: readiness now means the room directory can answer; a failed or write-refusing instance fails its rooms closed per request instead of pulling pods out of service.
3. The Lua files are read from disk relative to the bundle (`../lua`); inlining them at build time would remove the copy step.
4. Signing keys are env seeds, not Vault transit.
