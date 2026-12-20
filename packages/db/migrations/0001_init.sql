-- Flowgate control-plane schema v1 (ARCHITECT-OWNED; doc 40 §2, ADR-0018).
-- Idempotent: safe to re-run. Timestamps are timestamptz (UTC).

CREATE TABLE IF NOT EXISTS tenant (
  id          text PRIMARY KEY,
  name        text NOT NULL,
  region      text NOT NULL DEFAULT 'eg',
  cell_id     text NOT NULL DEFAULT 'cell-1',
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS asset (
  id             text PRIMARY KEY,
  tenant_id      text NOT NULL REFERENCES tenant(id),
  sha256         text NOT NULL,
  mime           text NOT NULL CHECK (mime IN ('image/webp','image/avif','image/png','image/jpeg','image/svg+xml')),
  bytes          integer NOT NULL CHECK (bytes > 0),
  width          integer NOT NULL,
  height         integer NOT NULL,
  object_key     text NOT NULL,
  original_name  text,
  uploaded_by    text NOT NULL,
  uploaded_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, sha256)
);

CREATE TABLE IF NOT EXISTS layout (
  id                 text PRIMARY KEY,
  tenant_id          text NOT NULL REFERENCES tenant(id),
  name               text NOT NULL,
  mode               text NOT NULL CHECK (mode IN ('theme','blocks','html')),
  preset_id          text,                     -- the ready-made theme it started from, if any
  draft              jsonb NOT NULL,
  draft_updated_by   text NOT NULL,
  draft_updated_at   timestamptz NOT NULL DEFAULT now(),
  published_version  integer,
  created_by         text NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS layout_version (
  layout_id     text NOT NULL REFERENCES layout(id),
  version       integer NOT NULL,
  doc           jsonb NOT NULL,                -- LayoutDoc (packages/protocol/src/layout.ts)
  hash          text NOT NULL,
  object_key    text NOT NULL,                 -- layouts/{layoutId}/{version}.json
  published_at  timestamptz NOT NULL DEFAULT now(),
  published_by  text NOT NULL,
  approved_by   text,                          -- required for html mode (four-eyes)
  PRIMARY KEY (layout_id, version)
);

CREATE TABLE IF NOT EXISTS room (
  id                         text PRIMARY KEY CHECK (id ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  tenant_id                  text NOT NULL REFERENCES tenant(id),
  display_name_en            text NOT NULL,
  display_name_ar            text NOT NULL,
  venue_en                   text,
  venue_ar                   text,
  status                     text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','archived')),
  enabled                    boolean NOT NULL DEFAULT true,
  mode                       text NOT NULL DEFAULT 'scheduled' CHECK (mode IN ('scheduled','safety_net','always')),
  prequeue_start_at          timestamptz,
  start_at                   timestamptz,
  end_at                     timestamptz,
  timezone                   text NOT NULL DEFAULT 'Africa/Cairo',
  outflow_per_min            integer NOT NULL CHECK (outflow_per_min > 0),
  outflow_min                integer,
  outflow_max                integer,
  dynamic_outflow            boolean NOT NULL DEFAULT false,
  health_slo                 jsonb,
  tick_ms                    integer NOT NULL DEFAULT 1000 CHECK (tick_ms BETWEEN 250 AND 5000),
  bucket_burst_sec           integer NOT NULL DEFAULT 10 CHECK (bucket_burst_sec BETWEEN 1 AND 60),
  max_active_sessions        integer,
  session_validity_min       integer NOT NULL DEFAULT 20,
  session_mode               text NOT NULL DEFAULT 'f' CHECK (session_mode IN ('f','s')),
  queue_number_validity_sec  integer NOT NULL DEFAULT 600,
  max_redirects_per_qid      integer NOT NULL DEFAULT 3,
  item_ttl_sec               integer NOT NULL DEFAULT 86400,
  admission_ttl_sec          integer NOT NULL DEFAULT 120 CHECK (admission_ttl_sec BETWEEN 10 AND 120),
  noshow_comp                boolean NOT NULL DEFAULT true,
  noshow_alpha               real NOT NULL DEFAULT 0.5,
  noshow_beta                real NOT NULL DEFAULT 0.5,
  identity_policy            text NOT NULL DEFAULT 'none' CHECK (identity_policy IN ('none','optional','required')),
  captcha_mode               text NOT NULL DEFAULT 'risk' CHECK (captcha_mode IN ('off','risk','always')),
  captcha_site_key           text,
  pow_enabled                boolean NOT NULL DEFAULT true,
  pow_diff                   integer NOT NULL DEFAULT 8 CHECK (pow_diff BETWEEN 0 AND 24),
  fail_policy                text NOT NULL DEFAULT 'closed' CHECK (fail_policy IN ('open','closed')),
  target_url_allowlist       text[] NOT NULL DEFAULT '{}',
  after_redirect_url         text,
  layout_id                  text REFERENCES layout(id),
  allowed_layout_ids         text[] NOT NULL DEFAULT '{}',
  default_locale             text NOT NULL DEFAULT 'ar' CHECK (default_locale IN ('ar','en')),
  show_users_ahead           boolean NOT NULL DEFAULT true,
  users_ahead_cap            integer,
  poll_after_sec             integer NOT NULL DEFAULT 15,
  single_use_admission       boolean NOT NULL DEFAULT true,
  linked_room_ids            text[] NOT NULL DEFAULT '{}',
  message_en                 text,
  message_ar                 text,
  redis_instance             text NOT NULL DEFAULT 'default',
  expected_peak              integer,
  version                    integer NOT NULL DEFAULT 0,
  created_by                 text NOT NULL,
  updated_at                 timestamptz NOT NULL DEFAULT now(),
  CHECK (queue_number_validity_sec >= poll_after_sec * 3)
);

CREATE TABLE IF NOT EXISTS room_config_version (
  room_id       text NOT NULL REFERENCES room(id),
  version       integer NOT NULL,
  snapshot      jsonb NOT NULL,                -- RoomConfigSnapshot
  hash          text NOT NULL,
  published_at  timestamptz NOT NULL DEFAULT now(),
  published_by  text NOT NULL,
  PRIMARY KEY (room_id, version)
);

CREATE TABLE IF NOT EXISTS integration (
  id          text PRIMARY KEY,
  tenant_id   text NOT NULL REFERENCES tenant(id),
  name        text NOT NULL,
  hmac_kid    text NOT NULL,
  read_key_hash text NOT NULL,                -- sha256 hex of the config read key (Bearer)
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS integration_config_version (
  integration_id  text NOT NULL REFERENCES integration(id),
  version         integer NOT NULL,
  snapshot        jsonb NOT NULL,              -- IntegrationConfigSnapshot
  jws             text NOT NULL,               -- signed (typ flowgate-snap+jws)
  hash            text NOT NULL,
  published_at    timestamptz NOT NULL DEFAULT now(),
  published_by    text NOT NULL,
  PRIMARY KEY (integration_id, version)
);

CREATE TABLE IF NOT EXISTS access_rule (
  id          bigserial PRIMARY KEY,
  room_id     text REFERENCES room(id),       -- null = all rooms
  priority    integer NOT NULL DEFAULT 100,
  conditions  jsonb NOT NULL,
  action      text NOT NULL CHECK (action IN ('block','challenge','bypass')),
  expires_at  timestamptz
);

CREATE TABLE IF NOT EXISTS invite_list (
  id       bigserial PRIMARY KEY,
  room_id  text NOT NULL REFERENCES room(id),
  type     text NOT NULL CHECK (type IN ('email','code','userId'))
);
CREATE TABLE IF NOT EXISTS invite_entry (
  list_id   bigint NOT NULL REFERENCES invite_list(id),
  key_hash  text NOT NULL,
  used_at   timestamptz,
  PRIMARY KEY (list_id, key_hash)
);

CREATE TABLE IF NOT EXISTS signing_key (
  kid         text PRIMARY KEY,
  purpose     text NOT NULL CHECK (purpose IN ('ticket','admission','state','challenge','snapshot')),
  alg         text NOT NULL DEFAULT 'EdDSA',
  public_key  jsonb NOT NULL,                  -- public JWK only; private keys live in Vault
  status      text NOT NULL CHECK (status IN ('next','active','retired')),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS audit_log (
  id         bigserial PRIMARY KEY,
  actor      text NOT NULL,
  action     text NOT NULL,
  entity     text NOT NULL,
  entity_id  text NOT NULL,
  before     jsonb,
  after      jsonb,
  at         timestamptz NOT NULL DEFAULT now(),
  ip         inet
);
CREATE INDEX IF NOT EXISTS audit_log_entity ON audit_log (entity, entity_id, at DESC);

-- Controller lease epochs (ADR-0009): nextval() gives a strictly increasing fencing token.
CREATE SEQUENCE IF NOT EXISTS controller_epoch_seq;

-- ---------- data plane → PostgreSQL (reliable paths) ----------
CREATE TABLE IF NOT EXISTS room_checkpoint (
  room_id          text NOT NULL,
  epoch            bigint NOT NULL,
  theta            bigint NOT NULL CHECK (theta >= 0 AND theta < 9007199254740992),
  seq_hwm          bigint NOT NULL,
  cohort_n         bigint NOT NULL,
  admitted_cohort  bigint NOT NULL,
  admitted_seq     bigint NOT NULL,
  phase            text NOT NULL,
  at               timestamptz NOT NULL,
  PRIMARY KEY (room_id, at)
);
-- Latest checkpoint per room, upserted every second (the history table above is pruned by a job).
CREATE TABLE IF NOT EXISTS room_checkpoint_latest (
  room_id          text PRIMARY KEY,
  epoch            bigint NOT NULL,
  theta            bigint NOT NULL,
  seq_hwm          bigint NOT NULL,
  cohort_n         bigint NOT NULL,
  admitted_cohort  bigint NOT NULL,
  admitted_seq     bigint NOT NULL,
  phase            text NOT NULL,
  at               timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS queue_item_outcome (
  room_id    text NOT NULL,
  qid        text NOT NULL,
  status     text NOT NULL CHECK (status IN ('redeemed','cancelled','completed','blocked')),
  redirects  integer NOT NULL DEFAULT 0,
  at         timestamptz NOT NULL,
  PRIMARY KEY (room_id, qid, status)
);

CREATE TABLE IF NOT EXISTS room_stats_minute (
  room_id           text NOT NULL,
  minute            timestamptz NOT NULL,
  inflow            integer NOT NULL DEFAULT 0,
  enqueued          integer NOT NULL DEFAULT 0,
  redeemed          integer NOT NULL DEFAULT 0,
  cancelled         integer NOT NULL DEFAULT 0,
  rejected_pow      integer NOT NULL DEFAULT 0,
  rejected_captcha  integer NOT NULL DEFAULT 0,
  rejected_rule     integer NOT NULL DEFAULT 0,
  expired           integer NOT NULL DEFAULT 0,
  redeem_throttled  integer NOT NULL DEFAULT 0,
  queue_size        integer,
  theta             bigint,
  outflow_target    integer,
  outflow_eff       integer,
  PRIMARY KEY (room_id, minute)
);

CREATE TABLE IF NOT EXISTS queue_item_archive (
  room_id      text NOT NULL,
  qid          text NOT NULL,
  k            bigint NOT NULL,
  enq_at       timestamptz NOT NULL,
  redeemed_at  timestamptz,
  status       text NOT NULL,
  redirects    integer NOT NULL DEFAULT 0,
  idh          text,
  iph          text,
  src          text,
  PRIMARY KEY (room_id, qid)
);

CREATE TABLE IF NOT EXISTS schema_migrations (
  name        text PRIMARY KEY,
  applied_at  timestamptz NOT NULL DEFAULT now()
);
