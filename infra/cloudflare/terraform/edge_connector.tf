# Optional edge connector (packages/connector-cloudflare): the FlowGate connector as a Cloudflare Worker in
# front of the Tazkarti origin zone. DISABLED by default (var.enable_edge_connector = false): with the default
# nothing in this file creates a resource. Build the bundle first: `pnpm --filter @flowgate/connector-cloudflare build`.
#
# The Worker route sits on the PROTECTED zone (var.edge_connector_zone_id, e.g. tazkarti.com), not on the queue
# hostname: the queue itself must never be behind its own connector.

locals {
  edge_enabled = var.enable_edge_connector
  edge_front   = trimsuffix(coalesce(var.edge_connector_front_api_url, "https://${var.queue_hostname}"), "/")

  edge_plain_bindings = merge(
    {
      FLOWGATE_INTEGRATION_ID = var.edge_connector_integration_id
      FLOWGATE_FRONT_API_URL  = local.edge_front
      FLOWGATE_CONNECTOR_MODE = var.edge_connector_mode
    },
    var.edge_connector_jwks_url == null ? {} : { FLOWGATE_JWKS_URL = var.edge_connector_jwks_url },
    var.edge_connector_config_url == null ? {} : { FLOWGATE_CONFIG_URL = var.edge_connector_config_url },
    var.edge_connector_pinned_jwks == null ? {} : { FLOWGATE_PINNED_JWKS = var.edge_connector_pinned_jwks },
    var.edge_connector_bootstrap_config == null ? {} : { FLOWGATE_BOOTSTRAP_CONFIG = var.edge_connector_bootstrap_config },
  )
}

resource "cloudflare_workers_script" "edge_connector" {
  count = local.edge_enabled ? 1 : 0

  account_id         = var.account_id
  script_name        = var.edge_connector_script_name
  content            = file(var.edge_connector_bundle_path)
  main_module        = "worker.mjs"
  compatibility_date = var.edge_connector_compatibility_date # no `nodejs_compat`: the Worker uses WebCrypto only

  bindings = concat(
    [for k, v in local.edge_plain_bindings : { name = k, type = "plain_text", text = v }],
    [
      { name = "FLOWGATE_CONFIG_READ_KEY", type = "secret_text", text = var.edge_connector_config_read_key },
      { name = "FLOWGATE_INTEGRATION_KEYS", type = "secret_text", text = var.edge_connector_integration_keys },
      { name = "FLOWGATE_PEPPER", type = "secret_text", text = var.edge_connector_pepper },
    ],
    var.edge_connector_kv_namespace_id == null ? [] : [
      { name = "FLOWGATE_KV", type = "kv_namespace", namespace_id = var.edge_connector_kv_namespace_id },
    ],
  )

  lifecycle {
    precondition {
      condition = (
        var.edge_connector_config_read_key != null &&
        var.edge_connector_integration_keys != null &&
        var.edge_connector_pepper != null &&
        var.edge_connector_integration_id != null
      )
      error_message = "enable_edge_connector needs edge_connector_integration_id, edge_connector_config_read_key, edge_connector_integration_keys and edge_connector_pepper (pass the secrets via TF_VAR_*)."
    }
  }
}

resource "cloudflare_workers_route" "edge_connector" {
  for_each = local.edge_enabled ? toset(var.edge_connector_routes) : toset([])

  zone_id = var.edge_connector_zone_id
  pattern = each.value
  script  = cloudflare_workers_script.edge_connector[0].script_name
}
