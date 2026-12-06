-- Version 10: tutor registration and role-aware learner access.
BEGIN;
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS account_type TEXT NOT NULL DEFAULT 'learner';
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS tutor_phone TEXT NOT NULL DEFAULT '';
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS tutor_subjects TEXT NOT NULL DEFAULT '[]';
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS tutor_background TEXT NOT NULL DEFAULT '';
UPDATE public.users SET account_type='admin' WHERE role='admin' AND account_type='learner';
DO $$
DECLARE old_check RECORD;
BEGIN
  FOR old_check IN
    SELECT conname FROM pg_constraint
    WHERE conrelid='public.users'::regclass AND contype='c'
      AND pg_get_constraintdef(oid) ILIKE '%access_end_date%'
      AND pg_get_constraintdef(oid) ILIKE '%role%'
  LOOP
    EXECUTE format('ALTER TABLE public.users DROP CONSTRAINT %I',old_check.conname);
  END LOOP;
END $$;
DO $$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='public.users'::regclass AND conname='users_account_type_check') THEN
    ALTER TABLE public.users ADD CONSTRAINT users_account_type_check CHECK(account_type IN ('learner','tutor','admin'));
  END IF;
  IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='public.users'::regclass AND conname='users_approved_learners_require_grade_end') THEN
    ALTER TABLE public.users ADD CONSTRAINT users_approved_learners_require_grade_end CHECK(
      account_type<>'learner' OR status<>'approved' OR
      (grade IS NOT NULL AND grade BETWEEN 8 AND 12 AND access_end_date IS NOT NULL AND char_length(access_end_date)=10)
    );
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS users_account_type_status ON public.users(account_type,status);
INSERT INTO public.app_migrations(version,applied_at) VALUES(10,CURRENT_TIMESTAMP::text) ON CONFLICT(version) DO NOTHING;
COMMIT;
