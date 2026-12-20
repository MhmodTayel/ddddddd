# Cloudflare Tunnel (D17 option A): the DC origin has NO public listener; `cloudflared` (Helm: cloudflared.enabled)
# dials out to Cloudflare. Routing is remotely managed here, so the Helm chart only needs TUNNEL_TOKEN.

resource "cloudflare_zero_trust_tunnel_cloudflared" "flowgate" {
  account_id    = var.account_id
  name          = var.tunnel_name
  config_src    = "cloudflare"
  tunnel_secret = var.tunnel_secret
}

resource "cloudflare_zero_trust_tunnel_cloudflared_config" "flowgate" {
  account_id = var.account_id
  tunnel_id  = cloudflare_zero_trust_tunnel_cloudflared.flowgate.id

  config = {
    ingress = [
      {
        hostname = var.queue_hostname
        service  = var.origin_service
        origin_request = {
          http_host_header       = var.queue_hostname
          connect_timeout        = 5
          keep_alive_connections = 1024
        }
      },
      {
        hostname = var.assets_hostname
        service  = var.assets_origin_service
        origin_request = {
          http_host_header = var.assets_hostname
        }
      },
      # Anything else (including the admin hostname) is NOT served through the tunnel.
      { service = "http_status:404" },
    ]
  }
}

resource "cloudflare_dns_record" "queue" {
  zone_id = var.zone_id
  name    = var.queue_hostname
  type    = "CNAME"
  content = "${cloudflare_zero_trust_tunnel_cloudflared.flowgate.id}.cfargotunnel.com"
  proxied = true
  ttl     = 1 # automatic
  comment = "FlowGate queue (managed by Terraform)"
}

resource "cloudflare_dns_record" "assets" {
  zone_id = var.zone_id
  name    = var.assets_hostname
  type    = "CNAME"
  content = "${cloudflare_zero_trust_tunnel_cloudflared.flowgate.id}.cfargotunnel.com"
  proxied = true
  ttl     = 1
  comment = "FlowGate assets (managed by Terraform)"
}

# Token for the cloudflared Deployment: store it in Vault at <vaultPathPrefix>/cloudflared (property TUNNEL_TOKEN).
data "cloudflare_zero_trust_tunnel_cloudflared_token" "flowgate" {
  account_id = var.account_id
  tunnel_id  = cloudflare_zero_trust_tunnel_cloudflared.flowgate.id
}
