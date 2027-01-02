-- ====================================================================
-- Drop Membership, Device-Lock & Billing Objects; Add Google User Profiles
-- Idempotent & re-runnable across fresh and existing environments.
-- Meta OAuth / Webhooks / Compliance tables, RLS, and RPCs are untouched.
-- ====================================================================

-- --------------------------------------------------------------------
-- 1. Drop legacy membership, device-limit, and payment triggers & RPCs
-- --------------------------------------------------------------------

DROP TRIGGER IF EXISTS trigger_on_auth_user_created ON auth.users;

DO $$
BEGIN
    IF to_regclass('public.payment_transactions') IS NOT NULL THEN
        DROP TRIGGER IF EXISTS trg_enforce_payment_transaction_integrity ON public.payment_transactions;
    END IF;
END $$;

DROP FUNCTION IF EXISTS public.handle_new_user_subscription();
DROP FUNCTION IF EXISTS public.check_or_register_device(VARCHAR, VARCHAR, VARCHAR);
DROP FUNCTION IF EXISTS public.process_payment_webhook(BIGINT, NUMERIC, VARCHAR);
DROP FUNCTION IF EXISTS public.payos_webhook_receiver(TEXT, TEXT, JSON, TEXT);
DROP FUNCTION IF EXISTS public.payos_webhook_receiver(TEXT, TEXT, BOOLEAN, JSON, TEXT);
DROP FUNCTION IF EXISTS public.sepay_webhook_receiver(BIGINT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, NUMERIC, NUMERIC, TEXT);
DROP FUNCTION IF EXISTS public.enforce_payment_transaction_integrity();

-- --------------------------------------------------------------------
-- 2. Drop legacy membership, device-limit, and payment tables
-- --------------------------------------------------------------------

DROP TABLE IF EXISTS public.payment_transactions CASCADE;
DROP TABLE IF EXISTS public.user_devices CASCADE;
DROP TABLE IF EXISTS public.subscriptions CASCADE;
DROP TABLE IF EXISTS public.subscription_plans CASCADE;

-- --------------------------------------------------------------------
-- 3. Create minimal Google Auth user profile table with strict RLS
-- --------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.user_profiles (
    id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
    email TEXT,
    full_name TEXT,
    avatar_url TEXT,
    provider TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_sign_in_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.user_profiles ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.user_profiles FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.user_profiles TO authenticated;
GRANT ALL ON TABLE public.user_profiles TO service_role;

DROP POLICY IF EXISTS "Users view own profile" ON public.user_profiles;
CREATE POLICY "Users view own profile"
    ON public.user_profiles FOR SELECT
    TO authenticated
    USING (auth.uid() = id);

-- --------------------------------------------------------------------
-- 4. Auto-sync trigger from auth.users into public.user_profiles
-- --------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.handle_google_user_profile()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    INSERT INTO public.user_profiles (
        id,
        email,
        full_name,
        avatar_url,
        provider,
        created_at,
        last_sign_in_at,
        updated_at
    )
    VALUES (
        NEW.id,
        NEW.email,
        COALESCE(NEW.raw_user_meta_data->>'full_name', NEW.raw_user_meta_data->>'name'),
        COALESCE(NEW.raw_user_meta_data->>'avatar_url', NEW.raw_user_meta_data->>'picture'),
        COALESCE(NEW.raw_app_meta_data->>'provider', 'google'),
        COALESCE(NEW.created_at, NOW()),
        NEW.last_sign_in_at,
        NOW()
    )
    ON CONFLICT (id) DO UPDATE
       SET email = COALESCE(EXCLUDED.email, public.user_profiles.email),
           full_name = COALESCE(EXCLUDED.full_name, public.user_profiles.full_name),
           avatar_url = COALESCE(EXCLUDED.avatar_url, public.user_profiles.avatar_url),
           provider = COALESCE(EXCLUDED.provider, public.user_profiles.provider),
           last_sign_in_at = COALESCE(EXCLUDED.last_sign_in_at, public.user_profiles.last_sign_in_at),
           updated_at = NOW();

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.handle_google_user_profile() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trigger_sync_google_user_profile ON auth.users;
CREATE TRIGGER trigger_sync_google_user_profile
    AFTER INSERT OR UPDATE OF last_sign_in_at, email, raw_user_meta_data ON auth.users
    FOR EACH ROW
    EXECUTE FUNCTION public.handle_google_user_profile();

-- --------------------------------------------------------------------
-- 5. Idempotent backfill for existing auth.users rows
-- --------------------------------------------------------------------

INSERT INTO public.user_profiles (
    id,
    email,
    full_name,
    avatar_url,
    provider,
    created_at,
    last_sign_in_at,
    updated_at
)
SELECT
    u.id,
    u.email,
    COALESCE(u.raw_user_meta_data->>'full_name', u.raw_user_meta_data->>'name'),
    COALESCE(u.raw_user_meta_data->>'avatar_url', u.raw_user_meta_data->>'picture'),
    COALESCE(u.raw_app_meta_data->>'provider', 'google'),
    COALESCE(u.created_at, NOW()),
    u.last_sign_in_at,
    NOW()
FROM auth.users u
ON CONFLICT (id) DO UPDATE
   SET email = COALESCE(EXCLUDED.email, public.user_profiles.email),
       full_name = COALESCE(EXCLUDED.full_name, public.user_profiles.full_name),
       avatar_url = COALESCE(EXCLUDED.avatar_url, public.user_profiles.avatar_url),
       provider = COALESCE(EXCLUDED.provider, public.user_profiles.provider),
       last_sign_in_at = COALESCE(EXCLUDED.last_sign_in_at, public.user_profiles.last_sign_in_at),
       updated_at = NOW();
