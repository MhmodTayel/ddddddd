-- Wave 5 (access rules + abuse analytics): per-rule block counts, so the console can show each
-- rule's recent hits. Separate from abuse_minute because that table's primary key
-- (room_id, minute, iph, reason) cannot carry a rule id without splitting rows.
CREATE TABLE IF NOT EXISTS access_rule_hit (
  rule_id  bigint      NOT NULL,   -- access_rule.id (no FK: hits outlive a deleted rule)
  room_id  text        NOT NULL,
  minute   timestamptz NOT NULL,
  count    integer     NOT NULL,
  PRIMARY KEY (rule_id, room_id, minute)
);
CREATE INDEX IF NOT EXISTS access_rule_hit_minute ON access_rule_hit (minute);
