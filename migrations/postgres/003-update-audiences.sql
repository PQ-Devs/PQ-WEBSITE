-- Version 4: split public General Updates from learner-only Grade Updates.
-- Additive and safe for existing notices. Apply to PostgreSQL before starting
-- the updated app with PQ_DATABASE_DRIVER=postgres.
BEGIN;

ALTER TABLE notices ADD COLUMN IF NOT EXISTS update_type TEXT NOT NULL DEFAULT 'general';
ALTER TABLE notices ADD COLUMN IF NOT EXISTS grades_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE notices ADD COLUMN IF NOT EXISTS subjects_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE notices ADD COLUMN IF NOT EXISTS review_required SMALLINT NOT NULL DEFAULT 0;

-- Existing grade-tagged notices remain private to that grade. Untagged notices
-- with the app's known legacy audience remain public. Unknown legacy audiences
-- are changed to drafts and held for admin review.
UPDATE notices SET
  update_type=CASE WHEN audience='learners_parents' AND grade IS NULL THEN 'general' ELSE 'grade' END,
  grades_json=CASE WHEN audience='learners_parents' AND grade IS NOT NULL THEN '[' || grade::text || ']' ELSE '[]' END,
  subjects_json='[]',
  review_required=CASE WHEN audience='learners_parents' THEN 0 ELSE 1 END,
  status=CASE WHEN audience='learners_parents' THEN status ELSE 'draft' END,
  audience=CASE WHEN audience='learners_parents' THEN CASE WHEN grade IS NULL THEN 'public' ELSE 'learners' END ELSE audience END
WHERE NOT EXISTS (SELECT 1 FROM app_migrations WHERE version=4)
  AND update_type='general' AND grades_json='[]' AND subjects_json='[]' AND review_required=0;

INSERT INTO app_migrations(version,applied_at)
VALUES (4, CURRENT_TIMESTAMP::text)
ON CONFLICT (version) DO NOTHING;

COMMIT;
