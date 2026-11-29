ALTER TABLE public.follows ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'podcast';
ALTER TABLE public.feedback ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'feedback';

CREATE TABLE IF NOT EXISTS public.media_cache (
  cache_key text PRIMARY KEY,
  kind text NOT NULL DEFAULT 'resolve',
  payload jsonb NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '7 days'),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_media_cache_expires ON public.media_cache(expires_at);

ALTER TABLE public.media_cache ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'media_cache' AND policyname = 'media_cache_public_read'
  ) THEN
    CREATE POLICY media_cache_public_read ON public.media_cache FOR SELECT USING (true);
  END IF;
END $$;

UPDATE public.app_releases
SET min_version = '1.0.0',
    version = '5.1.0',
    url = './Galaxy-1.0-release.apk',
    notes = 'Galaxy v5.1 — Smooth 60fps engine, instant cloud audio & in-app video playback.'
WHERE platform = 'android';

UPDATE public.app_releases
SET min_version = '1.0.0',
    version = '5.1.0',
    url = './index.html',
    notes = 'Galaxy v5.1 — Installable PWA & Capacitor iOS build with in-app video.'
WHERE platform = 'ios';

UPDATE public.app_releases
SET min_version = null,
    version = '5.1.0',
    url = './index.html',
    notes = 'Galaxy Web v5.1 — Smooth 60fps liquid-glass player, cloud backend & in-app video.'
WHERE platform = 'web';

UPDATE public.clips SET youtube_id = '4NRXx6U8ABQ' WHERE title = 'Blinding Lights' AND youtube_id IS NULL;
UPDATE public.clips SET youtube_id = 'nfWlot6h_JM' WHERE title = 'Shake It Off' AND youtube_id IS NULL;
UPDATE public.clips SET youtube_id = '7wtfhZwyrcc' WHERE title = 'Believer' AND youtube_id IS NULL;
UPDATE public.clips SET youtube_id = 'E5ONTXHS2mM' WHERE title = 'Tamally Maak' AND youtube_id IS NULL;
UPDATE public.clips SET youtube_id = 'Pkh8UtuejGw' WHERE title = 'Senorita' AND youtube_id IS NULL;
UPDATE public.clips SET youtube_id = 'TUVcZfQe-Kw' WHERE title = 'Levitating' AND youtube_id IS NULL;
UPDATE public.clips SET youtube_id = 'fJ9rUzIMcZQ' WHERE title = 'Bohemian Rhapsody' AND youtube_id IS NULL;
UPDATE public.clips SET youtube_id = 'rYEDA3JcQqw' WHERE title = 'Rolling in the Deep' AND youtube_id IS NULL;
UPDATE public.clips SET youtube_id = 'kJQP7kiw5Fk' WHERE title = 'Despacito' AND youtube_id IS NULL;
UPDATE public.clips SET youtube_id = 'JGwWNGJdvx8' WHERE title = 'Shape of You' AND youtube_id IS NULL;
UPDATE public.clips SET youtube_id = '_Yhyp-_hX2s' WHERE title = 'Lose Yourself' AND youtube_id IS NULL;
UPDATE public.clips SET youtube_id = 'hTWKbfoikeg' WHERE title = 'Smells Like Teen Spirit' AND youtube_id IS NULL;
UPDATE public.clips SET youtube_id = 'DyDfgMOUjCI' WHERE title = 'Bad Guy' AND youtube_id IS NULL;
UPDATE public.clips SET title = 'Li Beirut' WHERE title = 'Fairuz - Li Beirut';
