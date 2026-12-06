-- Version 9: learner username, personal phone, and verified email changes.
BEGIN;

ALTER TABLE public.users ADD COLUMN IF NOT EXISTS username TEXT;
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS learner_phone TEXT NOT NULL DEFAULT '';
CREATE UNIQUE INDEX IF NOT EXISTS users_username_case_insensitive
  ON public.users (lower(username)) WHERE username IS NOT NULL AND username <> '';

CREATE TABLE IF NOT EXISTS public.learner_email_change_codes (
  user_id BIGINT PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  new_email TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
ALTER TABLE public.learner_email_change_codes ENABLE ROW LEVEL SECURITY;

INSERT INTO public.app_migrations(version,applied_at)
VALUES (9,CURRENT_TIMESTAMP::text)
ON CONFLICT (version) DO NOTHING;
COMMIT;
