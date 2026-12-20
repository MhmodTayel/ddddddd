-- Admin API support (ARCHITECT-OWNED; wave 3).
-- Draft revision for optimistic concurrency (PATCH If-Match) and who last changed the draft.
ALTER TABLE room ADD COLUMN IF NOT EXISTS revision integer NOT NULL DEFAULT 0;
ALTER TABLE room ADD COLUMN IF NOT EXISTS updated_by text;
-- Layout approval of the current draft (html mode, four-eyes) is reset on every draft change.
ALTER TABLE layout ADD COLUMN IF NOT EXISTS approved_by text;
ALTER TABLE layout ADD COLUMN IF NOT EXISTS revision integer NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS room_status_start ON room (status, start_at);
