-- Version 7: staff review timestamp on opportunity listings.
-- The Turso migration runner adds the column only when missing, backfills
-- known published manual listings (excluding samples), then records version 7.
ALTER TABLE opportunities ADD COLUMN reviewed_at TEXT;
UPDATE opportunities SET reviewed_at=COALESCE(updated_at,created_at,datetime('now'))
WHERE status='published' AND origin='manual' AND is_sample=0 AND reviewed_at IS NULL;
INSERT OR IGNORE INTO app_migrations(version,applied_at) VALUES(7,datetime('now'));
