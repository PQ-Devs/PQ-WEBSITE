-- Version 12: organize shared resources under grade and subject folders.
BEGIN;
CREATE TABLE IF NOT EXISTS public.resource_folders (
  id BIGSERIAL PRIMARY KEY,
  grade INTEGER NOT NULL CHECK (grade BETWEEN 8 AND 12),
  subject TEXT NOT NULL CHECK (subject IN ('Mathematics','Physical Sciences')),
  name TEXT NOT NULL CHECK (char_length(trim(name)) BETWEEN 1 AND 80),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (grade, subject, name)
);
ALTER TABLE public.resources ADD COLUMN IF NOT EXISTS folder_id BIGINT;
CREATE INDEX IF NOT EXISTS resource_folders_grade_subject ON public.resource_folders(grade,subject);
CREATE INDEX IF NOT EXISTS resources_folder_id ON public.resources(folder_id);
INSERT INTO public.resource_folders(grade,subject,name,created_at,updated_at)
SELECT DISTINCT grade,subject,COALESCE(NULLIF(trim(topic),''),'General'),CURRENT_TIMESTAMP::text,CURRENT_TIMESTAMP::text
FROM public.resources
WHERE grade BETWEEN 8 AND 12
  AND ((grade BETWEEN 8 AND 9 AND subject='Mathematics')
    OR (grade BETWEEN 10 AND 12 AND subject IN ('Mathematics','Physical Sciences')))
ON CONFLICT (grade,subject,name) DO NOTHING;
UPDATE public.resources r SET folder_id=f.id
FROM public.resource_folders f
WHERE r.folder_id IS NULL AND f.grade=r.grade AND f.subject=r.subject
  AND lower(f.name)=lower(COALESCE(NULLIF(trim(r.topic),''),'General'));
INSERT INTO public.app_migrations(version,applied_at)
VALUES (12,CURRENT_TIMESTAMP::text) ON CONFLICT(version) DO NOTHING;
COMMIT;
