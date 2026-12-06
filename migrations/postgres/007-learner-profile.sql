-- Version 8: private learner profile picture reference.
BEGIN;

ALTER TABLE public.users ADD COLUMN IF NOT EXISTS profile_picture_storage TEXT;

INSERT INTO public.app_migrations(version,applied_at)
VALUES (8,CURRENT_TIMESTAMP::text)
ON CONFLICT (version) DO NOTHING;
COMMIT;
