-- Safe, additive migration for an existing PostgreSQL PQ Tutor database.
-- Apply once before running a newer app against that database. Existing users are preserved.
ALTER TABLE users ADD COLUMN IF NOT EXISTS requested_grade SMALLINT CHECK (requested_grade IS NULL OR requested_grade BETWEEN 8 AND 12);
ALTER TABLE users ADD COLUMN IF NOT EXISTS requested_subjects TEXT NOT NULL DEFAULT '[]';
ALTER TABLE users ADD COLUMN IF NOT EXISTS enrollment_type TEXT CHECK (enrollment_type IS NULL OR enrollment_type IN ('Full-time','Part-time'));
ALTER TABLE users ADD COLUMN IF NOT EXISTS guardian_name TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS guardian_relationship TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS guardian_phone TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS guardian_email TEXT;
