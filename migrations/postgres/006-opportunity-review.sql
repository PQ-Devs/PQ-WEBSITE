-- Version 7: distinguish staff-reviewed public listings from automatic imports.
BEGIN;

ALTER TABLE public.opportunities ADD COLUMN IF NOT EXISTS reviewed_at TEXT;
UPDATE public.opportunities
SET reviewed_at=COALESCE(updated_at,created_at,CURRENT_TIMESTAMP::text)
WHERE status='published' AND origin='manual' AND is_sample=0 AND reviewed_at IS NULL;

INSERT INTO public.app_migrations(version,applied_at)
VALUES (7,CURRENT_TIMESTAMP::text)
ON CONFLICT (version) DO NOTHING;
COMMIT;
