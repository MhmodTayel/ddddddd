-- Wave 7: access-rule revisions (optimistic concurrency, review #107).
ALTER TABLE access_rule ADD COLUMN IF NOT EXISTS revision integer NOT NULL DEFAULT 1;
