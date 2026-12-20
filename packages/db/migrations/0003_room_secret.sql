-- Per-room secrets that must survive a Redis loss (ARCHITECT-OWNED; review finding #40).
-- reveal_key_enc = base64url(iv[12] || AES-256-GCM(revealKey 32 bytes) || tag[16]) under the
-- key-encryption key FLOWGATE_KEK (id in kek_id; from Vault in production). AAD = room_id (UTF-8).
CREATE TABLE IF NOT EXISTS room_secret (
  room_id         text PRIMARY KEY,
  reveal_key_enc  text NOT NULL,
  kek_id          text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);
