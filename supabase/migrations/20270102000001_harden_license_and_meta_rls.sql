-- ====================================================================
-- Hardening Migration: Supabase RLS, RPC Permissions & Payment Integrity
-- Idempotent & re-runnable across fresh and existing environments.
-- ====================================================================

CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- --------------------------------------------------------------------
-- 1. Ensure license & payment tables and required columns exist
-- --------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.subscriptions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    plan_id VARCHAR(50) NOT NULL DEFAULT 'basic',
    status VARCHAR(20) NOT NULL DEFAULT 'active',
    max_devices INT NOT NULL DEFAULT 1,
    expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '30 days'),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT unique_user_subscription UNIQUE (user_id)
);

CREATE TABLE IF NOT EXISTS public.user_devices (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    hardware_id VARCHAR(128) NOT NULL,
    device_name VARCHAR(100) NOT NULL DEFAULT 'Unknown Device',
    os_info VARCHAR(100) DEFAULT '',
    status VARCHAR(20) NOT NULL DEFAULT 'active',
    last_active TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT unique_user_hwid UNIQUE (user_id, hardware_id)
);

CREATE TABLE IF NOT EXISTS public.payment_transactions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    order_code BIGINT NOT NULL UNIQUE,
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    amount NUMERIC(12, 2) NOT NULL,
    provider VARCHAR(20) NOT NULL DEFAULT 'payos',
    plan_id VARCHAR(50) NOT NULL DEFAULT 'pro',
    duration_days INT NOT NULL DEFAULT 30,
    status VARCHAR(20) NOT NULL DEFAULT 'pending',
    payment_url TEXT DEFAULT '',
    qr_code_url TEXT DEFAULT '',
    paid_at TIMESTAMPTZ,
    provider_tx_id TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Ensure columns exist on databases created from earlier schema versions
ALTER TABLE public.payment_transactions
    ADD COLUMN IF NOT EXISTS paid_at TIMESTAMPTZ;
ALTER TABLE public.payment_transactions
    ADD COLUMN IF NOT EXISTS provider_tx_id TEXT;

CREATE TABLE IF NOT EXISTS public.subscription_plans (
    id VARCHAR(50) PRIMARY KEY,
    name VARCHAR(100) NOT NULL,
    price NUMERIC(12, 2) NOT NULL,
    duration_days INT NOT NULL DEFAULT 30,
    max_devices INT NOT NULL DEFAULT 3,
    description TEXT DEFAULT '',
    badge_text VARCHAR(50) DEFAULT '',
    is_active BOOLEAN NOT NULL DEFAULT true,
    sort_order INT NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- --------------------------------------------------------------------
-- 2. Explicit RLS & least-privilege table grants across all 7 tables
-- --------------------------------------------------------------------

ALTER TABLE public.subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.subscription_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payment_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.meta_data_deletion_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.meta_tenant_pages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.meta_user_page_interactions ENABLE ROW LEVEL SECURITY;

-- Table 1: subscriptions (authenticated SELECT own row only)
REVOKE ALL ON TABLE public.subscriptions FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.subscriptions TO authenticated;
GRANT ALL ON TABLE public.subscriptions TO service_role;

DROP POLICY IF EXISTS "Users can view their own subscription" ON public.subscriptions;
CREATE POLICY "Users can view their own subscription"
    ON public.subscriptions FOR SELECT
    TO authenticated
    USING (auth.uid() = user_id);

-- Table 2: subscription_plans (public SELECT active plans only)
REVOKE ALL ON TABLE public.subscription_plans FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.subscription_plans TO anon, authenticated;
GRANT ALL ON TABLE public.subscription_plans TO service_role;

DROP POLICY IF EXISTS "Anyone can view active subscription plans" ON public.subscription_plans;
CREATE POLICY "Anyone can view active subscription plans"
    ON public.subscription_plans FOR SELECT
    TO anon, authenticated
    USING (is_active = true);

-- Table 3: user_devices (P0-3: revoke direct INSERT/UPDATE; registration via RPC only)
DROP POLICY IF EXISTS "Users can insert their own devices" ON public.user_devices;

REVOKE ALL ON TABLE public.user_devices FROM PUBLIC, anon, authenticated;
GRANT SELECT, DELETE ON TABLE public.user_devices TO authenticated;
GRANT ALL ON TABLE public.user_devices TO service_role;

DROP POLICY IF EXISTS "Users can view their own devices" ON public.user_devices;
CREATE POLICY "Users can view their own devices"
    ON public.user_devices FOR SELECT
    TO authenticated
    USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can delete/revoke their own devices" ON public.user_devices;
CREATE POLICY "Users can delete/revoke their own devices"
    ON public.user_devices FOR DELETE
    TO authenticated
    USING (auth.uid() = user_id);

-- Table 4: payment_transactions (P0-2: SELECT + guarded INSERT only; no client UPDATE/DELETE)
REVOKE ALL ON TABLE public.payment_transactions FROM PUBLIC, anon, authenticated;
REVOKE UPDATE, DELETE ON TABLE public.payment_transactions FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON TABLE public.payment_transactions TO authenticated;
GRANT ALL ON TABLE public.payment_transactions TO service_role;

DROP POLICY IF EXISTS "Users can view their own transactions" ON public.payment_transactions;
CREATE POLICY "Users can view their own transactions"
    ON public.payment_transactions FOR SELECT
    TO authenticated
    USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can insert their own transactions" ON public.payment_transactions;
CREATE POLICY "Users can insert their own transactions"
    ON public.payment_transactions FOR INSERT
    TO authenticated
    WITH CHECK (auth.uid() = user_id AND status = 'pending');

-- Table 5: meta_data_deletion_requests (service_role only)
REVOKE ALL ON TABLE public.meta_data_deletion_requests FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.meta_data_deletion_requests TO service_role;

-- Table 6: meta_tenant_pages (authenticated SELECT own tenant pages only)
REVOKE ALL ON TABLE public.meta_tenant_pages FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.meta_tenant_pages TO authenticated;
GRANT ALL ON TABLE public.meta_tenant_pages TO service_role;

DROP POLICY IF EXISTS "Tenants view own pages" ON public.meta_tenant_pages;
DROP POLICY IF EXISTS "Tenants read own pages" ON public.meta_tenant_pages;
CREATE POLICY "Tenants read own pages"
    ON public.meta_tenant_pages FOR SELECT
    TO authenticated
    USING (auth.uid() = tenant_id);

-- Table 7: meta_user_page_interactions (authenticated SELECT own tenant rows only)
REVOKE ALL ON TABLE public.meta_user_page_interactions FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.meta_user_page_interactions TO authenticated;
GRANT ALL ON TABLE public.meta_user_page_interactions TO service_role;

DROP POLICY IF EXISTS "Tenants read own interactions" ON public.meta_user_page_interactions;
CREATE POLICY "Tenants read own interactions"
    ON public.meta_user_page_interactions FOR SELECT
    TO authenticated
    USING (auth.uid() = tenant_id);

-- --------------------------------------------------------------------
-- 3. P0-2: Authoritative BEFORE INSERT trigger on payment_transactions
-- --------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.enforce_payment_transaction_integrity()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_plan RECORD;
BEGIN
    IF auth.role() IS DISTINCT FROM 'service_role' THEN
        IF auth.uid() IS NULL THEN
            RAISE EXCEPTION 'Unauthorized: user JWT required';
        END IF;

        NEW.user_id := auth.uid();
        NEW.status := 'pending';
        NEW.paid_at := NULL;
        NEW.provider_tx_id := NULL;

        IF NEW.provider IS NULL OR NEW.provider NOT IN ('sepay', 'payos') THEN
            RAISE EXCEPTION 'Invalid payment provider: %', COALESCE(NEW.provider, '<null>');
        END IF;

        -- Normalize legacy empty-string defaults to NULL before HTTPS validation
        IF NEW.qr_code_url = '' THEN
            NEW.qr_code_url := NULL;
        END IF;
        IF NEW.payment_url = '' THEN
            NEW.payment_url := NULL;
        END IF;

        IF NEW.qr_code_url IS NOT NULL AND NEW.qr_code_url !~ '^https://' THEN
            RAISE EXCEPTION 'Invalid qr_code_url: must start with https://';
        END IF;
        IF NEW.payment_url IS NOT NULL AND NEW.payment_url !~ '^https://' THEN
            RAISE EXCEPTION 'Invalid payment_url: must start with https://';
        END IF;

        SELECT price, duration_days
          INTO v_plan
          FROM public.subscription_plans
         WHERE id = NEW.plan_id
           AND is_active = TRUE;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Invalid or inactive subscription plan: %', COALESCE(NEW.plan_id, '<null>');
        END IF;

        NEW.amount := v_plan.price;
        NEW.duration_days := v_plan.duration_days;
    END IF;

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.enforce_payment_transaction_integrity() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enforce_payment_transaction_integrity() TO service_role;

DROP TRIGGER IF EXISTS trg_enforce_payment_transaction_integrity ON public.payment_transactions;
CREATE TRIGGER trg_enforce_payment_transaction_integrity
    BEFORE INSERT ON public.payment_transactions
    FOR EACH ROW
    EXECUTE FUNCTION public.enforce_payment_transaction_integrity();

-- --------------------------------------------------------------------
-- 4. Hardened License & Device RPCs (SET search_path = '' + row locks)
-- --------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.handle_new_user_subscription()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    INSERT INTO public.subscriptions (user_id, plan_id, max_devices, expires_at)
    VALUES (NEW.id, 'basic', 1, NOW() + INTERVAL '7 days')
    ON CONFLICT (user_id) DO NOTHING;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.handle_new_user_subscription() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trigger_on_auth_user_created ON auth.users;
CREATE TRIGGER trigger_on_auth_user_created
    AFTER INSERT ON auth.users
    FOR EACH ROW
    EXECUTE FUNCTION public.handle_new_user_subscription();

CREATE OR REPLACE FUNCTION public.check_or_register_device(
    p_hardware_id VARCHAR(128),
    p_device_name VARCHAR(100),
    p_os_info VARCHAR(100)
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_user_id UUID;
    v_sub RECORD;
    v_device RECORD;
    v_device_count INT;
BEGIN
    v_user_id := auth.uid();
    IF v_user_id IS NULL THEN
        RETURN json_build_object('allowed', false, 'reason', 'unauthenticated');
    END IF;

    -- Ensure a subscription row exists and lock it FOR UPDATE to serialize
    -- concurrent device registrations against max_devices.
    INSERT INTO public.subscriptions (user_id, plan_id, max_devices, expires_at)
    VALUES (v_user_id, 'basic', 1, NOW() + INTERVAL '7 days')
    ON CONFLICT (user_id) DO NOTHING;

    SELECT *
      INTO v_sub
      FROM public.subscriptions
     WHERE user_id = v_user_id
       FOR UPDATE;

    -- Check if subscription expired
    IF v_sub.expires_at < NOW() OR v_sub.status <> 'active' THEN
        RETURN json_build_object(
            'allowed', false,
            'reason', 'subscription_expired',
            'expires_at', v_sub.expires_at,
            'plan_id', v_sub.plan_id
        );
    END IF;

    -- Check existing device
    SELECT *
      INTO v_device
      FROM public.user_devices
     WHERE user_id = v_user_id
       AND hardware_id = p_hardware_id;

    IF FOUND THEN
        IF v_device.status = 'blocked' THEN
            RETURN json_build_object('allowed', false, 'reason', 'device_blocked');
        END IF;

        UPDATE public.user_devices
           SET last_active = NOW(),
               device_name = p_device_name,
               os_info = p_os_info
         WHERE id = v_device.id;

        RETURN json_build_object(
            'allowed', true,
            'reason', 'existing_device',
            'device_id', v_device.id,
            'plan_id', v_sub.plan_id,
            'expires_at', v_sub.expires_at,
            'max_devices', v_sub.max_devices
        );
    END IF;

    -- Device not registered yet: enforce max_devices under the locked subscription row
    SELECT COUNT(*)
      INTO v_device_count
      FROM public.user_devices
     WHERE user_id = v_user_id
       AND status = 'active';

    IF v_device_count >= v_sub.max_devices THEN
        RETURN json_build_object(
            'allowed', false,
            'reason', 'device_limit_exceeded',
            'current_devices', v_device_count,
            'max_devices', v_sub.max_devices,
            'plan_id', v_sub.plan_id
        );
    END IF;

    INSERT INTO public.user_devices (user_id, hardware_id, device_name, os_info, status, last_active)
    VALUES (v_user_id, p_hardware_id, p_device_name, p_os_info, 'active', NOW())
    RETURNING * INTO v_device;

    RETURN json_build_object(
        'allowed', true,
        'reason', 'device_registered',
        'device_id', v_device.id,
        'plan_id', v_sub.plan_id,
        'expires_at', v_sub.expires_at,
        'max_devices', v_sub.max_devices
    );
END;
$$;

REVOKE ALL ON FUNCTION public.check_or_register_device(VARCHAR, VARCHAR, VARCHAR) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.check_or_register_device(VARCHAR, VARCHAR, VARCHAR) TO authenticated, service_role;

-- --------------------------------------------------------------------
-- 5. P0-1: Hardened Payment Webhook RPCs (service_role only)
-- --------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.process_payment_webhook(
    p_order_code BIGINT,
    p_amount NUMERIC(12, 2),
    p_status VARCHAR(20)
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_tx RECORD;
    v_sub RECORD;
    v_new_expires TIMESTAMPTZ;
    v_max_devices INT;
BEGIN
    SELECT *
      INTO v_tx
      FROM public.payment_transactions
     WHERE order_code = p_order_code
       FOR UPDATE;

    IF NOT FOUND THEN
        RETURN json_build_object('success', false, 'reason', 'transaction_not_found');
    END IF;

    IF v_tx.status = 'completed' THEN
        RETURN json_build_object('success', true, 'reason', 'already_processed');
    END IF;

    IF v_tx.status <> 'pending' THEN
        RETURN json_build_object(
            'success', false,
            'reason', 'invalid_transaction_status',
            'status', v_tx.status
        );
    END IF;

    IF p_status IN ('PAID', 'completed') THEN
        IF NOT (p_amount IS NOT NULL AND p_amount >= v_tx.amount) THEN
            RETURN json_build_object(
                'success', false,
                'reason', 'insufficient_amount',
                'expected_amount', v_tx.amount,
                'received_amount', p_amount
            );
        END IF;

        UPDATE public.payment_transactions
           SET status = 'completed',
               paid_at = NOW(),
               updated_at = NOW()
         WHERE id = v_tx.id;

        INSERT INTO public.subscriptions (user_id, plan_id, max_devices, expires_at)
        VALUES (v_tx.user_id, 'basic', 1, NOW())
        ON CONFLICT (user_id) DO NOTHING;

        SELECT *
          INTO v_sub
          FROM public.subscriptions
         WHERE user_id = v_tx.user_id
           FOR UPDATE;

        IF v_sub.expires_at > NOW() THEN
            v_new_expires := v_sub.expires_at + (v_tx.duration_days || ' days')::INTERVAL;
        ELSE
            v_new_expires := NOW() + (v_tx.duration_days || ' days')::INTERVAL;
        END IF;

        SELECT max_devices
          INTO v_max_devices
          FROM public.subscription_plans
         WHERE id = v_tx.plan_id;

        IF v_max_devices IS NULL THEN
            v_max_devices := CASE
                WHEN v_tx.plan_id = 'enterprise' THEN 10
                WHEN v_tx.plan_id = 'pro' THEN 3
                ELSE 1
            END;
        END IF;

        UPDATE public.subscriptions
           SET plan_id = v_tx.plan_id,
               status = 'active',
               max_devices = v_max_devices,
               expires_at = v_new_expires,
               updated_at = NOW()
         WHERE user_id = v_tx.user_id;

        RETURN json_build_object(
            'success', true,
            'reason', 'subscription_extended',
            'order_code', p_order_code,
            'new_expires_at', v_new_expires
        );
    ELSE
        UPDATE public.payment_transactions
           SET status = 'failed',
               updated_at = NOW()
         WHERE id = v_tx.id;

        RETURN json_build_object('success', false, 'reason', 'payment_failed');
    END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.process_payment_webhook(BIGINT, NUMERIC, VARCHAR) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.process_payment_webhook(BIGINT, NUMERIC, VARCHAR) TO service_role;

-- Drop obsolete 4-argument overload if previously installed from older docs
DROP FUNCTION IF EXISTS public.payos_webhook_receiver(TEXT, TEXT, JSON, TEXT);

CREATE OR REPLACE FUNCTION public.payos_webhook_receiver(
    code TEXT DEFAULT NULL,
    "desc" TEXT DEFAULT NULL,
    success BOOLEAN DEFAULT NULL,
    data JSON DEFAULT NULL,
    signature TEXT DEFAULT NULL
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_order_code BIGINT;
    v_amount NUMERIC(12, 2);
    v_pay_code TEXT;
    v_result JSON;
BEGIN
    IF data IS NOT NULL THEN
        v_order_code := (data->>'orderCode')::BIGINT;
        v_amount := (data->>'amount')::NUMERIC(12, 2);
        v_pay_code := COALESCE(data->>'code', code, '00');
    ELSE
        v_pay_code := COALESCE(code, '00');
    END IF;

    IF v_order_code IS NULL THEN
        RETURN json_build_object('success', false, 'reason', 'missing_order_code');
    END IF;

    IF v_pay_code = '00' OR success = TRUE THEN
        v_result := public.process_payment_webhook(v_order_code, COALESCE(v_amount, 0), 'PAID');
    ELSE
        v_result := public.process_payment_webhook(v_order_code, COALESCE(v_amount, 0), 'FAILED');
    END IF;

    RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.payos_webhook_receiver(TEXT, TEXT, BOOLEAN, JSON, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.payos_webhook_receiver(TEXT, TEXT, BOOLEAN, JSON, TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.sepay_webhook_receiver(
    id BIGINT DEFAULT NULL,
    gateway TEXT DEFAULT NULL,
    "transactionDate" TEXT DEFAULT NULL,
    "accountNumber" TEXT DEFAULT NULL,
    "subAccount" TEXT DEFAULT NULL,
    code TEXT DEFAULT NULL,
    content TEXT DEFAULT NULL,
    "transferType" TEXT DEFAULT NULL,
    description TEXT DEFAULT NULL,
    "transferAmount" NUMERIC(12, 2) DEFAULT NULL,
    accumulated NUMERIC(12, 2) DEFAULT NULL,
    "referenceCode" TEXT DEFAULT NULL
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_order_code BIGINT;
    v_amount NUMERIC(12, 2);
    v_search_text TEXT;
    v_match TEXT[];
    v_result JSON;
BEGIN
    IF "transferType" IS NOT NULL AND "transferType" <> 'in' THEN
        RETURN json_build_object('success', true, 'reason', 'ignored_outgoing');
    END IF;

    v_amount := COALESCE("transferAmount", 0);
    v_search_text := COALESCE(code, '') || ' ' || COALESCE(content, '') || ' ' || COALESCE(description, '');
    v_match := regexp_matches(v_search_text, '\d{6,12}');

    IF v_match IS NULL OR array_length(v_match, 1) < 1 THEN
        RETURN json_build_object('success', false, 'reason', 'missing_order_code');
    END IF;

    v_order_code := v_match[1]::BIGINT;
    v_result := public.process_payment_webhook(v_order_code, v_amount, 'PAID');

    RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.sepay_webhook_receiver(BIGINT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, NUMERIC, NUMERIC, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sepay_webhook_receiver(BIGINT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, NUMERIC, NUMERIC, TEXT) TO service_role;

-- --------------------------------------------------------------------
-- 6. P0-5 & P1: Hardened Meta Compliance RPCs (SET search_path = '')
-- --------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.claim_device_deletion_tasks(
    p_device_id TEXT,
    p_device_secret TEXT,
    p_lease_seconds INT DEFAULT 300
)
RETURNS TABLE (
    id UUID,
    request_id UUID,
    page_id TEXT,
    user_id TEXT,
    lease_token TEXT,
    created_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_raw_token TEXT;
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Unauthorized: user JWT required';
    END IF;

    IF NOT EXISTS (
        SELECT 1
          FROM public.tenant_registered_devices
         WHERE tenant_id = auth.uid()
           AND device_id = p_device_id
           AND device_secret_hash = encode(extensions.digest(p_device_secret, 'sha256'), 'hex')
    ) THEN
        RAISE EXCEPTION 'Unauthorized: Invalid device credentials';
    END IF;

    UPDATE public.tenant_registered_devices
       SET last_seen_at = now()
     WHERE tenant_id = auth.uid()
       AND device_id = p_device_id;

    v_raw_token := encode(extensions.gen_random_bytes(32), 'hex');

    RETURN QUERY
    WITH candidate_tasks AS (
        SELECT t.id AS target_id
          FROM public.meta_device_deletion_tasks t
         WHERE t.tenant_id = auth.uid()
           AND t.device_id = p_device_id
           AND (
               t.status = 'pending'
               OR (
                   t.status = 'acknowledged'
                   AND t.acknowledged_at < now() - (COALESCE(p_lease_seconds, 300) || ' seconds')::INTERVAL
               )
           )
         ORDER BY t.created_at ASC
         LIMIT 10
           FOR UPDATE SKIP LOCKED
    ),
    updated_tasks AS (
        UPDATE public.meta_device_deletion_tasks t
           SET status = 'acknowledged',
               lease_token_hash = encode(extensions.digest(v_raw_token, 'sha256'), 'hex'),
               acknowledged_at = now(),
               updated_at = now()
          FROM candidate_tasks c
         WHERE t.id = c.target_id
     RETURNING t.id, t.request_id, t.page_id, t.user_id, t.created_at
    )
    SELECT u.id, u.request_id, u.page_id, u.user_id, v_raw_token, u.created_at
      FROM updated_tasks u;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_device_deletion_tasks(TEXT, TEXT, INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.claim_device_deletion_tasks(TEXT, TEXT, INT) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.complete_device_deletion_task(
    p_task_id UUID,
    p_device_id TEXT,
    p_device_secret TEXT,
    p_lease_token TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_req_id UUID;
    v_uncompleted_count INT;
    v_total_tasks INT;
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Unauthorized: user JWT required';
    END IF;

    IF NOT EXISTS (
        SELECT 1
          FROM public.tenant_registered_devices
         WHERE tenant_id = auth.uid()
           AND device_id = p_device_id
           AND device_secret_hash = encode(extensions.digest(p_device_secret, 'sha256'), 'hex')
    ) THEN
        RAISE EXCEPTION 'Unauthorized: Invalid device credentials';
    END IF;

    UPDATE public.meta_device_deletion_tasks
       SET status = 'completed',
           completed_at = now(),
           lease_token_hash = NULL,
           updated_at = now()
     WHERE id = p_task_id
       AND tenant_id = auth.uid()
       AND device_id = p_device_id
       AND status = 'acknowledged'
       AND lease_token_hash = encode(extensions.digest(p_lease_token, 'sha256'), 'hex')
    RETURNING request_id INTO v_req_id;

    IF v_req_id IS NULL THEN
        RETURN FALSE;
    END IF;

    INSERT INTO public.meta_compliance_audit_logs (request_id, tenant_id, device_id, action, details)
    VALUES (v_req_id, auth.uid(), p_device_id, 'device_task_completed', jsonb_build_object('task_id', p_task_id));

    SELECT COUNT(*), COUNT(*) FILTER (WHERE status <> 'completed')
      INTO v_total_tasks, v_uncompleted_count
      FROM public.meta_device_deletion_tasks
     WHERE request_id = v_req_id;

    IF v_uncompleted_count = 0 THEN
        UPDATE public.meta_data_deletion_requests
           SET status = 'completed',
               completed_at = now(),
               updated_at = now()
         WHERE id = v_req_id;

        INSERT INTO public.meta_compliance_audit_logs (request_id, tenant_id, device_id, action, details)
        VALUES (v_req_id, auth.uid(), p_device_id, 'request_fully_completed', jsonb_build_object('total_tasks', v_total_tasks));
    ELSE
        UPDATE public.meta_data_deletion_requests
           SET status = 'partially_completed',
               updated_at = now()
         WHERE id = v_req_id
           AND status <> 'completed';
    END IF;

    RETURN TRUE;
END;
$$;

REVOKE ALL ON FUNCTION public.complete_device_deletion_task(UUID, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.complete_device_deletion_task(UUID, TEXT, TEXT, TEXT) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.release_device_deletion_task(
    p_task_id UUID,
    p_device_id TEXT,
    p_device_secret TEXT,
    p_lease_token TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_req_id UUID;
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Unauthorized: user JWT required';
    END IF;

    IF NOT EXISTS (
        SELECT 1
          FROM public.tenant_registered_devices
         WHERE tenant_id = auth.uid()
           AND device_id = p_device_id
           AND device_secret_hash = encode(extensions.digest(p_device_secret, 'sha256'), 'hex')
    ) THEN
        RAISE EXCEPTION 'Unauthorized: Invalid device credentials';
    END IF;

    UPDATE public.meta_device_deletion_tasks
       SET status = 'pending',
           lease_token_hash = NULL,
           acknowledged_at = NULL,
           updated_at = now()
     WHERE id = p_task_id
       AND tenant_id = auth.uid()
       AND device_id = p_device_id
       AND status = 'acknowledged'
       AND lease_token_hash = encode(extensions.digest(p_lease_token, 'sha256'), 'hex')
    RETURNING request_id INTO v_req_id;

    IF v_req_id IS NOT NULL THEN
        INSERT INTO public.meta_compliance_audit_logs (request_id, tenant_id, device_id, action, details)
        VALUES (v_req_id, auth.uid(), p_device_id, 'device_task_released', jsonb_build_object('task_id', p_task_id));
        RETURN TRUE;
    END IF;

    RETURN FALSE;
END;
$$;

REVOKE ALL ON FUNCTION public.release_device_deletion_task(UUID, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.release_device_deletion_task(UUID, TEXT, TEXT, TEXT) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.register_or_heartbeat_device(
    p_device_id TEXT,
    p_device_secret TEXT,
    p_device_name TEXT DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_secret_hash TEXT;
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Unauthorized: user JWT required';
    END IF;

    v_secret_hash := encode(extensions.digest(p_device_secret, 'sha256'), 'hex');

    INSERT INTO public.tenant_registered_devices (tenant_id, device_id, device_secret_hash, device_name, last_seen_at)
    VALUES (auth.uid(), p_device_id, v_secret_hash, p_device_name, now())
    ON CONFLICT (tenant_id, device_id) DO UPDATE
       SET last_seen_at = now(),
           device_name = COALESCE(EXCLUDED.device_name, public.tenant_registered_devices.device_name)
     WHERE public.tenant_registered_devices.device_secret_hash = v_secret_hash;

    INSERT INTO public.meta_device_deletion_tasks (request_id, tenant_id, device_id, page_id, user_id, status, created_at, updated_at)
    SELECT t.request_id, t.tenant_id, p_device_id, t.page_id, t.user_id, 'pending', now(), now()
      FROM public.meta_tenant_deletion_tombstones t
     WHERE t.tenant_id = auth.uid()
    ON CONFLICT (request_id, tenant_id, device_id, page_id, user_id) DO NOTHING;

    RETURN TRUE;
END;
$$;

REVOKE ALL ON FUNCTION public.register_or_heartbeat_device(TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.register_or_heartbeat_device(TEXT, TEXT, TEXT) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.create_data_deletion_request_and_tasks(
    p_confirmation_code TEXT,
    p_meta_user_id TEXT,
    p_affected_pages JSONB
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_request_id UUID;
    v_item RECORD;
BEGIN
    INSERT INTO public.meta_data_deletion_requests (confirmation_code, user_id, status, created_at, updated_at)
    VALUES (p_confirmation_code, p_meta_user_id, 'processing', now(), now())
    RETURNING id INTO v_request_id;

    INSERT INTO public.meta_compliance_audit_logs (request_id, action, details)
    VALUES (v_request_id, 'request_created', jsonb_build_object('user_id', p_meta_user_id, 'affected_pages', p_affected_pages));

    FOR v_item IN
        SELECT
            (elem->>'tenant_id')::UUID AS tenant_id,
            elem->>'page_id' AS page_id,
            elem->>'psid' AS psid
          FROM jsonb_array_elements(p_affected_pages) AS elem
    LOOP
        INSERT INTO public.meta_tenant_deletion_tombstones (request_id, tenant_id, page_id, user_id, created_at)
        VALUES (v_request_id, v_item.tenant_id, v_item.page_id, v_item.psid, now())
        ON CONFLICT (tenant_id, page_id, user_id) DO NOTHING;

        INSERT INTO public.meta_device_deletion_tasks (request_id, tenant_id, device_id, page_id, user_id, status, created_at, updated_at)
        SELECT v_request_id, v_item.tenant_id, d.device_id, v_item.page_id, v_item.psid, 'pending', now(), now()
          FROM public.tenant_registered_devices d
         WHERE d.tenant_id = v_item.tenant_id
        ON CONFLICT (request_id, tenant_id, device_id, page_id, user_id) DO NOTHING;
    END LOOP;

    RETURN v_request_id;
END;
$$;

REVOKE ALL ON FUNCTION public.create_data_deletion_request_and_tasks(TEXT, TEXT, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_data_deletion_request_and_tasks(TEXT, TEXT, JSONB) TO service_role;
