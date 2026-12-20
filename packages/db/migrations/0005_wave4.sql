-- Wave 4 (architect): published-draft diff, integration editing, audit context.

-- The RoomDraft as it was at publish time (admin console diffs against it; review #68).
ALTER TABLE room_config_version ADD COLUMN IF NOT EXISTS draft jsonb;

-- Integration drafts are edited from the admin console with optimistic concurrency.
ALTER TABLE integration ADD COLUMN IF NOT EXISTS revision integer NOT NULL DEFAULT 1;
ALTER TABLE integration ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE integration ADD COLUMN IF NOT EXISTS updated_by text;

-- Audit context (review #52): client IP (as seen behind the trusted proxy) and tenant.
ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS ip inet;
ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS tenant_id text;
CREATE INDEX IF NOT EXISTS audit_log_tenant_at ON audit_log (tenant_id, at DESC);
