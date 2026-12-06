-- Version 5: calendar event and reminder schema.
-- Apply with `npm.cmd run migrate:turso:calendar`; the runner checks the user
-- column and creates the tables/indexes idempotently before recording version 5.
ALTER TABLE users ADD COLUMN guardian_email_consent INTEGER NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS calendar_events (
  id INTEGER PRIMARY KEY,
  owner_user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  start_at TEXT NOT NULL, end_at TEXT, category TEXT NOT NULL,
  audience TEXT NOT NULL CHECK(audience IN ('all','grades','private')),
  grades_json TEXT NOT NULL DEFAULT '[]', subjects_json TEXT NOT NULL DEFAULT '[]',
  email_reminder TEXT NOT NULL DEFAULT 'none' CHECK(email_reminder IN ('none','at_time','1_hour','1_day')),
  email_learners INTEGER NOT NULL DEFAULT 0, email_guardians INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  CHECK((owner_user_id IS NULL AND audience IN ('all','grades')) OR (owner_user_id IS NOT NULL AND audience='private'))
);
CREATE INDEX IF NOT EXISTS calendar_events_start ON calendar_events(start_at);
CREATE INDEX IF NOT EXISTS calendar_events_owner_start ON calendar_events(owner_user_id,start_at);
CREATE TABLE IF NOT EXISTS calendar_reminder_deliveries (
  id INTEGER PRIMARY KEY,
  event_id INTEGER NOT NULL REFERENCES calendar_events(id) ON DELETE CASCADE,
  recipient_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  recipient_type TEXT NOT NULL CHECK(recipient_type IN ('learner','guardian')),
  reminder_key TEXT NOT NULL, scheduled_for TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('preview','sending','sent','failed')),
  attempted_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE(event_id,recipient_user_id,recipient_type,reminder_key)
);
CREATE INDEX IF NOT EXISTS calendar_reminder_status ON calendar_reminder_deliveries(status,scheduled_for);
INSERT OR IGNORE INTO app_migrations(version,applied_at) VALUES(5,datetime('now'));
