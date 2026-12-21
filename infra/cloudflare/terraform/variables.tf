variable "account_id" {
  description = "Cloudflare account id."
  type        = string
}

variable "zone_id" {
  description = "Zone id of the parent zone (tazkarti.com)."
  type        = string
}

variable "queue_hostname" {
  description = "Public hostname of the queue (Front API + queue page)."
  type        = string
  default     = "queue.tazkarti.com"
}

variable "assets_hostname" {
  description = "Public hostname of layout assets / uploaded images (MinIO behind the assets ingress)."
  type        = string
  default     = "assets.queue.tazkarti.com"
}

variable "tunnel_name" {
  type    = string
  default = "flowgate-dc"
}

variable "tunnel_secret" {
  description = "Base64 secret of the tunnel (>= 32 random bytes): `openssl rand -base64 32`. Sensitive; lives in the state."
  type        = string
  sensitive   = true
}

variable "origin_service" {
  description = "In-cluster URL of the queue ingress controller that cloudflared forwards to (HTTP inside the DC)."
  type        = string
  default     = "http://ingress-nginx-controller.ingress-nginx.svc.cluster.local:80"
}

variable "assets_origin_service" {
  description = "In-cluster URL serving the assets bucket (read-only GET on assets/, layouts/ and presets/)."
  type        = string
  default     = "http://ingress-nginx-controller.ingress-nginx.svc.cluster.local:80"
}

variable "manage_turnstile" {
  description = "Create the Turnstile widget (site key for the queue page, secret for FRONT_TURNSTILE_SECRET)."
  type        = bool
  default     = true
}

# --- WAF rate limits (D17: the Cloudflare plan decides which periods/characteristics are available) ----------------
variable "rate_limits" {
  description = <<-EOT
    Per-IP rate limits for the write endpoints and the integration config read. `period` must be a value the plan allows (Free: 10; Pro: 10/60;
    Business/Enterprise: more). `requests` are allowed per `period` per client IP; the excess is blocked with 429
    for `timeout` seconds. Tune with the load test (doc 60 §6): these are conservative human-traffic defaults.
  EOT
  type = object({
    challenge = object({ requests = number, period = number, timeout = number })
    enqueue   = object({ requests = number, period = number, timeout = number })
    redeem    = object({ requests = number, period = number, timeout = number })
    # GET /v1/integrations/{iid}/config (connector polling; probing of unknown iids). Review H12.
    integration_config = object({ requests = number, period = number, timeout = number })
  })
  default = {
    challenge          = { requests = 10, period = 10, timeout = 10 }
    enqueue            = { requests = 5, period = 10, timeout = 10 }
    redeem             = { requests = 10, period = 10, timeout = 10 }
    integration_config = { requests = 10, period = 10, timeout = 10 }
  }
}

# --- Optional edge connector (Cloudflare Worker, packages/connector-cloudflare) -----------------------------------
variable "enable_edge_connector" {
  description = "Deploy the FlowGate connector Worker and its routes on the protected zone. Off by default."
  type        = bool
  default     = false
}

variable "edge_connector_script_name" {
  type    = string
  default = "flowgate-connector"
}

variable "edge_connector_bundle_path" {
  description = "Built Worker bundle (`pnpm --filter @flowgate/connector-cloudflare build`), relative to this directory."
  type        = string
  default     = "../../../packages/connector-cloudflare/dist/worker.mjs"
}

variable "edge_connector_compatibility_date" {
  type    = string
  default = "2026-01-01"
}

variable "edge_connector_zone_id" {
  description = "Zone id of the PROTECTED site (the zone whose traffic the Worker route intercepts), not the queue zone unless they are the same."
  type        = string
  default     = null
}

variable "edge_connector_routes" {
  description = "Worker route patterns on the protected zone, e.g. [\"tazkarti.com/*\", \"www.tazkarti.com/*\"]. Every protected path must be covered (APIs too)."
  type        = list(string)
  default     = []
}

variable "edge_connector_integration_id" {
  description = "FlowGate integration id (iid of the signed snapshot), e.g. tz-web."
  type        = string
  default     = null
}

variable "edge_connector_mode" {
  description = "`shadow` (log only, applies nothing) or `enforce`. Roll out in shadow first (integration guide §7)."
  type        = string
  default     = "shadow"
  validation {
    condition     = contains(["shadow", "enforce"], var.edge_connector_mode)
    error_message = "edge_connector_mode must be \"shadow\" or \"enforce\"."
  }
}

variable "edge_connector_front_api_url" {
  description = "Front API base URL for consume/cancel/try-pass. Default: https://<queue_hostname>."
  type        = string
  default     = null
}

variable "edge_connector_jwks_url" {
  description = "Override of the JWKS URL (default <front api>/.well-known/flowgate-jwks.json)."
  type        = string
  default     = null
}

variable "edge_connector_config_url" {
  description = "Override of the config URL (default <front api>/v1/integrations/<iid>/config)."
  type        = string
  default     = null
}

variable "edge_connector_pinned_jwks" {
  description = "JSON [{\"kid\",\"x\"}] of pinned admission public keys (public values, not secret)."
  type        = string
  default     = null
}

variable "edge_connector_bootstrap_config" {
  description = "JSON IntegrationConfigSnapshot used until the first signed config is fetched (otherwise the Worker answers 503 until then)."
  type        = string
  default     = null
}

variable "edge_connector_kv_namespace_id" {
  description = "Optional KV namespace id bound as FLOWGATE_KV (second last-known-good store for config/JWKS)."
  type        = string
  default     = null
}

# Secrets: only via TF_VAR_* / a secret manager, never in terraform.tfvars. They live in the Terraform state (encrypted backend!).
variable "edge_connector_config_read_key" {
  description = "Bearer read key of GET /v1/integrations/{iid}/config."
  type        = string
  default     = null
  sensitive   = true
}

variable "edge_connector_integration_keys" {
  description = "Integration keyring JSON [{\"kid\",\"secret\",\"status\"}]."
  type        = string
  default     = null
  sensitive   = true
}

variable "edge_connector_pepper" {
  description = "Identity-hash pepper (same value as the Front API)."
  type        = string
  default     = null
  sensitive   = true
}
