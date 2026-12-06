-- Version 9: learner username, personal phone, and verified email changes.
ALTER TABLE users ADD COLUMN username TEXT;
ALTER TABLE users ADD COLUMN learner_phone TEXT NOT NULL DEFAULT '';
CREATE UNIQUE INDEX IF NOT EXISTS users_username_case_insensitive
  ON users(lower(username)) WHERE username IS NOT NULL AND username <> '';
CREATE TABLE IF NOT EXISTS learner_email_change_codes (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  new_email TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
INSERT OR IGNORE INTO app_migrations(version,applied_at) VALUES(9,datetime('now'));
