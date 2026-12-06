-- Version 8: private learner profile picture reference.
ALTER TABLE users ADD COLUMN profile_picture_storage TEXT;
INSERT OR IGNORE INTO app_migrations(version,applied_at) VALUES(8,datetime('now'));
