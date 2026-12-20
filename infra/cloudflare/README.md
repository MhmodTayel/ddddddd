# Cloudflare as code (D3, D17, ADR-0015, ADR-0006)

Terraform in `terraform/` (provider `cloudflare/cloudflare` pinned to `~> 5.12.0`) manages, for the `tazkarti.com` zone:

| File                | What                                                                                                                                                                                              |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tunnel.tf`         | A **Cloudflare Tunnel** (remotely managed) to the in-cluster ingress, the proxied DNS records for `queue.` and `assets.queue.`, and the tunnel token output for the Helm `cloudflared` Deployment |
| `cache.tf`          | **Cache rules** (below)                                                                                                                                                                           |
| `ratelimit.tf`      | **WAF rate-limit rules** for `challenge`, `enqueue`, `redeem`, `integration-config`                                                                                                               |
| `turnstile.tf`      | The **Turnstile** widget (site key → room captcha config; secret → Vault)                                                                                                                         |
| `edge_connector.tf` | Optional **edge connector Worker** + routes on the protected zone (disabled by default; see below)                                                                                                |

## Cache rules (doc 40 §3.4)

| Path (host `queue.tazkarti.com`)                                                            | Rule                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/rooms/{rid}/state`                                                                 | cache, **key = path only** (every query parameter excluded), **edge TTL 1 s**, serve stale while revalidating. `stale-if-error=30` and `stale-while-revalidate=2` come from the origin's `Cache-Control` (the rule has no field for them; Cloudflare honours the origin directives). Unknown rooms are negatively cached 30 s by the origin's 404 headers |
| `GET /v1/rooms/{rid}/info`                                                                  | cache 60 s, path only                                                                                                                                                                                                                                                                                                                                     |
| `/.well-known/flowgate-jwks.json`                                                           | cache 1 h                                                                                                                                                                                                                                                                                                                                                 |
| `/assets/*`, `/presets/*`                                                                   | edge and browser TTL 1 year (hashed build output, immutable)                                                                                                                                                                                                                                                                                              |
| everything else that is not `/v1` (the HTML shell)                                          | **not cached**: a new deploy is live immediately                                                                                                                                                                                                                                                                                                          |
| `challenge`, `enqueue`, `redeem`, `try-pass`, `tickets/*`, `admissions/*`, `integrations/*` | **never cached**                                                                                                                                                                                                                                                                                                                                          |
| `assets.queue.tazkarti.com` GET                                                             | 1 day edge; layouts are versioned (`id@version`) and uploads content-addressed, the origin sets the browser TTL                                                                                                                                                                                                                                           |

## Rate limits

Per client IP (`ip.src`) on `POST` challenge / enqueue / redeem, default 10 / 5 / 10 requests per 10 s with a 10 s block
(`429 application/problem+json`, `RATE_LIMITED`). `GET /v1/integrations/*/config` gets the same style of rule
(default 10 per 10 s per IP, review H12). They are deliberately loose: the application has its own per-IP-prefix
and per-qid limits. Tune them from the load test (doc 60 §6). `var.rate_limits` is the knob. **Which `period`,
`mitigation_timeout` and characteristics are allowed depends on the Cloudflare plan (D17).**

## Open items (D17 / spike 2)

- **Plan:** confirm the plan allows a **1 s edge TTL** override and the rate-limit periods above (Enterprise per D17;
  the Terraform will fail at apply on a plan that does not allow a setting: that is the signal). Also decide Tiered Cache
  and Cache Reserve (not configured here).
- **Spike 2 must verify** with a real zone: a `/state` request with random query strings hits the same cache entry;
  `stale-if-error` serves stale during an origin outage (stop the tunnel); the cache-rule 1 s TTL really revalidates
  once per second per PoP (watch `CF-Cache-Status` and origin RPS per room).
- **Admin must not be reachable from the internet.** Nothing here creates a hostname for the admin UI or admin API: the
  tunnel config ends with `http_status:404` and the Helm chart gives the admin its own _internal_ ingress class.
- **Fallback to the tunnel (D17 option B):** IP allowlist of Cloudflare ranges + Authenticated Origin Pulls (mTLS) on the
  ingress controller. Not codified here; the Helm chart's queue ingress annotations (`ingress.annotations`) are where
  `auth-tls-*` annotations go.
- **Terraform state** contains the tunnel secret and the Turnstile secret: use an encrypted remote backend (see
  `versions.tf`). Scoped API token permissions needed: Zone → Cache Rules/Rulesets (edit), DNS (edit), Zone WAF
  (edit); Account → Cloudflare Tunnel (edit), Turnstile (edit).

## Use

```sh
cd infra/cloudflare/terraform
export CLOUDFLARE_API_TOKEN=...            # scoped token, from Vault
export TF_VAR_tunnel_secret=$(openssl rand -base64 32)
cp terraform.tfvars.example terraform.tfvars   # account_id, zone_id
terraform init && terraform plan
terraform apply
# hand the secrets to Vault (<vaultPathPrefix>/cloudflared, <vaultPathPrefix>/front-api):
terraform output -raw tunnel_token
terraform output -raw turnstile_secret
```

`terraform fmt -check` and `terraform validate` run in CI (`.github/workflows/ci.yml`, job `terraform`).

## Edge connector (optional Worker, disabled by default)

`edge_connector.tf` deploys `packages/connector-cloudflare` (the FlowGate connector as a Cloudflare Worker, see the
integration guide §13) in front of the protected site. Nothing is created unless `enable_edge_connector = true`.

```sh
pnpm --filter @flowgate/connector-cloudflare build          # → packages/connector-cloudflare/dist/worker.mjs
export TF_VAR_edge_connector_config_read_key=...             # secrets: env / Vault only, never tfvars or git
export TF_VAR_edge_connector_integration_keys='[{"kid":"ik-1","secret":"...","status":"active"}]'
export TF_VAR_edge_connector_pepper=...
terraform apply -var enable_edge_connector=true -var edge_connector_zone_id=<protected zone> \
  -var 'edge_connector_routes=["tazkarti.com/*"]' -var edge_connector_integration_id=tz-web   # mode defaults to shadow
```

- The route belongs on the **protected** zone (`edge_connector_zone_id`), never on `queue.tazkarti.com`. Cover every
  protected path, APIs included.
- `edge_connector_mode` defaults to `shadow` (decisions logged, nothing applied). Switch to `enforce` after a clean shadow
  run (integration guide §7).
- The three secrets are `sensitive` Terraform variables stored as `secret_text` bindings; they end up in the state, so the
  encrypted backend from `versions.tf` is mandatory. Rotating them = `terraform apply` with new `TF_VAR_*` values.
- Without `edge_connector_bootstrap_config` the Worker answers 503 until it has fetched the first signed config
  (active rooms fail closed); the Cache API / optional KV (`edge_connector_kv_namespace_id`) hold the last known good copy.
- **Not verified in this repo:** `terraform validate` / `apply` of this file and a real Worker deployment (v5 provider
  attribute names `cloudflare_workers_script.{script_name,content,main_module,bindings}` / `cloudflare_workers_route.script`
  are written from the provider docs; CI's `terraform validate` job is the first check). Confirm with `terraform plan` on a
  staging zone.

## CSP and Turnstile (queue page)

The queue page image (`infra/docker/nginx/queue-page.headers.inc`) always allows
`https://challenges.cloudflare.com` for `script-src`, `frame-src` and `connect-src`, because a static server cannot vary
the policy per room; the page only loads Turnstile for rooms with `RoomInfo.captcha`. The assets origin (this zone's
`assets.queue.tazkarti.com`) is added to `img-src` and `connect-src` at image build time (`CSP_ASSETS_ORIGIN`).
