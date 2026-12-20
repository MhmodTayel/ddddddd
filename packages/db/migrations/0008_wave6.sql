-- Wave 6 (phase 3): invites, dynamic outflow, concurrency cap, notifications, domain events,
-- per-minute stats (D8: PostgreSQL aggregates first), KEK rotation. Contract: packages/protocol
-- contract.ts (RoomConfigSnapshot wave 6 fields, events) and admin.ts ("Wave 6 rules").

ALTER TABLE room ADD COLUMN IF NOT EXISTS access_mode text NOT NULL DEFAULT 'public'
  CHECK (access_mode IN ('public','invite'));
ALTER TABLE room ADD COLUMN IF NOT EXISTS dynamic_outflow jsonb;          -- DynamicOutflowConfig | null
ALTER TABLE room ADD COLUMN IF NOT EXISTS concurrency_cap integer CHECK (concurrency_cap > 0);
ALTER TABLE room ADD COLUMN IF NOT EXISTS notify jsonb NOT NULL DEFAULT '{"enabled":false,"leadSec":0}';
ALTER TABLE room ADD COLUMN IF NOT EXISTS tazkarti_event_id text;
CREATE INDEX IF NOT EXISTS room_tazkarti_event_idx ON room (tazkarti_event_id)
  WHERE tazkarti_event_id IS NOT NULL;

-- Invite lists (doc 40 §2). 'email' becomes 'token': FlowGate never sends e-mail; Tazkarti mails
-- the signed links that `POST /invite-lists/:id/tokens` returns.
ALTER TABLE invite_list DROP CONSTRAINT IF EXISTS invite_list_type_check;
UPDATE invite_list SET type = 'token' WHERE type = 'email';
ALTER TABLE invite_list ADD CONSTRAINT invite_list_type_check CHECK (type IN ('code','token','userId'));
ALTER TABLE invite_list ADD COLUMN IF NOT EXISTS name text NOT NULL DEFAULT '';
ALTER TABLE invite_list ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE invite_list ADD COLUMN IF NOT EXISTS created_by text NOT NULL DEFAULT 'system';
ALTER TABLE invite_list ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
ALTER TABLE invite_entry ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS invite_entry_hash_idx ON invite_entry (key_hash);

-- Latest checkout health per back end (written by event-bridge, read by the controller for AIMD).
CREATE TABLE IF NOT EXISTS backend_health (
  backend     text PRIMARY KEY,
  p95_ms      integer NOT NULL,
  error_rate  double precision NOT NULL,
  window_sec  integer NOT NULL,
  at          timestamptz NOT NULL
);

-- Transactional outbox for emitted domain events (relayed to RabbitMQ by event-bridge, at least once;
-- consumers dedupe on `id`).
CREATE TABLE IF NOT EXISTS event_outbox (
  id           uuid PRIMARY KEY,
  routing_key  text NOT NULL,
  payload      jsonb NOT NULL,             -- the full EventEnvelope
  created_at   timestamptz NOT NULL DEFAULT now(),
  sent_at      timestamptz,
  attempts     integer NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS event_outbox_pending_idx ON event_outbox (created_at) WHERE sent_at IS NULL;

-- Consumed events already applied (idempotency for at-least-once delivery).
CREATE TABLE IF NOT EXISTS event_inbox (
  id          text PRIMARY KEY,
  type        text NOT NULL,
  applied_at  timestamptz NOT NULL DEFAULT now()
);

-- room_stats_minute gains the RoomStatsMinute fields it lacked (written by the leading controller).
ALTER TABLE room_stats_minute ADD COLUMN IF NOT EXISTS completed integer NOT NULL DEFAULT 0;
ALTER TABLE room_stats_minute ADD COLUMN IF NOT EXISTS wait_p50_s integer;
ALTER TABLE room_stats_minute ADD COLUMN IF NOT EXISTS wait_p95_s integer;
ALTER TABLE room_stats_minute ALTER COLUMN outflow_eff TYPE double precision;

-- KEK rotation (runbook F11): room_secret rows may be under any KEK in FLOWGATE_KEKS until rekeyed.
CREATE INDEX IF NOT EXISTS room_secret_kek_idx ON room_secret (kek_id);
