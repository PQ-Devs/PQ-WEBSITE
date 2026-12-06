-- Safe, additive migration for an existing Turso/libSQL PQ Tutor database.
-- Apply once, in order, before running the app against that database. Existing users are preserved.
ALTER TABLE users ADD COLUMN requested_grade INTEGER CHECK(requested_grade IS NULL OR requested_grade BETWEEN 8 AND 12);
ALTER TABLE users ADD COLUMN requested_subjects TEXT NOT NULL DEFAULT '[]';
ALTER TABLE users ADD COLUMN enrollment_type TEXT CHECK(enrollment_type IS NULL OR enrollment_type IN ('Full-time','Part-time'));
ALTER TABLE users ADD COLUMN guardian_name TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN guardian_relationship TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN guardian_phone TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN guardian_email TEXT;
