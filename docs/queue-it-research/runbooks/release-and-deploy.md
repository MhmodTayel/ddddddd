# Runbook: Release and deploy

| | |
|---|---|
| **Purpose** | Take a commit from `main` to the production cluster with the least risk to live rooms, and back out if it goes wrong. |
| **Use when** | Any production change: new images, a Helm values change, a database migration. |
| **Prerequisites** | `helm` 3, `kubectl` with access to the `flowgate` namespace, the registry, the production values file (`infra/helm/flowgate/values-prod.yaml` plus your overrides), a Vault that already holds the new secrets if the release adds any. All `[UNVERIFIED]`: there is no deploy automation in this repository. |
| **Who approves** | `[ORG]` release owner and the architect for any change to `packages/protocol/src/contract.ts`, Lua scripts, migrations or the data plane. The IC for anything during a freeze window (§4). |
| **Related** | [mega-onsale §4](mega-onsale.md#4-t-24h-pre-scaling-and-the-deploy-freeze), [key-rotation §2](key-rotation.md#2-mechanics-common-to-every-rotation-read-this-first), `infra/README.md` §1–§3 |

Markers as in the [index](README.md#how-to-read-the-markers).

## 1. What the pipeline does (and does not do) **[REPO]**

`.github/workflows/ci.yml`, on every push and pull request:

| Job | What it runs |
|---|---|
| `verify` | Biome lint, typecheck of every package, tests of every package (with Valkey 8 and PostgreSQL 17 service containers, SeaweedFS for S3, RabbitMQ), `pnpm -r --if-present build`, the queue-page size gate (`apps/queue-page/scripts/size.mjs --enforce`), `bundle-smoke` (the production bundles start: Front API `/readyz`, controller `/healthz`), and the e2e smoke test |
| `images` (matrix: front-api, flow-controller, db-migrate, queue-page, admin-api, admin) | `docker build` for each; **pushes only on a push to `main` when the `REGISTRY_URL` secret is set** (with `REGISTRY_USERNAME`/`REGISTRY_PASSWORD`). Tags: `<registry>/<image>:<git sha>` and `<registry>/<image>:main` |
| `helm` | `helm lint`, `helm template | kubeconform`, and the platform example manifests |
| `terraform` | `fmt` and `validate` for `infra/cloudflare/terraform` (no plan, no apply) |
| `actionlint` | workflow syntax |

`security.yml` runs weekly: `pnpm audit` (report only) and Trivy (**fails on fixable CRITICAL** findings).

**What is missing [GAP F16]:**

- **No deploy job.** Nothing in CI runs `helm upgrade` or touches the cluster. Production deploys are manual (below) or by a GitOps tool that this repository does not define `[ORG]`.
- **Image tags do not match the chart default.** CI produces `<sha>` and `main`; `values-prod.yaml` pins `global.imageTag: "0.1.0"`, a tag **nothing creates**. Never deploy `main` (it moves). Deploy a **sha** (or a digest) and set it explicitly (§2).
- **Origins are compiled into the static images.** `queue-page` and `admin` bake `VITE_*` and CSP origins at build time (CI uses the repository variables `API_ORIGIN`, `ASSETS_ORIGIN`, `ADMIN_ORIGIN`, `ADMIN_API_ORIGIN`, with the production-looking defaults in `ci.yml`). The image for an environment must be built with that environment's origins. **If those variables are wrong, the image is wrong, and a Helm change cannot fix it.**
- **Admin console image** (was F14, fixed in review #95): the image now receives `VITE_ADMIN_API` and `VITE_QUEUE_PAGE_ORIGIN`; keep the check in §3.

## 2. Helm upgrade with an explicit tag

### 2.1 Before you start

> **Release tags (F16, review #142).** Pushing a `vX.Y.Z` git tag makes CI build and push every image as `<registry>/<image>:X.Y.Z` (plus `:<sha>`). Prefer `--set global.imageTag=X.Y.Z` over a sha for production releases; a sha still works for hotfixes from `main`.

1. **Check the freeze calendar (§4).** No upgrade from T-24 h to T0+65 min of a mega on-sale, or while any room is `queue`, unless the IC approves.
2. The commit is green on `main` (all CI jobs), the images for **that sha** exist in the registry: `docker manifest inspect <registry>/front-api:<sha>` for each of the six images `[UNVERIFIED]`. (The `admin-api` and `admin` jobs build only if their directories exist; they do in this repository.)
3. Read the diff for **migrations** (`packages/db/migrations/*.sql`) and **secret changes** (new `FLOWGATE_*`/`FRONT_*`/`ADMIN_*` variables in `config.ts` of any service). A new secret must be in Vault **before** the pods roll or they will not start (§2.3).
4. Dry run:
   ```sh
   helm lint infra/helm/flowgate -f infra/helm/flowgate/values-prod.yaml --set global.imageTag=<sha>
   helm template flowgate infra/helm/flowgate -n flowgate -f infra/helm/flowgate/values-prod.yaml \
     --set global.imageTag=<sha> | kubeconform -strict -ignore-missing-schemas
   helm diff upgrade flowgate infra/helm/flowgate -n flowgate -f infra/helm/flowgate/values-prod.yaml --set global.imageTag=<sha>   # helm-diff plugin [UNVERIFIED]
   ```
5. Note the current release: `helm -n flowgate history flowgate` and `helm -n flowgate get values flowgate`. This is your rollback point.
6. Note the HPA state: `kubectl -n flowgate get hpa flowgate-front-api -o jsonpath='{.spec.minReplicas}{"\n"}'` (§4).

### 2.2 Upgrade

```sh
helm upgrade --install flowgate infra/helm/flowgate -n flowgate \
  -f infra/helm/flowgate/values-prod.yaml \
  --set global.imageTag=<sha> \
  --atomic --timeout 15m          # [UNVERIFIED] choose the timeout from your cluster's rollout speed
```

`global.imageTag` applies to every component, including the migration job. Do not use `--reuse-values` together with a new values file (it hides defaults added in the chart).

What happens, in order **[REPO]** (`templates/migrate-job.yaml`, `deployments.yaml`):

1. **Pre-upgrade hook: migration Job** (`db-migrate` image, `node dist/main.mjs`, own ExternalSecret `flowgate/prod/migrate` with a DDL-capable `DATABASE_URL`). It takes an advisory lock, applies each missing `packages/db/migrations/*.sql` **in one transaction**, and records it in `schema_migrations`. `backoffLimit: 2`, `activeDeadlineSeconds: 300`. If it fails, **the upgrade stops before any Deployment changes**.
2. Helm applies all changed Deployments together, so **they roll in parallel**; each rolls with `maxUnavailable: 0`, `maxSurge: 25%`. New pods must pass readiness (`/readyz` for front-api: it is 200 once the room directory has loaded, so it does not prove Valkey or PostgreSQL answer, review #82; `/healthz` for the others) before old pods leave. Startup probe allows 60 s.
3. PodDisruptionBudgets (`front-api` `minAvailable: 4` in prod, controllers `1`, admin-api `1`) protect against voluntary evictions, not against a rollout you started.
4. The HPA is **re-rendered**, so its `minReplicas` goes back to `frontApi.autoscaling.minReplicas` (6 in prod). See §4.

**Migration rules to review in the diff** (`packages/db/src/migrate.ts`):

- Forward-only. There is no down migration. `helm rollback` does **not** change the schema.
- During the rollout **old pods run against the new schema** (and, if the Job fails mid-way, nothing changed because it is one transaction). Therefore every migration must be **backward compatible with the previous release's code** (add columns/tables, do not drop or rename in the same release). Reviewers check this `[ORG]`; the repository has no automated check for it.
- A long migration holds locks. Time it on a copy of production data first `[ORG]`.

### 2.3 Secrets and ConfigMaps

- The `checksum/config` pod annotation covers **only the ConfigMap** (values `*.env`). A changed ConfigMap rolls the pods; a **changed secret does not** [GAP F9]. If the release needs a new or changed secret: write it to Vault, force-sync the ExternalSecret, and **then** run the upgrade (or `rollout restart`), following [key-rotation §2](key-rotation.md#2-mechanics-common-to-every-rotation-read-this-first). ExternalSecrets refresh every 1 h.
- New env var **without** the secret present: the new pods fail at startup with a config error and the rollout stalls, while old pods keep serving. That is the safe failure mode; fix Vault and the rollout continues (or `helm rollback`).

### 2.4 Verify (every upgrade)

| Check | Command / metric | Expect |
|---|---|---|
| Migration job | `kubectl -n flowgate get jobs -l app.kubernetes.io/component=migrate` (hook-succeeded jobs are deleted; look at `helm history` status and `kubectl logs` while it runs) | succeeded; `SELECT max(version), count(*) FROM schema_migrations;` increased as expected |
| Rollout complete | `kubectl -n flowgate rollout status deployment/flowgate-{front-api,flow-controller,admin-api,queue-page,admin}` | all complete |
| Image tags | `kubectl -n flowgate get pods -o jsonpath='{range .items[*]}{.metadata.name}{" "}{.spec.containers[0].image}{"\n"}{end}'` | every pod on `<sha>` |
| Front API ready | `kubectl -n flowgate get pods -l app.kubernetes.io/component=front-api`; `/readyz` | all Ready |
| Controllers lead | `/healthz` `led` lists; `GET $ADMIN/rooms/<rid>/live` for each active room | `controller` set, small `tickAgeMs`, `statePublished: true` |
| Data plane healthy | `flowgate_fail_closed_total` flat; `flowgate_http_requests_total{status=~"5.."}` flat; enqueue p99 < 300 ms | yes, for 15 min |
| Leader handover | `flowgate_controller_lease_changes_total{rid}` rose by about the number of controller pods restarted, then stays flat | yes |
| HPA | `kubectl get hpa flowgate-front-api` | `minReplicas` is what you intend (§4) |
| Admin console | §3 | no "Mock data" chip |

Each controller Deployment rolls one pod at a time (surge 25% of 3 rounds to 1). Each restart of a **leading** controller hands the room over in about the lease TTL (3 s); a state document outlives that gap in the normal case ([controller-incident §1](controller-incident.md#1-how-the-controller-works-what-you-need-to-know-to-debug-it-repo)). `[UNVERIFIED]` under real load: rehearse in staging before the first production release during a busy period.

## 3. Verify that the admin console talks to the real API

Fixed in review #95 (was F14): `infra/docker/static-nginx.Dockerfile` now takes the build args `VITE_ADMIN_API` and `VITE_QUEUE_PAGE_ORIGIN` and passes them to the Vite build, `infra/docker/build.sh` sets them from `ADMIN_API_ORIGIN` and `API_ORIGIN`, and the `admin` job in `.github/workflows/ci.yml` passes them from the repository variables `ADMIN_API_ORIGIN` and `API_ORIGIN` **[REPO]**. The app reads `VITE_ADMIN_API` (`apps/admin/src/client/index.ts`) and falls back to **mock data** (a fake in-memory client) when it is empty. So a console built with the current files should talk to the real API, **if the variables are set for the environment**. I have **not** built or opened the image: keep the check below as a sanity check after every release that includes the `admin` image.

1. Open the console as an admin. **A yellow "Mock data" chip in the top bar means mock mode** ([REPO] `Shell.tsx`, string `common.mock`). If it is there, **stop**: edits you make are not saved anywhere, and the image was built without `VITE_ADMIN_API` (check the repository variable `ADMIN_API_ORIGIN` / the `--build-arg`).
2. In the browser developer tools, Network tab: a real session makes requests to the admin API origin (`/admin/v1/rooms`, …). A mock session makes none.
3. Confirm the login screen asks for a real token/SSO (when not in mock mode the app shows a login if no token is stored).
4. Check where the browser sends API calls. The chart's admin ingress serves **`/admin/v1` on `ingress.adminHost`** (default `flowgate-admin.tazkarti.internal`, the same host as the console) **[REPO]** (`templates/ingress.yaml`). The build default for `ADMIN_API_ORIGIN` (`build.sh` and `ci.yml`) is a **different** host, `https://flowgate-admin-api.tazkarti.internal`, which has no Ingress rule in the chart. Set `ADMIN_API_ORIGIN` for the environment to the origin that really reaches admin-api (normally `https://<adminHost>`) `[UNVERIFIED]`, and confirm with the platform team that CORS (`ADMIN_CORS_ORIGINS`) and the CSP `connect-src` (`CSP_API_ORIGIN`) match.

If the console is in mock mode and cannot be rebuilt in time, operators can use the admin API directly with `curl`, using the calls in these runbooks.

## 4. Freeze windows

- **Mega on-sale**: freeze from **T-24 h to T0 + 65 min** ([mega-onsale §4](mega-onsale.md#4-t-24h-pre-scaling-and-the-deploy-freeze)). Reason (`infra/README.md`): `helm upgrade` resets the HPA `minReplicas` to the baseline, which would undo the pre-scale mid-event. Both runbooks agree.
- **Any room in `queue` or `pre`**: no data-plane release (`front-api`, `flow-controller`) without IC approval. `queue-page`/`admin` static images and admin-api are lower risk but still need on-call approval.
- **Key rotations and Redis/Postgres changes** are also changes; they follow the same freezes.
- **Emergency fix during a freeze**: IC approves; after the upgrade **immediately re-patch** the HPA (below) and re-check the prescale CronJobs still exist (`kubectl -n flowgate get cronjob`).
  ```sh
  kubectl -n flowgate patch hpa flowgate-front-api --type merge -p '{"spec":{"minReplicas":<N>}}'
  ```
- A GitOps controller can be told to ignore `/spec/minReplicas` on that HPA instead `[ORG]`; the chart does not do it.
- Calendar: a shared calendar of sales and freezes owned by `[ORG]`; this repository has none.

## 5. Rollback

### 5.1 Decide

| Situation | Action |
|---|---|
| Rollout stalls (new pods not Ready), nothing changed for visitors | `helm upgrade --atomic` rolled back automatically, or `kubectl rollout undo deployment/<name>` |
| Release is live and wrong | `helm rollback` (below) |
| The migration job failed | nothing changed (one transaction, hook before the rollout). Fix, re-run the upgrade |
| The migration succeeded and the new code is bad | roll back the **code**; the schema stays. Safe only if the migrations were backward compatible (§2.2). If they were not, stop and call the architect: do not roll back blindly |
| A bad **values/ConfigMap** change | `helm rollback` restores values too |
| A bad **secret** | restore the old value in Vault, force-sync, `rollout restart` ([key-rotation §2](key-rotation.md#2-mechanics-common-to-every-rotation-read-this-first)). `helm rollback` does **not** revert secrets [GAP F9] |

### 5.2 Steps

```sh
helm -n flowgate history flowgate                       # find the last good REVISION
helm -n flowgate rollback flowgate <REVISION> --wait --timeout 15m
```

1. **Hooks on rollback.** The migration Job's hook annotations are `pre-install,pre-upgrade` only, so **the migration Job is not re-run** on rollback (`[UNVERIFIED]`: confirm in a staging rollback). That matches the intent (schema stays forward).
2. **Re-patch the HPA** `minReplicas` if a sale is near (§4).
3. Verify with §2.4. In particular, controllers: the old image must tolerate the new schema and the new Redis state. Check `/live` for every active room.
4. Record the incident and the reason in the change record `[ORG]`.

### 5.3 What a rollback cannot undo

- Schema changes (forward-only).
- Redis state changes made by the new code (Lua scripts are loaded by each process from its own image; **a mixed fleet during a rollout runs two script versions against the same keys**: any change to a Lua script or a Redis key shape needs the architect to confirm it is compatible both ways) `[UNVERIFIED]`: there is no automated test for mixed-version operation.
- Layout or room publishes made with the new admin-api (they are data, but check them).

## 6. Canary and progressive delivery

**The repository has no canary mechanism**: no Argo Rollouts, no Flagger, no second Deployment, no traffic splitting. The only built-in safety is the rolling update with readiness gates and `maxUnavailable: 0`. Options, none of them implemented here `[UNVERIFIED]`:

1. **Staged by component**, in this order, each followed by 15 minutes of §2.4: `admin-api` and `admin` → `queue-page` → `flow-controller` (one pod at a time by default) → `front-api`. Do it with `kubectl set image` or one `helm upgrade` per component `[ORG]`; a single `helm upgrade` rolls them in parallel.
2. **Staging environment** with the same chart and a load test (doc 60 §6) before the production upgrade.
3. **Shadow-mode connector** (`FLOWGATE_CONNECTOR_MODE=shadow`) for a new **integration**; it does not canary a FlowGate release ([mega-onsale §5](mega-onsale.md#5-shadow-mode-rehearsal)).
4. Ask the platform team for a mesh/ingress weighted rollout if canarying `front-api` is required `[ORG]`.

## 7. Release checklist

- [ ] CI green on the sha; images for that sha exist for all six components; the `REGISTRY_URL` and origin variables are correct for production.
- [ ] No freeze window active; no room in `queue`/`pre` (or the IC approved).
- [ ] Migration diff reviewed for backward compatibility; staging run done.
- [ ] New or changed secrets already in Vault and synced; keyring changes follow [key-rotation](key-rotation.md).
- [ ] `helm lint`, `helm template | kubeconform` and a diff done; previous revision noted; HPA `minReplicas` noted.
- [ ] Upgrade run with an explicit `--set global.imageTag=<sha>`.
- [ ] §2.4 verification table passed; §3 admin check done if the admin image changed.
- [ ] HPA `minReplicas` is what you intend; prescale CronJobs present.
- [ ] Change record with the revision numbers and the rollback command.
