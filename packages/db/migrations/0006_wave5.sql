-- Wave 5 (architect): safety net, access rules, abuse analytics, native app attestation.

ALTER TABLE room ADD COLUMN IF NOT EXISTS safety_net jsonb;           -- SafetyNetConfig, required for mode safety_net
ALTER TABLE room ADD COLUMN IF NOT EXISTS attested_pow_diff integer;

-- access_rule (0001) gains the fields the admin console edits. action 'bypass' is renamed 'allow'
-- (exempt from PoW/CAPTCHA only, never from the queue).
ALTER TABLE access_rule ADD COLUMN IF NOT EXISTS tenant_id text REFERENCES tenant(id);
ALTER TABLE access_rule ADD COLUMN IF NOT EXISTS note text;
ALTER TABLE access_rule ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE access_rule ADD COLUMN IF NOT EXISTS created_by text;
ALTER TABLE access_rule DROP CONSTRAINT IF EXISTS access_rule_action_check;
UPDATE access_rule SET action = 'allow' WHERE action = 'bypass';
ALTER TABLE access_rule ADD CONSTRAINT access_rule_action_check CHECK (action IN ('block','challenge','allow'));
CREATE INDEX IF NOT EXISTS access_rule_room ON access_rule (tenant_id, room_id);

-- Abuse analytics v1: Front API pods aggregate in memory and flush every 10 s (off the hot path).
CREATE TABLE IF NOT EXISTS abuse_minute (
  room_id  text NOT NULL,
  minute   timestamptz NOT NULL,
  iph      text NOT NULL,                 -- IP-prefix hash, never a raw IP
  country  text,
  reason   text NOT NULL,
  count    integer NOT NULL,
  PRIMARY KEY (room_id, minute, iph, reason)
);
CREATE INDEX IF NOT EXISTS abuse_minute_room_time ON abuse_minute (room_id, minute DESC);

-- iOS App Attest: keys registered once per device install (D19).
CREATE TABLE IF NOT EXISTS app_attest_key (
  key_id      text PRIMARY KEY,
  public_key  bytea NOT NULL,             -- SPKI DER of the attested key
  sign_count  bigint NOT NULL DEFAULT 0,  -- monotonic assertion counter (replay protection)
  receipt     bytea,
  created_at  timestamptz NOT NULL DEFAULT now()
);
