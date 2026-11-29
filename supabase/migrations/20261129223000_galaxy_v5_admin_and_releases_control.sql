-- Galaxy v5.1 Admin Credentials, APK Release Publisher, Storage Bucket & Owner Console RPCs

-- 1. Provision Owner/Admin credentials (msyd46162@gmail.com)
DO $$
DECLARE
  v_uid uuid;
BEGIN
  SELECT id INTO v_uid FROM auth.users WHERE lower(email) = 'msyd46162@gmail.com' LIMIT 1;

  IF v_uid IS NULL THEN
    v_uid := gen_random_uuid();
    INSERT INTO auth.users (
      instance_id, id, aud, role, email, encrypted_password,
      email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
      created_at, updated_at, confirmation_token, email_change, email_change_token_new, recovery_token
    ) VALUES (
      '00000000-0000-0000-0000-000000000000',
      v_uid,
      'authenticated',
      'authenticated',
      'msyd46162@gmail.com',
      extensions.crypt('@Myfav3243642', extensions.gen_salt('bf')),
      now(),
      '{"provider":"email","providers":["email"],"role":"admin"}'::jsonb,
      jsonb_build_object('sub', v_uid::text, 'email', 'msyd46162@gmail.com', 'display_name', 'Mohamed Daif', 'username', 'mohamed', 'email_verified', true),
      now(), now(), '', '', '', ''
    );

    INSERT INTO auth.identities (
      id, user_id, provider_id, identity_data, provider, last_sign_in_at, created_at, updated_at
    ) VALUES (
      gen_random_uuid(),
      v_uid,
      v_uid::text,
      jsonb_build_object('sub', v_uid::text, 'email', 'msyd46162@gmail.com', 'email_verified', true, 'phone_verified', false),
      'email',
      now(), now(), now()
    ) ON CONFLICT DO NOTHING;
  ELSE
    UPDATE auth.users
    SET
      encrypted_password = extensions.crypt('@Myfav3243642', extensions.gen_salt('bf')),
      email_confirmed_at = coalesce(email_confirmed_at, now()),
      raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) || '{"provider":"email","providers":["email"],"role":"admin"}'::jsonb,
      confirmation_token = coalesce(confirmation_token, ''),
      email_change = coalesce(email_change, ''),
      email_change_token_new = coalesce(email_change_token_new, ''),
      recovery_token = coalesce(recovery_token, ''),
      updated_at = now()
    WHERE id = v_uid;
  END IF;

  INSERT INTO public.profiles (id, username, display_name, role, plan, theme)
  VALUES (v_uid, 'mohamed', 'Mohamed Daif', 'admin', 'pro', 'galaxy')
  ON CONFLICT (id) DO UPDATE
  SET role = 'admin', plan = 'pro', display_name = coalesce(nullif(public.profiles.display_name, ''), 'Mohamed Daif');
END $$;

-- 2. Upgrade is_admin() so both JWT claim and profiles.role work seamlessly without re-login delay
CREATE OR REPLACE FUNCTION public.is_admin()
RETURNS boolean
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $$
  SELECT coalesce((auth.jwt() -> 'app_metadata' ->> 'role') = 'admin', false)
      OR EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = auth.uid() AND p.role = 'admin');
$$;

-- 3. Add missing UPDATE policies on follows & saved_clips so PostgREST upserts succeed cleanly
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'follows' AND policyname = 'follows_upd') THEN
    CREATE POLICY follows_upd ON public.follows FOR UPDATE USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'saved_clips' AND policyname = 'sclips_upd') THEN
    CREATE POLICY sclips_upd ON public.saved_clips FOR UPDATE USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'app_config' AND policyname = 'config_public_site_read') THEN
    CREATE POLICY config_public_site_read ON public.app_config FOR SELECT USING (key IN ('site_settings', 'motd') OR public.is_admin());
  END IF;
END $$;

-- 4. Fix app_latest & app_check_version so active releases with sunset=true force older versions to update instead of disappearing!
CREATE OR REPLACE FUNCTION public.app_latest(p_platform text, p_channel text DEFAULT 'stable'::text)
RETURNS jsonb
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $$
  SELECT coalesce((
    SELECT to_jsonb(r) FROM public.app_releases r
    WHERE r.platform = p_platform
      AND r.channel = coalesce(p_channel, 'stable')
      AND r.active = true
    ORDER BY public.ver_parts(r.version) DESC, r.build DESC, r.released_at DESC
    LIMIT 1
  ), 'null'::jsonb);
$$;

CREATE OR REPLACE FUNCTION public.app_check_version(p_platform text, p_version text, p_channel text DEFAULT 'stable'::text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  latest jsonb;
  minv text;
  killed boolean := false;
  action text := 'ok';
BEGIN
  latest := public.app_latest(p_platform, p_channel);
  IF latest IS NULL OR latest = 'null'::jsonb THEN
    RETURN jsonb_build_object('action', 'ok', 'platform', p_platform, 'current', p_version);
  END IF;
  minv := latest->>'min_version';
  IF minv IS NOT NULL AND minv <> '' AND public.ver_lt(p_version, minv) THEN
    killed := true;
  END IF;
  IF coalesce((latest->>'sunset')::boolean, false) AND public.ver_lt(p_version, latest->>'version') THEN
    killed := true;
  END IF;
  IF killed THEN
    action := 'sunset';
  ELSIF public.ver_lt(p_version, latest->>'version') THEN
    action := 'update';
  END IF;
  RETURN jsonb_build_object(
    'action', action,
    'platform', p_platform,
    'current', p_version,
    'latest', latest,
    'min_version', minv,
    'can_download', (latest->>'url') IS NOT NULL AND length(latest->>'url') > 0
  );
END $$;

-- 5. Create public Supabase Storage bucket `releases` for direct Admin APK/IPA uploads & user downloads
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'releases',
  'releases',
  true,
  52428800,
  ARRAY['application/vnd.android.package-archive', 'application/octet-stream', 'application/zip']
)
ON CONFLICT (id) DO UPDATE
SET public = true,
    file_size_limit = 52428800,
    allowed_mime_types = ARRAY['application/vnd.android.package-archive', 'application/octet-stream', 'application/zip'];

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects' AND policyname = 'releases_public_select') THEN
    CREATE POLICY releases_public_select ON storage.objects FOR SELECT USING (bucket_id = 'releases');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects' AND policyname = 'releases_admin_insert') THEN
    CREATE POLICY releases_admin_insert ON storage.objects FOR INSERT WITH CHECK (bucket_id = 'releases' AND public.is_admin());
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects' AND policyname = 'releases_admin_update') THEN
    CREATE POLICY releases_admin_update ON storage.objects FOR UPDATE USING (bucket_id = 'releases' AND public.is_admin()) WITH CHECK (bucket_id = 'releases' AND public.is_admin());
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects' AND policyname = 'releases_admin_delete') THEN
    CREATE POLICY releases_admin_delete ON storage.objects FOR DELETE USING (bucket_id = 'releases' AND public.is_admin());
  END IF;
END $$;

-- 6. Complete Owner Console Backend Control RPCs
CREATE OR REPLACE FUNCTION public.admin_publish_release(
  p_platform text,
  p_version text,
  p_build integer DEFAULT 1,
  p_url text DEFAULT NULL,
  p_min_version text DEFAULT NULL,
  p_notes text DEFAULT NULL,
  p_teaser text DEFAULT 'Wanna keep floating? Update now.',
  p_sunset boolean DEFAULT false,
  p_size_bytes bigint DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_id uuid;
  v_row public.app_releases;
BEGIN
  IF NOT public.is_admin() THEN RAISE EXCEPTION 'not allowed'; END IF;
  -- Deactivate older rows for the same platform/channel or update matching row
  SELECT id INTO v_id FROM public.app_releases WHERE platform = p_platform AND channel = 'stable' ORDER BY released_at DESC LIMIT 1;
  IF v_id IS NOT NULL THEN
    UPDATE public.app_releases
    SET version = coalesce(nullif(trim(p_version), ''), version),
        build = coalesce(p_build, build + 1),
        url = p_url,
        min_version = nullif(trim(coalesce(p_min_version, '')), ''),
        notes = coalesce(p_notes, notes),
        teaser = coalesce(nullif(trim(p_teaser), ''), teaser),
        sunset = coalesce(p_sunset, false),
        size_bytes = coalesce(p_size_bytes, size_bytes),
        active = true,
        released_at = now()
    WHERE id = v_id
    RETURNING * INTO v_row;
  ELSE
    INSERT INTO public.app_releases (platform, version, build, channel, url, min_version, notes, teaser, sunset, size_bytes, active, released_at)
    VALUES (p_platform, p_version, coalesce(p_build, 1), 'stable', p_url, nullif(trim(coalesce(p_min_version, '')), ''), p_notes, coalesce(p_teaser, 'Update available'), coalesce(p_sunset, false), p_size_bytes, true, now())
    RETURNING * INTO v_row;
  END IF;
  RETURN to_jsonb(v_row);
END $$;

CREATE OR REPLACE FUNCTION public.admin_set_clip_full(
  p_id uuid,
  p_title text,
  p_artist text,
  p_category text DEFAULT 'Pop',
  p_youtube_id text DEFAULT NULL,
  p_art text DEFAULT NULL,
  p_featured boolean DEFAULT true
)
RETURNS public.clips
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  r public.clips;
  v_yt text := nullif(trim(coalesce(p_youtube_id, '')), '');
  v_art text := nullif(trim(coalesce(p_art, '')), '');
BEGIN
  IF NOT public.is_admin() THEN RAISE EXCEPTION 'not allowed'; END IF;
  IF v_art IS NULL AND v_yt IS NOT NULL THEN
    v_art := 'https://i.ytimg.com/vi/' || v_yt || '/hqdefault.jpg';
  END IF;
  INSERT INTO public.clips (id, title, artist, category, youtube_id, art, featured)
  VALUES (coalesce(p_id, gen_random_uuid()), p_title, p_artist, coalesce(nullif(trim(p_category), ''), 'Pop'), v_yt, v_art, coalesce(p_featured, false))
  ON CONFLICT (id) DO UPDATE
  SET title = excluded.title,
      artist = excluded.artist,
      category = excluded.category,
      youtube_id = coalesce(excluded.youtube_id, public.clips.youtube_id),
      art = coalesce(excluded.art, public.clips.art),
      featured = excluded.featured
  RETURNING * INTO r;
  RETURN r;
END $$;

CREATE OR REPLACE FUNCTION public.admin_delete_clip(p_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  IF NOT public.is_admin() THEN RAISE EXCEPTION 'not allowed'; END IF;
  DELETE FROM public.clips WHERE id = p_id;
  RETURN jsonb_build_object('ok', true, 'deleted', p_id);
END $$;

CREATE OR REPLACE FUNCTION public.admin_set_member(
  p_uid uuid,
  p_plan text DEFAULT NULL,
  p_role text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  IF NOT public.is_admin() THEN RAISE EXCEPTION 'not allowed'; END IF;
  IF p_plan IS NOT NULL AND p_plan IN ('free', 'pro') THEN
    UPDATE public.profiles SET plan = p_plan WHERE id = p_uid;
  END IF;
  IF p_role IS NOT NULL AND p_role IN ('member', 'admin') THEN
    UPDATE public.profiles SET role = p_role WHERE id = p_uid;
    IF p_role = 'admin' THEN
      UPDATE auth.users SET raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) || '{"role":"admin"}'::jsonb WHERE id = p_uid;
    ELSE
      UPDATE auth.users SET raw_app_meta_data = (coalesce(raw_app_meta_data, '{}'::jsonb) - 'role') WHERE id = p_uid;
    END IF;
  END IF;
  RETURN (SELECT to_jsonb(p) FROM public.profiles p WHERE p.id = p_uid);
END $$;

CREATE OR REPLACE FUNCTION public.admin_feedback()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  IF NOT public.is_admin() THEN RAISE EXCEPTION 'not allowed'; END IF;
  RETURN coalesce((
    SELECT jsonb_agg(to_jsonb(f) ORDER BY f.created_at DESC)
    FROM (SELECT * FROM public.feedback ORDER BY created_at DESC LIMIT 100) f
  ), '[]'::jsonb);
END $$;

CREATE OR REPLACE FUNCTION public.admin_get_config()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  IF NOT public.is_admin() THEN RAISE EXCEPTION 'not allowed'; END IF;
  RETURN coalesce((SELECT jsonb_object_agg(key, value) FROM public.app_config), '{}'::jsonb);
END $$;

CREATE OR REPLACE FUNCTION public.admin_set_config(p_key text, p_value jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  IF NOT public.is_admin() THEN RAISE EXCEPTION 'not allowed'; END IF;
  INSERT INTO public.app_config (key, value)
  VALUES (p_key, coalesce(p_value, '{}'::jsonb))
  ON CONFLICT (key) DO UPDATE SET value = excluded.value;
  RETURN jsonb_build_object('ok', true, 'key', p_key, 'value', p_value);
END $$;

-- Seed default site_settings in app_config if not present
INSERT INTO public.app_config (key, value)
VALUES (
  'site_settings',
  '{"announcement": "", "default_quality": "High · 256k", "allow_guest_streaming": true, "apk_direct_install": true}'::jsonb
)
ON CONFLICT (key) DO NOTHING;
