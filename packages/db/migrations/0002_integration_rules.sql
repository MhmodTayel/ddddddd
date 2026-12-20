-- Draft state for an integration (the architect noted 0001 had no home for it).
-- rules: IntegrationRule[] (packages/protocol/src/contract.ts); the publisher snapshots it.
-- queue_base_url / cookie_domain feed IntegrationConfigSnapshot.queueBaseUrl and
-- ConnectorRoomConfig.cookieDomain; neither can be derived from room rows.
ALTER TABLE integration ADD COLUMN IF NOT EXISTS rules jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE integration ADD COLUMN IF NOT EXISTS queue_base_url text;
ALTER TABLE integration ADD COLUMN IF NOT EXISTS cookie_domain text;
