# Cache rules (ruleset phase http_request_cache_settings). Mirrors doc 40 §3.4 / ADR-0006.
# Rules in this phase are evaluated in order and all matching rules apply: the expressions below are disjoint.

locals {
  q = "http.host eq \"${var.queue_hostname}\""
}

resource "cloudflare_ruleset" "flowgate_cache" {
  zone_id     = var.zone_id
  name        = "FlowGate cache rules"
  description = "Room state 1 s (path-only key), room info 60 s, immutable assets, no caching for write endpoints"
  kind        = "zone"
  phase       = "http_request_cache_settings"

  rules = [
    {
      description = "Room state: cache by PATH only (query stripped), 1 s edge TTL, serve stale on error"
      expression  = "(${local.q} and http.request.method eq \"GET\" and http.request.uri.path matches \"^/v1/rooms/[^/]+/state$\")"
      action      = "set_cache_settings"
      enabled     = true
      action_parameters = {
        cache = true
        edge_ttl = {
          mode    = "override_origin"
          default = 1
          status_code_ttl = [
            { status_code = 404, value = 30 }, # unknown room: negative caching, matches the origin's max-age=30
          ]
        }
        browser_ttl = {
          mode = "respect_origin" # origin sends max-age=1, stale-while-revalidate=2, stale-if-error=30
        }
        cache_key = {
          cache_by_device_type       = false
          ignore_query_strings_order = true
          custom_key = {
            query_string = {
              exclude = { all = true } # strip every query parameter from the cache key (cache-buster defence)
            }
          }
        }
        serve_stale = {
          disable_stale_while_updating = false
        }
        # stale-if-error is taken from the origin's Cache-Control (Cloudflare honours it); no rule field exists for it.
      }
    },
    {
      description = "Room info: 60 s, path only"
      expression  = "(${local.q} and http.request.method eq \"GET\" and http.request.uri.path matches \"^/v1/rooms/[^/]+/info$\")"
      action      = "set_cache_settings"
      enabled     = true
      action_parameters = {
        cache = true
        edge_ttl = {
          mode    = "override_origin"
          default = 60
          status_code_ttl = [
            { status_code = 404, value = 30 }, # unknown room: negative caching, matches the origin's max-age=30
          ]
        }
        browser_ttl = {
          mode = "respect_origin"
        }
        cache_key = {
          ignore_query_strings_order = true
          custom_key = {
            query_string = {
              exclude = { all = true }
            }
          }
        }
        serve_stale = {
          disable_stale_while_updating = false
        }
      }
    },
    {
      description = "JWKS: 1 h (connectors cache it for 1 h too)"
      expression  = "(${local.q} and http.request.uri.path eq \"/.well-known/flowgate-jwks.json\")"
      action      = "set_cache_settings"
      enabled     = true
      action_parameters = {
        cache = true
        edge_ttl = {
          mode    = "override_origin"
          default = 3600
        }
      }
    },
    {
      description = "Queue page build output (hashed, immutable) and preset thumbnails"
      expression  = "(${local.q} and (starts_with(http.request.uri.path, \"/assets/\") or starts_with(http.request.uri.path, \"/presets/\")))"
      action      = "set_cache_settings"
      enabled     = true
      action_parameters = {
        cache = true
        edge_ttl = {
          mode    = "override_origin"
          default = 31536000
        }
        browser_ttl = {
          mode    = "override_origin"
          default = 31536000
        }
      }
    },
    {
      description = "Queue page HTML shell: always revalidate (new deploys visible immediately)"
      expression  = "(${local.q} and not starts_with(http.request.uri.path, \"/v1/\") and not starts_with(http.request.uri.path, \"/assets/\") and not starts_with(http.request.uri.path, \"/presets/\") and not starts_with(http.request.uri.path, \"/.well-known/\"))"
      action      = "set_cache_settings"
      enabled     = true
      action_parameters = {
        cache = false
      }
    },
    {
      description = "NEVER cache write / per-visitor endpoints: challenge, enqueue, redeem, tickets, cancel, try-pass, admissions, integrations"
      expression  = "(${local.q} and (http.request.uri.path matches \"^/v1/rooms/[^/]+/(challenge|enqueue|redeem|try-pass)$\" or http.request.uri.path matches \"^/v1/rooms/[^/]+/tickets/\" or starts_with(http.request.uri.path, \"/v1/admissions/\") or starts_with(http.request.uri.path, \"/v1/integrations/\")))"
      action      = "set_cache_settings"
      enabled     = true
      action_parameters = {
        cache = false
      }
    },
    {
      description = "Assets host: layouts and uploaded images are content-addressed / versioned (1 day edge, 1 year browser for versioned keys is set by the origin)"
      expression  = "(http.host eq \"${var.assets_hostname}\" and http.request.method eq \"GET\")"
      action      = "set_cache_settings"
      enabled     = true
      action_parameters = {
        cache = true
        edge_ttl = {
          mode    = "override_origin"
          default = 86400
        }
        browser_ttl = {
          mode = "respect_origin"
        }
      }
    },
  ]
}
