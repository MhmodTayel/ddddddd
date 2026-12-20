# Turnstile widget (CAPTCHA rooms, D14). Site key -> room config (captcha.siteKey); secret -> Vault
# (<vaultPathPrefix>/front-api, property FRONT_TURNSTILE_SECRET).
resource "cloudflare_turnstile_widget" "queue" {
  count      = var.manage_turnstile ? 1 : 0
  account_id = var.account_id
  name       = "FlowGate queue"
  domains    = [var.queue_hostname]
  mode       = "managed"
  region     = "world"
}
