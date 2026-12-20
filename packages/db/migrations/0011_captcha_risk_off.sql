-- Hardening H4: CAPTCHA "risk" mode had no engine behind it (a silent no-op) yet was the default.
-- New drafts default to 'off'; admin-api rejects 'risk' (captcha.riskUnavailable).
-- Published snapshots are immutable: the Front API treats a legacy 'risk' there as 'always' when a
-- siteKey exists, otherwise 'off'. The CHECK keeps 'risk' so those snapshots/rows stay valid.
ALTER TABLE room ALTER COLUMN captcha_mode SET DEFAULT 'off';
-- Unpublished rooms: risk -> off.
UPDATE room SET captcha_mode = 'off' WHERE captcha_mode = 'risk' AND status <> 'published';
-- Published rooms (the row holds the editable draft): match what the Front API enforces for the live
-- snapshot, so a later republish does not change behaviour and the draft passes validation.
UPDATE room SET captcha_mode = CASE WHEN captcha_site_key IS NULL THEN 'off' ELSE 'always' END
 WHERE captcha_mode = 'risk' AND status = 'published';
