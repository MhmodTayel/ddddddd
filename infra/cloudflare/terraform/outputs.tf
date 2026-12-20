output "tunnel_id" {
  value = cloudflare_zero_trust_tunnel_cloudflared.flowgate.id
}

output "tunnel_token" {
  description = "Put into Vault <prefix>/cloudflared as TUNNEL_TOKEN: `terraform output -raw tunnel_token`."
  value       = data.cloudflare_zero_trust_tunnel_cloudflared_token.flowgate.token
  sensitive   = true
}

output "turnstile_sitekey" {
  value = try(cloudflare_turnstile_widget.queue[0].sitekey, null)
}

output "turnstile_secret" {
  description = "Put into Vault <prefix>/front-api as FRONT_TURNSTILE_SECRET."
  value       = try(cloudflare_turnstile_widget.queue[0].secret, null)
  sensitive   = true
}

output "edge_connector_script" {
  description = "Name of the edge connector Worker (null while disabled)."
  value       = try(cloudflare_workers_script.edge_connector[0].script_name, null)
}
