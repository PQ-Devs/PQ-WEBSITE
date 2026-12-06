-- Turso migration version 10: tutor registration and role-aware learner access.
ALTER TABLE users ADD COLUMN account_type TEXT NOT NULL DEFAULT 'learner' CHECK(account_type IN ('learner','tutor','admin'));
ALTER TABLE users ADD COLUMN tutor_phone TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN tutor_subjects TEXT NOT NULL DEFAULT '[]';
ALTER TABLE users ADD COLUMN tutor_background TEXT NOT NULL DEFAULT '';
UPDATE users SET account_type='admin' WHERE role='admin' AND account_type='learner';
DROP TRIGGER IF EXISTS approved_learners_require_grade_and_end;
CREATE TRIGGER approved_learners_require_grade_and_end
BEFORE UPDATE OF status,grade,access_end_date ON users
WHEN NEW.account_type='learner' AND NEW.status='approved'
 AND (NEW.grade IS NULL OR NEW.access_end_date IS NULL OR length(NEW.access_end_date)!=10)
BEGIN SELECT RAISE(ABORT,'approved learner requires grade and access end date'); END;
INSERT OR IGNORE INTO app_migrations(version,applied_at) VALUES(10,CURRENT_TIMESTAMP);
