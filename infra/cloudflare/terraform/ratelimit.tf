# WAF rate limiting (ruleset phase http_ratelimit): the first shield for challenge / enqueue / redeem / integration config.
# The application has its own per-IP-prefix and per-qid limits (doc 30); this protects the origin before the tunnel.

locals {
  rl_response = {
    status_code  = 429
    content_type = "application/problem+json"
    content      = "{\"type\":\"about:blank\",\"title\":\"Too many requests\",\"status\":429,\"code\":\"RATE_LIMITED\"}"
  }
}

resource "cloudflare_ruleset" "flowgate_ratelimit" {
  zone_id     = var.zone_id
  name        = "FlowGate rate limits"
  description = "Per-IP limits on challenge, enqueue, redeem and integration config reads"
  kind        = "zone"
  phase       = "http_ratelimit"

  rules = [
    {
      description = "challenge"
      expression  = "(http.host eq \"${var.queue_hostname}\" and http.request.method eq \"POST\" and http.request.uri.path matches \"^/v1/rooms/[^/]+/challenge$\")"
      action      = "block"
      enabled     = true
      action_parameters = {
        response = local.rl_response
      }
      ratelimit = {
        characteristics     = ["ip.src", "cf.colo.id"]
        period              = var.rate_limits.challenge.period
        requests_per_period = var.rate_limits.challenge.requests
        mitigation_timeout  = var.rate_limits.challenge.timeout
      }
    },
    {
      description = "enqueue"
      expression  = "(http.host eq \"${var.queue_hostname}\" and http.request.method eq \"POST\" and http.request.uri.path matches \"^/v1/rooms/[^/]+/enqueue$\")"
      action      = "block"
      enabled     = true
      action_parameters = {
        response = local.rl_response
      }
      ratelimit = {
        characteristics     = ["ip.src", "cf.colo.id"]
        period              = var.rate_limits.enqueue.period
        requests_per_period = var.rate_limits.enqueue.requests
        mitigation_timeout  = var.rate_limits.enqueue.timeout
      }
    },
    {
      description = "redeem"
      expression  = "(http.host eq \"${var.queue_hostname}\" and http.request.method eq \"POST\" and http.request.uri.path matches \"^/v1/rooms/[^/]+/redeem$\")"
      action      = "block"
      enabled     = true
      action_parameters = {
        response = local.rl_response
      }
      ratelimit = {
        characteristics     = ["ip.src", "cf.colo.id"]
        period              = var.rate_limits.redeem.period
        requests_per_period = var.rate_limits.redeem.requests
        mitigation_timeout  = var.rate_limits.redeem.timeout
      }
    },
    {
      # Review H12: connectors poll the signed config with a bearer read key; anyone else probing iids hits this.
      description = "integration-config"
      expression  = "(http.host eq \"${var.queue_hostname}\" and http.request.method eq \"GET\" and http.request.uri.path matches \"^/v1/integrations/[^/]+/config$\")"
      action      = "block"
      enabled     = true
      action_parameters = {
        response = local.rl_response
      }
      ratelimit = {
        characteristics     = ["ip.src", "cf.colo.id"]
        period              = var.rate_limits.integration_config.period
        requests_per_period = var.rate_limits.integration_config.requests
        mitigation_timeout  = var.rate_limits.integration_config.timeout
      }
    },
  ]
}
