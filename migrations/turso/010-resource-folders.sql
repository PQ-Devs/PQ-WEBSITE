-- Version 12: organize shared resources under grade and subject folders.
BEGIN;
CREATE TABLE IF NOT EXISTS resource_folders (
  id INTEGER PRIMARY KEY,
  grade INTEGER NOT NULL CHECK (grade BETWEEN 8 AND 12),
  subject TEXT NOT NULL CHECK (subject IN ('Mathematics','Physical Sciences')),
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 80),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (grade, subject, name)
);
ALTER TABLE resources ADD COLUMN folder_id INTEGER;
CREATE INDEX IF NOT EXISTS resource_folders_grade_subject ON resource_folders(grade,subject);
CREATE INDEX IF NOT EXISTS resources_folder_id ON resources(folder_id);
INSERT OR IGNORE INTO resource_folders(grade,subject,name,created_at,updated_at)
SELECT DISTINCT grade,subject,COALESCE(NULLIF(trim(topic),''),'General'),CURRENT_TIMESTAMP,CURRENT_TIMESTAMP
FROM resources
WHERE grade BETWEEN 8 AND 12
  AND ((grade BETWEEN 8 AND 9 AND subject='Mathematics')
    OR (grade BETWEEN 10 AND 12 AND subject IN ('Mathematics','Physical Sciences')));
UPDATE resources SET folder_id=(
  SELECT f.id FROM resource_folders f
  WHERE f.grade=resources.grade AND f.subject=resources.subject
    AND lower(f.name)=lower(COALESCE(NULLIF(trim(resources.topic),''),'General'))
  LIMIT 1
) WHERE folder_id IS NULL;
INSERT OR IGNORE INTO app_migrations(version,applied_at) VALUES(12,CURRENT_TIMESTAMP);
COMMIT;
