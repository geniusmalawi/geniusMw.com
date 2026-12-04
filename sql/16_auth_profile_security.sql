-- Authentication gates and owner-scoped profile/storage access.
-- Run after 15_news_article_engagement.sql. Existing data and buckets are preserved.

BEGIN;

CREATE OR REPLACE FUNCTION public.is_current_user_super_admin()
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = public, auth
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.profiles p
        WHERE p.id = auth.uid()
          AND p.role = 'super_admin'
          AND p.account_status = 'active'
          AND p.deleted_at IS NULL
    );
$$;

REVOKE ALL ON FUNCTION public.is_current_user_super_admin() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_current_user_super_admin() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.is_valid_referral_code(p_code TEXT)
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = public, auth
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.profiles p
        WHERE p.referral_code = UPPER(TRIM(COALESCE(p_code, '')))
          AND p.account_status = 'active'
          AND p.deleted_at IS NULL
    );
$$;

REVOKE ALL ON FUNCTION public.is_valid_referral_code(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.is_valid_referral_code(TEXT) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.sync_my_profile_email()
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth
AS $$
DECLARE
    v_user_id UUID := auth.uid();
    v_email TEXT;
BEGIN
    IF v_user_id IS NULL THEN
        RAISE EXCEPTION 'Authentication is required.';
    END IF;

    SELECT u.email
    INTO v_email
    FROM auth.users u
    WHERE u.id = v_user_id;

    IF v_email IS NULL THEN
        RAISE EXCEPTION 'The authenticated account does not have an email address.';
    END IF;

    UPDATE public.profiles
    SET email = v_email
    WHERE id = v_user_id
      AND email IS DISTINCT FROM v_email;

    RETURN TRUE;
END;
$$;

REVOKE ALL ON FUNCTION public.sync_my_profile_email() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sync_my_profile_email() TO authenticated;

CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth
AS $$
DECLARE
    v_username TEXT;
    v_referral_code TEXT;
    v_referred_by UUID;
BEGIN
    v_username := LOWER(REGEXP_REPLACE(
        COALESCE(split_part(NEW.email, '@', 1), 'user'),
        '[^a-zA-Z0-9]',
        '',
        'g'
    ));

    IF EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = NEW.id) THEN
        RETURN NEW;
    END IF;

    v_referral_code := UPPER(NULLIF(TRIM(NEW.raw_user_meta_data->>'referral_code'), ''));
    IF v_referral_code IS NOT NULL THEN
        SELECT p.id
        INTO v_referred_by
        FROM public.profiles p
        WHERE p.referral_code = v_referral_code
          AND p.account_status = 'active'
          AND p.deleted_at IS NULL
        LIMIT 1;
    END IF;

    INSERT INTO public.profiles (
        id,
        genius_id,
        username,
        full_name,
        email,
        phone,
        gender,
        country,
        subscription,
        verification_status,
        blue_badge,
        role,
        referred_by
    )
    VALUES (
        NEW.id,
        public.generate_genius_id(),
        v_username || FLOOR(RANDOM() * 100000)::TEXT,
        COALESCE(NEW.raw_user_meta_data->>'full_name', split_part(NEW.email, '@', 1)),
        NEW.email,
        NULLIF(NEW.raw_user_meta_data->>'phone', ''),
        'unspecified',
        'Malawi',
        'free',
        'pending',
        FALSE,
        'user',
        v_referred_by
    );

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.handle_new_user() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.guard_profile_update()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth
AS $$
DECLARE
    v_user_id UUID := auth.uid();
BEGIN
    IF auth.role() = 'service_role' OR public.is_current_user_super_admin() THEN
        RETURN NEW;
    END IF;

    IF v_user_id IS NULL OR v_user_id <> OLD.id THEN
        RAISE EXCEPTION 'You may only update your own profile.';
    END IF;

    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.genius_id IS DISTINCT FROM OLD.genius_id
       OR NEW.role IS DISTINCT FROM OLD.role
       OR NEW.subscription IS DISTINCT FROM OLD.subscription
       OR NEW.premium_until IS DISTINCT FROM OLD.premium_until
       OR NEW.verification_status IS DISTINCT FROM OLD.verification_status
       OR NEW.blue_badge IS DISTINCT FROM OLD.blue_badge
       OR NEW.referral_code IS DISTINCT FROM OLD.referral_code
       OR NEW.referred_by IS DISTINCT FROM OLD.referred_by
       OR NEW.followers IS DISTINCT FROM OLD.followers
       OR NEW.following IS DISTINCT FROM OLD.following
       OR NEW.ai_tokens_used IS DISTINCT FROM OLD.ai_tokens_used
       OR NEW.ai_images_generated IS DISTINCT FROM OLD.ai_images_generated
       OR NEW.downloads_today IS DISTINCT FROM OLD.downloads_today
       OR NEW.marketplace_uploads_today IS DISTINCT FROM OLD.marketplace_uploads_today
       OR NEW.chat_messages_today IS DISTINCT FROM OLD.chat_messages_today
       OR NEW.last_login IS DISTINCT FROM OLD.last_login
       OR NEW.last_seen IS DISTINCT FROM OLD.last_seen
       OR NEW.login_count IS DISTINCT FROM OLD.login_count
       OR NEW.is_online IS DISTINCT FROM OLD.is_online
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
        RAISE EXCEPTION 'Protected account fields cannot be changed from the profile editor.';
    END IF;

    IF NEW.account_status IS DISTINCT FROM OLD.account_status THEN
        RAISE EXCEPTION 'Account status can only be changed by an administrator.';
    END IF;

    IF NEW.deleted_at IS DISTINCT FROM OLD.deleted_at
       AND NOT (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL) THEN
        RAISE EXCEPTION 'A profile deactivation cannot be reversed by the account owner.';
    END IF;

    IF NEW.email IS DISTINCT FROM OLD.email
       AND NEW.email IS DISTINCT FROM (
           SELECT u.email
           FROM auth.users u
           WHERE u.id = v_user_id
       ) THEN
        RAISE EXCEPTION 'Email changes must be confirmed through Supabase Auth.';
    END IF;

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_profile_update() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS guard_profile_sensitive_fields ON public.profiles;
CREATE TRIGGER guard_profile_sensitive_fields
BEFORE UPDATE ON public.profiles
FOR EACH ROW
EXECUTE FUNCTION public.guard_profile_update();

DROP POLICY IF EXISTS profiles_select ON public.profiles;
DROP POLICY IF EXISTS profiles_insert ON public.profiles;
DROP POLICY IF EXISTS profiles_update ON public.profiles;
DROP POLICY IF EXISTS profiles_delete ON public.profiles;

CREATE POLICY profiles_select
ON public.profiles
FOR SELECT
USING (id = auth.uid() OR public.is_current_user_super_admin());

CREATE POLICY profiles_update
ON public.profiles
FOR UPDATE
USING (id = auth.uid() OR public.is_current_user_super_admin())
WITH CHECK (id = auth.uid() OR public.is_current_user_super_admin());

CREATE POLICY profiles_delete
ON public.profiles
FOR DELETE
USING (id = auth.uid() OR public.is_current_user_super_admin());

REVOKE INSERT ON TABLE public.profiles FROM anon, authenticated;
REVOKE SELECT ON TABLE public.profiles FROM anon;

-- These legacy views expose complete profiles and are not used by Msofi AI.
REVOKE ALL ON public.v_active_users, public.v_verified_users FROM anon, authenticated;

UPDATE storage.buckets
SET file_size_limit = 5242880,
    allowed_mime_types = ARRAY['image/jpeg', 'image/jpg', 'image/png', 'image/webp']
WHERE id = 'avatars';

DROP POLICY IF EXISTS "Authenticated Upload" ON storage.objects;
DROP POLICY IF EXISTS "Owner Update" ON storage.objects;
DROP POLICY IF EXISTS "Owner Delete" ON storage.objects;
DROP POLICY IF EXISTS "Owner Read Private Files" ON storage.objects;

CREATE POLICY "Authenticated Upload"
ON storage.objects
FOR INSERT
TO authenticated
WITH CHECK (
    owner = auth.uid()
    AND (storage.foldername(name))[1] = auth.uid()::TEXT
);

CREATE POLICY "Owner Update"
ON storage.objects
FOR UPDATE
TO authenticated
USING (
    owner = auth.uid()
    AND (storage.foldername(name))[1] = auth.uid()::TEXT
)
WITH CHECK (
    owner = auth.uid()
    AND (storage.foldername(name))[1] = auth.uid()::TEXT
);

CREATE POLICY "Owner Delete"
ON storage.objects
FOR DELETE
TO authenticated
USING (
    owner = auth.uid()
    AND (storage.foldername(name))[1] = auth.uid()::TEXT
);

CREATE POLICY "Owner Read Private Files"
ON storage.objects
FOR SELECT
TO authenticated
USING (
    bucket_id IN ('documents', 'chat', 'verification')
    AND owner = auth.uid()
    AND (storage.foldername(name))[1] = auth.uid()::TEXT
);

COMMIT;
