terraform {
  required_version = ">= 1.6.0"

  required_providers {
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "~> 5.12.0" # pinned to the 5.12 line; bump deliberately (v5 renamed many v4 resources)
    }
  }

  # The state holds the tunnel secret and the Turnstile secret: use an encrypted remote backend
  # (e.g. S3-compatible bucket on MinIO with server-side encryption, access limited to the platform team).
  # backend "s3" {}
}

provider "cloudflare" {
  # Credentials come from the environment: CLOUDFLARE_API_TOKEN (scoped token, see ../README.md). Never commit it.
}
