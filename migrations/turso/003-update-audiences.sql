-- Version 4: split public General Updates from learner-only Grade Updates.
-- Apply with `npm.cmd run migrate:turso:updates`, which checks for missing
-- columns and uses app_migrations to make the operation repeatable.
ALTER TABLE notices ADD COLUMN update_type TEXT NOT NULL DEFAULT 'general';
ALTER TABLE notices ADD COLUMN grades_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE notices ADD COLUMN subjects_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE notices ADD COLUMN review_required INTEGER NOT NULL DEFAULT 0;

UPDATE notices SET
  update_type=CASE WHEN audience='learners_parents' AND grade IS NULL THEN 'general' ELSE 'grade' END,
  grades_json=CASE WHEN audience='learners_parents' AND grade IS NOT NULL THEN '[' || grade || ']' ELSE '[]' END,
  subjects_json='[]',
  review_required=CASE WHEN audience='learners_parents' THEN 0 ELSE 1 END,
  status=CASE WHEN audience='learners_parents' THEN status ELSE 'draft' END,
  audience=CASE WHEN audience='learners_parents' THEN CASE WHEN grade IS NULL THEN 'public' ELSE 'learners' END ELSE audience END
WHERE update_type='general' AND grades_json='[]' AND subjects_json='[]' AND review_required=0;

INSERT OR IGNORE INTO app_migrations(version,applied_at) VALUES(4,datetime('now'));
