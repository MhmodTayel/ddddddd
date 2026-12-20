# Runbook: Key and secret rotation

| | |
|---|---|
| **Purpose** | Rotate every FlowGate signing key, HMAC key, pepper, encryption key and third-party secret without breaking live tickets, connectors or visitors, and know which ones **cannot** be rotated safely today. |
| **Use when** | A scheduled rotation (doc 50 §3 intervals, `[ORG]` policy), a suspected leak, a person with access leaving, or a Vault/KEK incident. |
| **Prerequisites** | Vault write access to `flowgate/prod/<component>` `[UNVERIFIED]`; `kubectl`/`helm` access; the keygen tool; `$ADMIN`/`$TOKEN` with `integrations.write`/`integrations.publish` (`admin`); no active sale unless the section says otherwise. |
| **Who approves** | `[ORG]` security owner **and** the architect for anything marked "hazardous"; the IC if a room is live. Never rotate during a sale unless the cause is a compromise. |
| **Related** | doc 50 §3, `integration-guide.md` §10, [release-and-deploy](release-and-deploy.md), findings F9–F12 |

Markers as in the [index](README.md#how-to-read-the-markers).

## 1. What lives where

Corrected against the code (`services/*/src/config.ts`). The Vault table in `infra/README.md` §4 was corrected against the same code (review #96, was F8) and agrees with this one; if the two ever differ, `services/*/src/config.ts` wins. One Vault KV object per component at `flowgate/prod/<component>` (values `externalSecrets.vaultPathPrefix`); every property becomes an environment variable.

| Component | Secret properties the code reads | Source |
|---|---|---|
| `front-api` | `FLOWGATE_KEYS_TICKET`, `FLOWGATE_KEYS_ADMISSION`, `FLOWGATE_KEYS_STATE` (verify only, serves the JWKS), `FLOWGATE_KEYS_CHALLENGE`, `FLOWGATE_KEYS_SNAPSHOT` (verify), `FLOWGATE_ROOM_SECRET`, `FLOWGATE_HASH_PEPPER` (both 32 bytes base64url), `FRONT_INTEGRATION_KEYS`, `FRONT_TURNSTILE_SECRET`, `DATABASE_URL`, `FLOWGATE_REDIS_INSTANCES` and `FLOWGATE_REDIS_PASSWORD[_<NAME>]` (or `REDIS_URL` when no instances JSON) | `services/front-api/src/config.ts` |
| `flow-controller` | `FLOWGATE_KEYS_STATE` (**must contain the active signing key**), **`FLOWGATE_KEK`, `FLOWGATE_KEK_ID` (required at startup)**, `DATABASE_URL`, Redis instances and passwords | `services/flow-controller/src/config.ts` |
| `admin-api` | `FLOWGATE_KEYS_SNAPSHOT` (**active key signs**; mandatory when `NODE_ENV=production`), `DATABASE_URL`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, Redis instances and passwords. **No KEK**: the code does not read it. `ADMIN_DEV_TOKENS` must not exist in production | `services/admin-api/src/config.ts` |
| `migrate` | `DATABASE_URL` with DDL rights | `migrate-job.yaml` |
| `cloudflared` | `TUNNEL_TOKEN` | `values.yaml` |
| Cloudflare (Terraform, not Vault) | `CLOUDFLARE_API_TOKEN`, `TF_VAR_tunnel_secret` on the operator's machine/CI | `infra/cloudflare` |
| Connector (Tazkarti's site, **not in this chart**) | its own `integrationKeys` keyring, `pepper` (= `FLOWGATE_HASH_PEPPER`), the config read key | `integration-guide.md` §5 |

Keyring format for every `FLOWGATE_KEYS_<PURPOSE>`: JSON array `[{"kid","seed","status"}]`, `seed` = 32 bytes base64url, `status` one of `active`, `next`, `retired`. **Exactly one `active`**, which signs. **All statuses verify.** A `kid` may appear in only one keyring (the JWKS is one namespace). A bad value stops the service at start with a list of errors.

| Keyring | Signed by | Verified by | In the JWKS? |
|---|---|---|---|
| ticket | front-api | front-api | no |
| admission | front-api | connectors (JWKS, or `pinnedJwks`) | **yes** |
| state | flow-controller | the queue page in the visitor's browser (JWKS) | **yes** |
| challenge | front-api | front-api | no |
| snapshot | admin-api (integration configs, room snapshots) | front-api, connectors (JWKS) | **yes** |

JWKS: `GET /.well-known/flowgate-jwks.json`, `cache-control: public, max-age=3600`, cached by Cloudflare for 1 h (`infra/cloudflare`), re-read by connectors hourly. So **a key you add to a JWKS keyring is visible to everyone only after up to ~2 h** `[UNVERIFIED]` (1 h edge + 1 h connector, if they stack). Doc 50 says "published ≥ 24 h ahead"; use 24 h for planned admission rotations.

## 2. Mechanics common to every rotation (read this first)

**Nothing hot-reloads secrets [GAP F9].** The environment is read at process start. The chart's `checksum/config` pod annotation covers the **ConfigMap only**, and the ExternalSecret refresh interval is 1 h. So after a change in Vault:

1. Write the new value to Vault `[UNVERIFIED]` (`vault kv patch flowgate/prod/<component> FLOWGATE_KEYS_X=@file` or the UI; never paste a secret into a ticket, chat or shell history. Use files readable only by you and delete them).
2. Force the sync instead of waiting an hour `[UNVERIFIED]` (external-secrets annotation; check your operator version):
   ```sh
   kubectl -n flowgate annotate externalsecret <name> force-sync=$(date +%s) --overwrite
   kubectl -n flowgate get secret <secret-name> -o jsonpath='{.metadata.resourceVersion}{"\n"}'   # changed?
   ```
3. Roll the pods: `kubectl -n flowgate rollout restart deployment/flowgate-<component>`. Strategy is `maxUnavailable 0`, `maxSurge 25%`, so readiness gates the rollout. Watch it: `kubectl -n flowgate rollout status deployment/flowgate-<component>`. Pods reading a bad keyring **fail at start** (that is the safety net): the rollout stalls on the new pod while the old ones keep serving. If it stalls, `kubectl rollout undo` and fix the value.
4. **Do front-api, controller and admin-api in the order the section says.** Mixed versions are normal during the rollout; every overlap step below is designed to survive that.
5. Generate keys with the repository tool (output is JSON entries; no network):
   ```sh
   pnpm --filter @flowgate/protocol keygen <purpose> [kid]      # purpose: ticket|admission|state|challenge|snapshot
   ```
   Pick `kid`s that cannot repeat: include the purpose and a date, for example `adm-2026-12`. Never reuse a retired `kid`.

Freeze other deploys while a rotation is in progress ([release-and-deploy §4](release-and-deploy.md#4-freeze-windows)).

## 3. Admission keyring (connectors verify)

Risk: connectors that have not yet fetched the new key reject tokens signed with it (`token_rejected` events, visitors bounced). So **publish before you sign.**

1. Generate the new key as `next`; add it to `FLOWGATE_KEYS_ADMISSION` **keeping the old `active`**. Roll **front-api**. It now verifies and publishes the new key but still signs with the old one.
2. **Wait ≥ 24 h** (design rule) and at least 2 h (JWKS caches), then check the JWKS shows both: `curl -s https://<queue origin>/.well-known/flowgate-jwks.json | jq '.keys[].kid'`. Check also that connectors with `pinnedJwks` have the new key in their config (it needs a connector release) `[ORG]`.
3. Promote: new key `active`, old key `retired`. Roll **front-api**. New tokens carry the new `kid`.
4. Admission tokens are short-lived (`admissionTtlSec` of the room). After that time plus the JWKS cache (≥ 2 h in practice), remove the retired key and roll.
5. Verify: shadow or real connector logs without `token_rejected`; in the front-api, `flowgate_redeem_total{result="ok"}` keeps its rate across the switch; JWKS lists only the expected `kid`s.

Rollback: set the old key back to `active`, roll front-api. Possible until you removed it.

## 4. Ticket, challenge keyrings (front-api only; not in the JWKS)

**Ticket** (`FLOWGATE_KEYS_TICKET`): the ticket is the visitor's bearer proof of their place. Tickets outlive many deploys. Retiring a key **invalidates every ticket signed with it** (`INVALID_TICKET`, the visitor loses their place; and with F2 there is no rebuild).

1. Add the new key as `next`, keep the old `active`, roll front-api (every pod now **verifies** both).
2. Promote the new key to `active`, old to `retired`; roll. New tickets use the new key; old tickets still verify.
3. **Remove the retired key only when no room can still hold tickets signed with it**: every room that was queueing at step 2 has ended and its longest ticket validity has passed (`queueNumberValiditySec`, room config), `[ORG]` check with the business. Between sales is the right time.
4. Doc 50 target is 90 days.

**Challenge** (`FLOWGATE_KEYS_CHALLENGE`): proof-of-work challenges are stateless and short-lived. Add new as `active`, keep old as `retired` for one challenge lifetime (minutes), roll, remove next day. Visitors mid-challenge may need to restart one request.

Rollback for both: restore the previous JSON, roll front-api.

## 5. Integration keys (connector ↔ Front API HMAC) **[GAP F12]**

What actually happens **[REPO]**: the Front API checks each connector request's HMAC (±60 s window) against `FRONT_INTEGRATION_KEYS[<iid>]`, trying **all listed entries** (`active`, `next`, `retired` all verify). The connector signs with its keyring's `active` key and verifies its session cookies with all entries (`integration-guide.md` §5, §10).

**The `hmac_kid` field in the admin console is a label only.** It is stored but not used by the data plane, so step 1 of `integration-guide.md` §10 ("add the new key in FlowGate admin") does not distribute any key. The key material lives in two places you must update by hand: `FRONT_INTEGRATION_KEYS` in Vault (front-api) and the connector's own configuration at Tazkarti.

1. Generate a new 32-byte secret (`openssl rand -base64 32 | tr '+/' '-_' | tr -d '='`, base64url without padding `[UNVERIFIED]` format check against `integration-guide.md`) and a new `kid`.
2. **Front API first:** add it to `FRONT_INTEGRATION_KEYS["<iid>"]` next to the old one, roll front-api. It now accepts both.
3. **Connector:** add the new key as `next` to the connector's keyring, deploy **all** connector instances (all statuses verify cookies). Then promote it to `active`, old to `retired`, deploy again.
4. After the longest session validity (`sessionValidityMin` of the integration's rooms) remove the retired key from the connector, then from `FRONT_INTEGRATION_KEYS`; roll front-api.
5. Verify: connector requests keep succeeding (no `consume_failed_*` events, no 401 from the Front API); cookies from before the switch still verify.

Rollback: re-add the old key to both sides. You can undo any step until you removed the old key in step 4.

**Never share keys across integrations, and never put them in a browser** (integration guide §11).

### 5.1 Config read key

`POST $ADMIN/integrations/<iid>/read-key` (`integrations.write`). The response contains the new key **once**; only its sha256 is stored. **The old key stops working at once** (hard cutover), unlike the keyrings above.

1. Prepare the connector's deployment change first (new key in its secret store).
2. Call the endpoint, copy the key to the connector's secret store, deploy the connector.
3. Until that deploy finishes, config fetches fail with 401; connectors keep using the **cached** signed config (so behaviour does not change), but they cannot pick up a newly published one. Do this when no config change is pending.
4. Verify: the connector logs a successful config refresh; `GET /v1/integrations/<iid>/config` with the new key returns 200.

Rollback: there is none for the old key (the hash is gone). Call the endpoint again to get another new key.

### 5.2 Pepper (`FLOWGATE_HASH_PEPPER`) and `FLOWGATE_ROOM_SECRET`

- **Pepper** must be identical in the front-api and in **every connector** that checks identity hashes. Changing it makes identity-hash checks fail and re-queues identified visitors (`integration-guide.md` §10). **Only between events**, and deploy front-api and connectors together `[ORG]` coordinate. There is no overlap mechanism.
- **`FLOWGATE_ROOM_SECRET`** derives deterministic queue ids. Changing it changes the `qid` a given visitor would get, so existing tickets and new joins can disagree. **Only between events** and only after every room using it has ended `[UNVERIFIED]` for the exact effect; ask the architect.

## 6. State keyring (the queue page now follows a rotation; was F10, fixed in #97)

The controller signs each state document with the `active` state key. The queue page verifies it in the browser against the JWKS. Since #97 the page **refetches the JWKS once when a state document carries a `kid` it does not know**, at most once a minute (`apps/queue-page/src/client/http.ts`, `getState`) **[REPO]**. So a visitor who loaded the page before the new key was published recovers by itself, without a reload, as soon as the JWKS they can fetch contains the new key. What is left is the JWKS cache: `/.well-known/flowgate-jwks.json` is `max-age=3600` and cached by Cloudflare for an hour, so a refetch in the first hour after publishing the key can return the old document, and the page then retries one minute later.

1. Add the new key as `next`, keep the old `active`, in `FLOWGATE_KEYS_STATE` for **front-api (serves the JWKS) and flow-controller**. Roll both (§2). Check the JWKS served through Cloudflare lists the new `kid` (`curl -sS https://<queueHost>/.well-known/flowgate-jwks.json`). **Wait for the JWKS caches (≥ 2 h)** before step 2: the page's refetch only helps once the document it can reach holds the new key.
2. Promote the new key (`active`), old one `retired`, in the **controller** and roll it (it signs). During the rollout some replicas still sign with the old key; both are in the JWKS, so both verify. Prefer a quiet moment rather than the opening minutes of a sale.
3. Remove the retired key after the state-document lifetime (10 × `tickMs`, seconds) and one more JWKS cache period. A page that never saw the new key refetches on its first new-`kid` document, so there is no need to wait for old pages to disappear.

Cautions that remain:

- **Skipping step 1's wait is the failure mode.** If the controller signs with a key that the cached JWKS does not hold, every open page fails to verify state until the cache turns over (the page's refetch is limited to once a minute, and gets the stale document until the edge refreshes). What the page then shows is **[UNVERIFIED]**, and the room itself keeps running: the controller is unaffected.
- **Pages loaded from a build older than #97** have the old behaviour (JWKS imported once) and need a reload. How long such pages stay open, or cached, is not known **[UNVERIFIED]**.
- Native clients and other verifiers of `/state` are not covered by #97; check each before promoting.
- Nobody has rehearsed a state rotation against a queueing room in the real DC **[UNVERIFIED]**: do it on staging first, with the page open across the promotion.

If a state key leaks during a sale: this is an incident. The architect must decide. Promoting at once is now survivable for open pages (they refetch within about a minute if the JWKS edge copy is fresh), but the JWKS cache above still applies; purge the JWKS path in Cloudflare after publishing the `next` key and watch the pages. Broadcast a message ([incident-response §4.1](incident-response.md#41-message-to-visitors-broadcast)) asking visitors to reload if the page shows a problem.

Verify: `/live` `statePublished: true`; `GET /v1/rooms/<rid>/state` returns a document whose JWS header `kid` is the new key after promotion; the JWKS holds both until removal; an open queue page (staging) keeps updating across the promotion.

## 7. Snapshot keyring and integration configs

Signed by **admin-api**, verified by front-api and connectors. The signed integration config (`integration_config_version`) is stored and served **as-is**: a key change does not re-sign anything already stored.

1. Add the new key as `next` to `FLOWGATE_KEYS_SNAPSHOT` in **both admin-api and front-api**, keep the old `active`. Roll both. Wait for the JWKS caches.
2. Promote the new key `active` (old `retired`) in both. Roll admin-api first, then front-api.
3. **Re-publish every integration** (`POST $ADMIN/integrations/<iid>/publish`) so its stored config is signed with the new key. Old stored configs still verify while the old key is in the keyring.
4. Check that each integration's served config has the new `kid` in its JWS header.
5. Only then remove the old key. Removing it earlier makes every connector reject its stored config.

Doc 50 target: yearly or on compromise.

## 8. KEK and room secrets (`FLOWGATE_KEKS` + rekey)

A KEK encrypts each room's reveal key in `room_secret` (AES-256-GCM, AAD = room id, `kek_id` recorded in the row). Since F11 was fixed the controller holds a **keyring**: `FLOWGATE_KEKS` is a JSON array `[{"id":"kek-2026","key":"<base64url 32 bytes>","status":"retired"},{"id":"kek-2027","key":"...","status":"active"}]` with **exactly one `active`** entry. New secrets are encrypted under the active KEK; an existing row decrypts under whichever KEK its `kek_id` names. The legacy `FLOWGATE_KEK` + `FLOWGATE_KEK_ID` pair still works as a ring of one. An invalid ring fails fast at start with every problem listed. A row whose `kek_id` is not in the ring still stops that room from starting ([valkey-failover §6](valkey-failover.md#6-reveal-key-recovery-from-room_secret)).

Rotation, without stopping any room:

1. Generate the new key (32 random bytes, base64url) and an id that is new (1-64 chars `A-Za-z0-9_.-`). Store it in Vault next to the old one (`[ORG]` custodians keep an offline sealed copy of every KEK).
2. Set `FLOWGATE_KEKS` for the flow controller to the old KEK as `retired` and the new one as `active`. Roll the controller ([release-and-deploy](release-and-deploy.md)). Rooms keep running: old rows still decrypt.
3. Re-encrypt the rows. Run from a machine with `DATABASE_URL` and the same `FLOWGATE_KEKS` (the ring must contain every KEK still referenced plus the new active one):
   ```
   pnpm --filter @flowgate/db rekey -- --dry-run   # decrypts every candidate with its retired KEK, writes nothing
   pnpm --filter @flowgate/db rekey
   ```
   It prints `active=<id> total=<n> already-current=<n> rekeyed=<n> failed=<n>` and exits 1 if any row failed (an unknown `kek_id`, or a decryption failure). Each row is its own transaction (`FOR UPDATE`), so an interruption leaves rows either old or new, and a controller reading meanwhile succeeds either way. Re-running is safe.
4. Verify: `SELECT kek_id, count(*) FROM room_secret GROUP BY 1;` shows only the new id, and `GET $ADMIN/rooms/<rid>/live` still shows `statePublished: true` for active rooms.
5. Keep the retired KEK in the ring for as long as you might restore a PostgreSQL backup that predates step 3 (those rows are under the old KEK; run `rekey` again after such a restore). Remove it from `FLOWGATE_KEKS` only when the oldest restorable backup is newer than step 3. On a **compromised** KEK, do steps 1 to 4 immediately, then expire the older backups.

Do not hand-edit `room_secret`. **Reveal key per room**: never rotate it once pre-queue tickets exist (they hold `ke`, encrypted for it): this is about the room's reveal key, not the KEK, which `rekey` changes safely. Rooms that have ended need no key.

## 9. Turnstile secret

Stored in Vault as `FRONT_TURNSTILE_SECRET` (front-api); the widget is Terraform-managed (`infra/cloudflare`). Without the secret, CAPTCHA rooms deny everyone in production.

1. Rotate the secret in the Cloudflare dashboard or by re-creating the widget through Terraform `[UNVERIFIED]`: whether the old secret stays valid for an overlap period depends on Cloudflare; do not assume it does.
2. Write the new value to Vault, force-sync, roll front-api (§2).
3. If the **site key** changes (a re-created widget), the queue page's configured site key must change too: check where the page gets it before you start `[UNVERIFIED]`.
4. Verify: a test enqueue in a CAPTCHA room succeeds; `flowgate_enqueue_total{result="captcha_required"}` does not spike. Do it between events.

## 10. Other secrets (short)

| Secret | How | Notes |
|---|---|---|
| PostgreSQL app credentials (`DATABASE_URL`) | platform team changes the role password, you update Vault for front-api, controller, admin-api and `migrate`, roll all | Brief 5xx while old pods hold old connections `[UNVERIFIED]`. Not during a sale |
| Valkey password(s) | Platform changes it on the instance, update `FLOWGATE_REDIS_PASSWORD[_<NAME>]` in all three components, roll all | While the two sides disagree, the data plane fails **closed**. Plan a maintenance window; not during a sale |
| MinIO/S3 keys | Update `S3_*` for admin-api, roll | Layout/asset uploads fail while wrong |
| Cloudflare API token / tunnel secret | Terraform side; `TUNNEL_TOKEN` in Vault `cloudflared` | Tunnel drop = site unreachable: not during a sale |
| OIDC (admin login) | Not a FlowGate secret: issuer/audience are config, keys are the issuer's | Tazkarti SSO team |

## 11. Verification checklist (after any rotation)

- [ ] `kubectl -n flowgate rollout status` finished for every component you rolled; no pod restarts (`kubectl get pods`).
- [ ] `/readyz` 200 on front-api pods; controller `/healthz` shows `led` rooms; admin-api `/healthz` OK.
- [ ] JWKS lists the expected `kid`s: `curl -s <queue origin>/.well-known/flowgate-jwks.json | jq '.keys[].kid'`.
- [ ] `GET $ADMIN/rooms/<rid>/live`: `statePublished: true`, small `tickAgeMs` for each active room.
- [ ] A test visitor can join, wait and redeem in a staging or test room; the connector accepts the admission token.
- [ ] No `token_rejected` / `consume_failed_*` increases in connector events; `flowgate_fail_closed_total` flat.
- [ ] Old key removed **only after** its overlap window; the removal date and the next rotation date written in the change record `[ORG]`.

## 12. Not verified here

Every Vault, ExternalSecret and Cloudflare step; the real JWKS cache stacking; the connector-side keyring behaviour (read from `integration-guide.md` and `connector-auth.ts`, not from a running connector).
