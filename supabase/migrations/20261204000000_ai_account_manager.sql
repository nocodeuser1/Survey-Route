/*
  # Survey-Route AI Account Manager (2026-12-04)

  1. Per-account AI access toggles on `public.accounts`:
     - `ai_enabled_for_admins` (boolean, default `true`): allows `account_admin` members
       to use the AI Account Manager on this account.
     - `ai_enabled_for_users` (boolean, default `false`): allows regular `user` members
       to use the AI Account Manager on this account.
     (Agency owners & agency co-owners always retain access.)

  2. `public.ai_change_batches`:
     - Stores Preview & Approve mass-change proposals and exact pre-edit row snapshots
       (`before_rows`) so every applied AI batch has a 1-click Undo button.
     - RLS scoped to account membership (`public.user_has_account_access(account_id)`).

  3. `public.ai_excel_jobs`:
     - Tracks asynchronous Gemini Managed Agent (`antigravity-preview-09-2026` + `gemini-4-neon`)
       Excel dashboard builds and their private Storage paths.
     - RLS scoped to the creator within an account they can access.

  4. `public.get_ai_schema_catalog(p_account_id uuid)`:
     - Live Postgres schema introspection RPC so the AI automatically discovers every
       account-scoped table, column, type, nullability, and comment without hardcoded skills.
     - Excludes auth, billing, signature, and ownership-transfer tables.

  5. Private Storage bucket `ai-exports`:
     - Stores generated `.xlsx` Excel dashboards under `<account_id>/<job_id>/<filename>.xlsx`.
     - RLS restricts downloads/uploads to authenticated users with access to `<account_id>`.

  Not applied automatically: paste into the Supabase SQL editor and run.
*/

-- 1. Per-account AI access toggles
ALTER TABLE public.accounts
  ADD COLUMN IF NOT EXISTS ai_enabled_for_admins boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS ai_enabled_for_users boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.accounts.ai_enabled_for_admins IS
  'Whether account_admin members can use the Survey-Route AI Account Manager for this account (default true).';
COMMENT ON COLUMN public.accounts.ai_enabled_for_users IS
  'Whether regular user members can use the Survey-Route AI Account Manager for this account (default false).';

-- 2. Preview & Approve + 1-Click Undo batch audit table
CREATE TABLE IF NOT EXISTS public.ai_change_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  created_by_auth_id uuid NOT NULL,
  created_by_name text NOT NULL DEFAULT 'User',
  summary text NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'applied', 'cancelled', 'rolled_back')),
  operations jsonb NOT NULL DEFAULT '[]'::jsonb,
  preview_diff jsonb NOT NULL DEFAULT '[]'::jsonb,
  before_rows jsonb NOT NULL DEFAULT '[]'::jsonb,
  after_summary jsonb,
  row_count integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  applied_at timestamptz,
  rolled_back_at timestamptz
);

CREATE INDEX IF NOT EXISTS idx_ai_change_batches_account_created
  ON public.ai_change_batches(account_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_ai_change_batches_creator_status
  ON public.ai_change_batches(created_by_auth_id, status);

ALTER TABLE public.ai_change_batches ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.ai_change_batches FROM anon;
GRANT SELECT, INSERT, UPDATE ON public.ai_change_batches TO authenticated;

DROP POLICY IF EXISTS "Users can view own or admin account AI batches" ON public.ai_change_batches;
CREATE POLICY "Users can view own or admin account AI batches"
  ON public.ai_change_batches
  FOR SELECT
  TO authenticated
  USING (
    public.user_has_account_access(account_id)
    AND (
      created_by_auth_id = (SELECT auth.uid())
      OR public.can_manage_account(account_id)
    )
  );

DROP POLICY IF EXISTS "Users can create own AI batches in accessible accounts" ON public.ai_change_batches;
CREATE POLICY "Users can create own AI batches in accessible accounts"
  ON public.ai_change_batches
  FOR INSERT
  TO authenticated
  WITH CHECK (
    public.user_has_account_access(account_id)
    AND created_by_auth_id = (SELECT auth.uid())
  );

DROP POLICY IF EXISTS "Users can update own or admin account AI batches" ON public.ai_change_batches;
CREATE POLICY "Users can update own or admin account AI batches"
  ON public.ai_change_batches
  FOR UPDATE
  TO authenticated
  USING (
    public.user_has_account_access(account_id)
    AND (
      created_by_auth_id = (SELECT auth.uid())
      OR public.can_manage_account(account_id)
    )
  )
  WITH CHECK (
    public.user_has_account_access(account_id)
    AND (
      created_by_auth_id = (SELECT auth.uid())
      OR public.can_manage_account(account_id)
    )
  );

-- 3. Async Managed-Agent Excel dashboard jobs table
CREATE TABLE IF NOT EXISTS public.ai_excel_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  created_by_auth_id uuid NOT NULL,
  title text NOT NULL,
  filename text NOT NULL,
  interaction_id text NOT NULL,
  environment_id text,
  status text NOT NULL DEFAULT 'building'
    CHECK (status IN ('building', 'ready', 'failed')),
  storage_path text,
  size_bytes bigint,
  error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);

CREATE INDEX IF NOT EXISTS idx_ai_excel_jobs_account_created
  ON public.ai_excel_jobs(account_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_ai_excel_jobs_creator_status
  ON public.ai_excel_jobs(created_by_auth_id, status);

ALTER TABLE public.ai_excel_jobs ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.ai_excel_jobs FROM anon;
GRANT SELECT, INSERT, UPDATE ON public.ai_excel_jobs TO authenticated;

DROP POLICY IF EXISTS "Users can view own AI Excel jobs" ON public.ai_excel_jobs;
CREATE POLICY "Users can view own AI Excel jobs"
  ON public.ai_excel_jobs
  FOR SELECT
  TO authenticated
  USING (
    public.user_has_account_access(account_id)
    AND (
      created_by_auth_id = (SELECT auth.uid())
      OR public.can_manage_account(account_id)
    )
  );

DROP POLICY IF EXISTS "Users can create own AI Excel jobs" ON public.ai_excel_jobs;
CREATE POLICY "Users can create own AI Excel jobs"
  ON public.ai_excel_jobs
  FOR INSERT
  TO authenticated
  WITH CHECK (
    public.user_has_account_access(account_id)
    AND created_by_auth_id = (SELECT auth.uid())
  );

DROP POLICY IF EXISTS "Users can update own AI Excel jobs" ON public.ai_excel_jobs;
CREATE POLICY "Users can update own AI Excel jobs"
  ON public.ai_excel_jobs
  FOR UPDATE
  TO authenticated
  USING (
    public.user_has_account_access(account_id)
    AND (
      created_by_auth_id = (SELECT auth.uid())
      OR public.can_manage_account(account_id)
    )
  )
  WITH CHECK (
    public.user_has_account_access(account_id)
    AND (
      created_by_auth_id = (SELECT auth.uid())
      OR public.can_manage_account(account_id)
    )
  );

-- 4. Live schema introspection RPC for zero-hardcoded-skills AI visibility
DROP FUNCTION IF EXISTS public.get_ai_schema_catalog(uuid);
CREATE OR REPLACE FUNCTION public.get_ai_schema_catalog(p_account_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_can_manage boolean;
  v_tables jsonb;
BEGIN
  IF NOT public.user_has_account_access(p_account_id) THEN
    RAISE EXCEPTION 'Access denied for account %', p_account_id USING ERRCODE = '42501';
  END IF;

  v_can_manage := public.can_manage_account(p_account_id);

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'table', t.table_name,
        'description', obj_description(('public.' || quote_ident(t.table_name))::regclass, 'pg_class'),
        'columns', (
          SELECT COALESCE(
            jsonb_agg(
              jsonb_build_object(
                'name', c.column_name,
                'type', c.udt_name,
                'nullable', (c.is_nullable = 'YES'),
                'default', c.column_default,
                'comment', col_description(('public.' || quote_ident(t.table_name))::regclass, c.ordinal_position)
              )
              ORDER BY c.ordinal_position
            ),
            '[]'::jsonb
          )
          FROM information_schema.columns c
          WHERE c.table_schema = 'public'
            AND c.table_name = t.table_name
        )
      )
      ORDER BY t.table_name
    ),
    '[]'::jsonb
  )
  INTO v_tables
  FROM information_schema.tables t
  WHERE t.table_schema = 'public'
    AND t.table_type = 'BASE TABLE'
    AND t.table_name NOT IN (
      'users',
      'agencies',
      'agency_co_owners',
      'agency_ownership_transfers',
      'account_users',
      'invitations',
      'user_invitations',
      'pending_signup_requests',
      'signature_tokens',
      'user_signatures',
      'team_signatures',
      'stripe_customers',
      'stripe_orders',
      'stripe_subscriptions',
      'ai_change_batches',
      'ai_excel_jobs'
    );

  RETURN jsonb_build_object(
    'account_id', p_account_id,
    'is_admin', v_can_manage,
    'tables', v_tables
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_ai_schema_catalog(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_ai_schema_catalog(uuid) TO authenticated;

-- 5. Private Storage bucket `ai-exports` for generated Excel dashboards
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'ai-exports',
  'ai-exports',
  false,
  52428800,
  ARRAY[
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'text/csv',
    'application/pdf'
  ]
)
ON CONFLICT (id) DO NOTHING;

DROP POLICY IF EXISTS "Account members can read AI exports" ON storage.objects;
CREATE POLICY "Account members can read AI exports"
  ON storage.objects
  FOR SELECT
  TO authenticated
  USING (
    bucket_id = 'ai-exports'
    AND (storage.foldername(name))[1] ~ '^[0-9a-fA-F-]{36}$'
    AND public.user_has_account_access(((storage.foldername(name))[1])::uuid)
  );

DROP POLICY IF EXISTS "Account members can upload AI exports" ON storage.objects;
CREATE POLICY "Account members can upload AI exports"
  ON storage.objects
  FOR INSERT
  TO authenticated
  WITH CHECK (
    bucket_id = 'ai-exports'
    AND (storage.foldername(name))[1] ~ '^[0-9a-fA-F-]{36}$'
    AND public.user_has_account_access(((storage.foldername(name))[1])::uuid)
  );

DROP POLICY IF EXISTS "Account members can update AI exports" ON storage.objects;
CREATE POLICY "Account members can update AI exports"
  ON storage.objects
  FOR UPDATE
  TO authenticated
  USING (
    bucket_id = 'ai-exports'
    AND (storage.foldername(name))[1] ~ '^[0-9a-fA-F-]{36}$'
    AND public.user_has_account_access(((storage.foldername(name))[1])::uuid)
  )
  WITH CHECK (
    bucket_id = 'ai-exports'
    AND (storage.foldername(name))[1] ~ '^[0-9a-fA-F-]{36}$'
    AND public.user_has_account_access(((storage.foldername(name))[1])::uuid)
  );
