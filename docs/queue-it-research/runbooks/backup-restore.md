# Runbook: Backups and restores (PostgreSQL, MinIO, Valkey)

| | |
|---|---|
| **Purpose** | Say exactly what is backed up, what is not, what can be lost and what that costs visitors, and how to restore PostgreSQL and the asset bucket. |
| **Use when** | Checking backup health; planning a restore test; PostgreSQL data loss or corruption; MinIO loss; deciding whether a lost Valkey matters. |
| **Prerequisites** | `kubectl` access to the `postgres` and `minio` namespaces `[UNVERIFIED]`; the CloudNativePG (CNPG) operator and `kubectl cnpg` plugin `[UNVERIFIED]`; platform team contact `[ORG]`. |
| **Who approves** | A PostgreSQL recovery replaces the system of record: `[ORG]` database owner **and** the architect **and** the IC. Backup checks: on-call. |
| **Related** | [valkey-failover](valkey-failover.md), `infra/k8s/platform/20-cnpg-cluster.yaml`, `30-minio-tenant.yaml`, doc 60 §1.2, doc 70 D15 |

Markers as in the [index](README.md#how-to-read-the-markers). **No restore in this runbook has ever been run.** The repository holds example manifests for the platform team; the real cluster may differ.

## 1. What is stored where

| Data | Store | Durable? | Backed up by |
|---|---|---|---|
| Rooms, room config versions, integrations and their signed config versions, layouts and versions, access rules, invite lists, tenants, assets metadata, **audit log** | PostgreSQL | yes (3 instances, 1 sync standby) | CNPG base backup + WAL archive |
| **Room reveal keys** (`room_secret`, encrypted under a KEK from `FLOWGATE_KEKS`) | PostgreSQL | yes | same. **Useless without the KEK** ([key-rotation §8](key-rotation.md#8-kek-and-room-secrets-flowgate_keks--rekey)); the KEK is in Vault, not in this backup |
| Controller checkpoints (`room_checkpoint_latest`, `room_checkpoint` history, 1 s) | PostgreSQL | yes | same |
| Fencing epoch (`controller_epoch_seq`) | PostgreSQL sequence | yes | same (see §5 warning) |
| Visitor outcomes (`queue_item_outcome`: redeemed/cancelled/completed/blocked) | PostgreSQL via the Front API outbox | **best effort** (see below) | same |
| `room_stats_minute`, `queue_item_archive`, `abuse_minute` | PostgreSQL | written by the flow controller (F17 fixed): `room_stats_minute` per closed minute, `queue_item_archive` once per ended room | same |
| Live queue: items, θ, FIFO counter, cohort set, state document, lease, commands, PoW/jti marks | **Valkey only** (primary + 1 replica, async) | **no**, apart from the checkpoint | **not backed up**. Valkey persistence settings are the platform team's `[UNVERIFIED]` |
| Layout JSON and uploaded images (`layouts/…`, `assets/…`, `presets/…`) | MinIO bucket `flowgate-assets` | single tenant, **no versioning or replication in the example manifest** | **not in the PostgreSQL backup** |
| PostgreSQL backups and WAL | MinIO bucket `flowgate-pg-backups` | same MinIO tenant, **same data centre** as the database | n/a |
| Secrets and keys | Vault | per platform | per platform `[ORG]` |

**The outbox can lose outcome rows.** `Outbox` is an in-memory batch flushed every 250 ms with a bounded buffer (50 000 rows); when the buffer is full new rows are dropped and counted. A Front API pod killed between flushes loses its batch. The outcomes table is therefore for statistics and audit, **not** the source of truth for who got in.

## 2. What can be lost, and what that means

| Loss | Consequence | Safe? |
|---|---|---|
| **A Valkey instance (primary and replica)** | The controller restores room config, θ, counters, and the reveal key from PostgreSQL; a room that was live comes back **paused** (one checkpointed in `idle`/`pre`/`dormant` comes back in that phase, review #94). The visitor items are gone, but a visitor who holds a ticket has the item **rebuilt when they redeem** (review #81). Visitors whose enqueue was never acknowledged to them are lost, a cancelled-then-lost item comes back, and visitors already eligible may see `ELIGIBILITY_EXPIRED` until θ advances ([valkey-failover §5.2](valkey-failover.md#52-what-is-lost-and-what-comes-back-repo)). | **Mostly for visitors' places** (not run in the real DC). Safe for fairness (no early admissions, θ never lowered). See [valkey-failover §5](valkey-failover.md#5-a-rooms-redis-data-is-gone-restore-from-postgresql) |
| Up to ~1 s of θ/counters | Checkpoints are written every second | yes |
| Last replication-lag seconds of visitor writes at a failover | Those visitors rejoin | accepted by design (ADR-0003) |
| Stats rows | Rewritten by the controller for rooms still running; an ended room's archive is not re-created | Back them up with the rest of PostgreSQL |
| PostgreSQL, **last seconds** (primary loss with sync standby) | `synchronous: any 1, dataDurability: required` means a commit waits for a standby; so a primary loss should lose no acknowledged commit `[UNVERIFIED]` | yes, by configuration |
| PostgreSQL, **whole cluster and its backups** (DC loss) | Rooms, layouts, config, keys' ciphertext, audit are gone. Single site (D15), no warm standby. | **No.** See §6 |
| MinIO `flowgate-assets` | Layouts and images 404; queue pages that reference them degrade; pages in `html` mode lose their images. Config in PostgreSQL still lists them | recoverable only by re-uploading/re-publishing (§7) |

Docs 40 §1.4, 60 §1.2 and 70 (risk "Single site") say tickets let visitors "keep their place after recovery". Since review #81 the code does this for a visitor who holds an unexpired ticket (`redeem.lua` rebuilds the item). It cannot help a visitor who never received their ticket, and it has not been exercised against a real Valkey loss **[UNVERIFIED]**: tell the business "visitors with a ticket should keep their place", not "nobody loses a place".

## 3. PostgreSQL backup status

### 3.1 What the example manifest configures **[REPO]** (`20-cnpg-cluster.yaml`)

- Cluster `flowgate-pg` in namespace `postgres`, 3 instances, PostgreSQL 17 image, quorum synchronous replication (`any 1`).
- Continuous WAL archiving and base backups to `s3://flowgate-pg-backups/` on the in-cluster MinIO (`flowgate-hl.minio.svc.cluster.local:9000`), `retentionPolicy: 14d`, WAL gzip.
- `ScheduledBackup flowgate-pg-daily`: `0 0 2 * * *` (six fields: **02:00 daily**, controller time zone `[UNVERIFIED]`), `method: barmanObjectStore`.
- Credentials from the Secret `flowgate-pg-backup-s3` (from Vault via ExternalSecret).
- That implies a recovery point of the **last archived WAL** (seconds to a minute, depending on WAL switch frequency `[UNVERIFIED]`) and a recovery window of 14 days.

### 3.2 Check it (weekly, and before every big sale) **[UNVERIFIED]**

```sh
kubectl -n postgres get cluster flowgate-pg                 # status "Cluster in healthy state", 3/3 ready
kubectl -n postgres get backup --sort-by=.metadata.creationTimestamp | tail -5   # PHASE completed, daily
kubectl cnpg status flowgate-pg -n postgres                 # "Continuous Backup status", first/last recoverability point, WAL archiving OK
```

Pass criteria `[ORG]` to confirm: a completed backup < 26 h old; WAL archiving not failing; last recoverability point inside the window; free space in the MinIO `flowgate-pg-backups` bucket and on `walStorage` (30 Gi) is not shrinking toward zero.

### 3.3 Weaknesses to raise with the platform team

1. **Backups share a MinIO tenant and the data centre with the assets and the database.** A tenant or DC loss takes the backups too. D15 accepts this for v1, but name an owner for an off-site copy `[ORG]`.
2. The example is "TODO(platform)" on storage classes and mirrors; the real values differ.
3. The `flowgate-assets` bucket has **no versioning or replication** in `30-minio-tenant.yaml`.
4. Check the MinIO public-read rule covers the prefixes the admin writes (`assets/`, `layouts/`, `presets/`; the platform file now names them, F15) and that the assets host Ingress (`ingress.assets`) and the anonymous GetObject-only policy (`infra/k8s/platform/31-minio-assets-policy.json`) are in place.
5. A restore has **never been rehearsed**. Do §4 on a scratch namespace before you rely on it.

## 4. Restore rehearsal (do this before you need it) **[UNVERIFIED]**

Goal: a recovered copy of the database in a **separate** namespace, checked, then discarded. Never recover into the production cluster name.

1. Write a CNPG `Cluster` with `bootstrap.recovery` pointing at the same `externalClusters` object store (`barmanObjectStore` with `destinationPath: s3://flowgate-pg-backups/`, `serverName: flowgate-pg`). Use the CNPG documentation for your installed version; the exact fields differ by version (the example notes a move to the Barman Cloud plugin from 1.26) and **the repository contains no recovery manifest**.
2. Optionally set a `recoveryTarget.targetTime` to test point-in-time recovery.
3. When the cluster is `Ready`, check with the **checks in §5.3** (against the copy, with a read-only role).
4. Record: elapsed time to a usable database (this is your RTO), the age of the newest data (RPO), and what you had to ask people for. Write them here.
5. Delete the scratch cluster.

## 5. Restore PostgreSQL after real data loss **[UNVERIFIED]**

### 5.1 Decide

- Primary lost, standbys healthy: CNPG promotes a standby by itself; no restore. Check §3.2.
- All instances lost or data corrupted: recover from backup (below). **Stop all writers first.**
- Wrong data written (a bad admin action): prefer fixing forward from the audit log (`GET /audit`); a point-in-time recovery loses everything after the target time.

### 5.2 Steps

1. IC declares an incident ([incident-response](incident-response.md)). For every live room consider `pause` first; it needs the controller and PostgreSQL, so it may not be possible. Rooms that cannot reach PostgreSQL fail on admin operations only: the **Front API data plane keeps serving from Redis and the in-memory room map** until the directory is needed again (`/readyz` does not ping PostgreSQL since review #82, so running pods stay in rotation; a pod that **starts** while PostgreSQL is down cannot load the room directory and stays NotReady, so do not restart front-api during the recovery).
2. Scale down writers: `kubectl -n flowgate scale deployment flowgate-admin-api flowgate-flow-controller --replicas=0` (and consider front-api: its outbox writes outcomes). Record the original replica counts first; the HPA owns front-api's count, so for front-api patch the HPA instead.
3. Recover the cluster from the object store (CNPG `bootstrap.recovery`, new `Cluster` object, same service name or repoint `DATABASE_URL` in Vault for the four components and roll [GAP F9]).
4. Run §5.3.
5. Re-run the migration job path: `schema_migrations` is restored with the data; the `pre-upgrade` hook runs again on the next `helm upgrade` and applies only the missing migrations.
6. Scale writers back; check [controller-incident §6](controller-incident.md#6-verification-after-any-fix).

### 5.3 Checks after a recovery

- `SELECT max(version) FROM schema_migrations;` equals the number of files in `packages/db/migrations/` of the **deployed** release (0001–0006 in this repo at the time of writing: **re-count**).
- `SELECT id, status, revision FROM room WHERE status='published';` matches what the business expects; each has a `room_config_version` row.
- `SELECT room_id, phase, theta, at FROM room_checkpoint_latest;`: the newest `at` is the last second before the incident; for rooms that were live, remember the checkpoint may be **older than Redis** if Valkey survived. **The controller never lowers Redis θ** (`restore.lua` takes the maximum), so an older checkpoint is harmless to a surviving Redis.
- **Fencing epoch.** The controller takes lease epochs from `controller_epoch_seq`. A sequence restored to an older value can hand out epochs **lower** than ones already written into surviving Redis state or leases. This is my reading of ADR-0009 and the code; I have not tested what happens `[UNVERIFIED]`. **Before restarting the controllers, compare:** `SELECT last_value FROM controller_epoch_seq;` against `SELECT max(epoch) FROM room_checkpoint;` and against `HGET flowgate:{<rid>}:state epoch` in Valkey, and if the sequence is lower, raise it (`SELECT setval('controller_epoch_seq', <higher value>);`) after the architect agrees.
- `SELECT count(*) FROM room_secret;` equals the number of rooms that had pre-queue tickets, and the controller starts them without `kek_id` errors.
- Layouts: `SELECT id, published_version FROM layout;` and that the files exist in MinIO (§7).

## 6. Data-centre loss (single site, D15)

FlowGate v1 is single-site and "DR-ready" only: checkpoints, signed tickets and the restore procedure exist, a warm standby does not (doc 70 D15). If the whole DC is lost:

- Cloudflare keeps serving cached state for up to 30 s (`stale-if-error`) and then a static page `[UNVERIFIED]` (the "high demand" page and its Cloudflare configuration are not in `infra/cloudflare` as far as I read: **check before promising it**).
- There is **no replica of PostgreSQL, backups or MinIO outside the DC** in this repository. Recovery needs a new environment: Kubernetes, Valkey, PostgreSQL restored from whatever off-site copy exists `[ORG]`, MinIO assets, **Vault with the same secrets and KEK**, then `helm install`. Time: unknown, never measured.
- Visitors' places in Valkey are lost with it; visitors holding a ticket are rebuilt when they redeem once the room is restored and resumed (review #81, [valkey-failover §5.2](valkey-failover.md#52-what-is-lost-and-what-comes-back-repo)). Tickets are signed with keys from Vault, so the same keyrings are needed.

Action for the business `[ORG]`: decide whether an off-site copy of `flowgate-pg-backups`, of `flowgate-assets` and of the Vault secrets is required before the first large sale, and who owns it.

## 7. MinIO assets

- Check: `mc ls <alias>/flowgate-assets/layouts | head` and `.../assets | head` `[UNVERIFIED]` (MinIO client).
- Layout documents `layouts/{layoutId}/{version}.json` are **regenerable**: the full `LayoutDoc` is also stored in PostgreSQL (`layout_version.doc`). Publishing, or the console's rollback to a version, writes a **new version number** (rollback copies the old document into version N+1 without re-approval, and repoints every published room that uses the layout to the new `layoutRef`) **[REPO]** (`layouts.service.ts`). So after a bucket loss, for each layout used by a published room, roll back to its current good version: that re-creates the object and repoints the rooms. The old object keys stay missing; nothing should reference them after the repoint, but check `layoutRef` in `/state`.
- Images `assets/<sha256>.<ext>` are **not** in PostgreSQL (only metadata in `asset`). If the bucket is lost, images must be re-uploaded from the original files kept by the design team `[ORG]`; the file name is its content hash, so re-uploading the same original produces the same name only if the re-encoded output is identical `[UNVERIFIED]`; otherwise layouts that reference the old URLs need editing and re-publishing.
- Recommendation: enable versioning/replication on the bucket (platform decision) and keep source files for every published theme `[ORG]`.

## 8. What to record every time

Date, who, what was restored, to which point in time, elapsed time, the checks in §5.3, anything surprising. Put real numbers into doc 60 §1.2 and replace the `[UNVERIFIED]` markers above with the verification date.
