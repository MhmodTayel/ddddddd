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
    Per-IP rate limits for the write endpoints. `period` must be a value the plan allows (Free: 10; Pro: 10/60;
    Business/Enterprise: more). `requests` are allowed per `period` per client IP; the excess is blocked with 429
    for `timeout` seconds. Tune with the load test (doc 60 §6): these are conservative human-traffic defaults.
  EOT
  type = object({
    challenge = object({ requests = number, period = number, timeout = number })
    enqueue   = object({ requests = number, period = number, timeout = number })
    redeem    = object({ requests = number, period = number, timeout = number })
  })
  default = {
    challenge = { requests = 10, period = 10, timeout = 10 }
    enqueue   = { requests = 5, period = 10, timeout = 10 }
    redeem    = { requests = 10, period = 10, timeout = 10 }
  }
}
