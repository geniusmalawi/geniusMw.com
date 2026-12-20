ALTER TYPE public.user_role ADD VALUE IF NOT EXISTS 'admin';
ALTER TYPE public.user_role ADD VALUE IF NOT EXISTS 'library_manager';
ALTER TYPE public.user_role ADD VALUE IF NOT EXISTS 'academic_manager';
ALTER TYPE public.user_role ADD VALUE IF NOT EXISTS 'support_admin';
ALTER TYPE public.user_role ADD VALUE IF NOT EXISTS 'analytics_viewer';

CREATE TABLE IF NOT EXISTS public.msofi_admin_permissions (
    user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
    permissions text[] NOT NULL DEFAULT '{}'::text[],
    granted_by uuid REFERENCES auth.users(id),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.msofi_admin_audit (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    actor_id uuid REFERENCES auth.users(id),
    action text NOT NULL,
    entity_type text NOT NULL,
    entity_id text,
    before_value jsonb,
    after_value jsonb,
    result text NOT NULL DEFAULT 'succeeded',
    correlation_id text,
    details jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS msofi_admin_audit_actor_idx
    ON public.msofi_admin_audit(actor_id, created_at DESC);
CREATE INDEX IF NOT EXISTS msofi_admin_audit_action_idx
    ON public.msofi_admin_audit(action, created_at DESC);

ALTER TABLE public.msofi_admin_permissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.msofi_admin_audit ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.msofi_admin_permissions FROM anon, authenticated;
REVOKE ALL ON public.msofi_admin_audit FROM anon, authenticated;
GRANT ALL ON public.msofi_admin_permissions, public.msofi_admin_audit TO service_role;
