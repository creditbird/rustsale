-- ====================================================================
-- RSALE - SUPABASE DATABASE SCHEMA (Idempotent & Re-runnable)
-- Google Auth User Profile Mirror & Strict Row Level Security
--
-- Note: Meta OAuth / Webhooks / Compliance tables, RLS, and RPCs are
-- managed by the versioned migrations in supabase/migrations/2026*.sql
-- and supabase/migrations/20270102000001_harden_license_and_meta_rls.sql.
-- ====================================================================

-- Enable UUID & Crypto Extensions
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- 1. USER PROFILES TABLE (Google Auth mirror synced from auth.users)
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

-- ====================================================================
-- ROW LEVEL SECURITY (RLS) POLICIES & LEAST-PRIVILEGE TABLE GRANTS
-- ====================================================================

ALTER TABLE public.user_profiles ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.user_profiles FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.user_profiles TO authenticated;
GRANT ALL ON TABLE public.user_profiles TO service_role;

DROP POLICY IF EXISTS "Users view own profile" ON public.user_profiles;
CREATE POLICY "Users view own profile"
    ON public.user_profiles FOR SELECT
    TO authenticated
    USING (auth.uid() = id);

-- ====================================================================
-- DATABASE FUNCTIONS & TRIGGERS
-- ====================================================================

-- Automatically mirror Google Auth users from auth.users into public.user_profiles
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

-- Idempotent backfill for existing auth.users rows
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
