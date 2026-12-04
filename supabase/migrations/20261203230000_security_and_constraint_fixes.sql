/*
  # Security, RLS, and Constraint Fixes (2026-12-03)

  1. `public.spcc_plans`
     - Expand `spcc_plans_well_indices_in_range` CHECK constraint from 1..6 to
       1..10 so facilities with wells 7..10 can assign them to berms.

  2. `public.signature_tokens` & Mobile QR Signature RPCs
     - Ensure `public.signature_tokens` exists with RLS enabled and zero direct
       `anon` table access.
     - Provide `SECURITY DEFINER` RPCs `get_signature_token_by_token(text)` and
       `submit_mobile_signature(text, text)` so unauthenticated mobile devices
       scanning a desktop QR code can validate the single-use token and save the
       cropped PNG signature without exposing `signature_tokens` or
       `user_signatures` to `anon` table queries.

  3. `public.notification_preferences`
     - Drop the overly permissive `"Allow public unsubscribe by token"` policy
       (`USING (true) WITH CHECK (true)`) — public unsubscribes go through the
       `handle-unsubscribe` Edge Function using `service_role`.
     - Fix `"Account admins can view account notification preferences"` to use
       `public._can_manage_account_invitations(account_id)` instead of comparing
       `account_users.user_id` (`public.users.id`) to `auth.uid()`.

  4. `public.company_notification_settings`
     - Fix `SELECT`, `INSERT`, and `UPDATE` RLS policies that previously
       compared `account_users.user_id` (`public.users.id`) directly to
       `auth.uid()`, blocking account members and admins/agency owners from
       reading or saving company reminder intervals.

  Not applied automatically: paste into the Supabase SQL editor and run.
*/

-- 1. Expand spcc_plans assigned_well_indices CHECK constraint to 1..10
ALTER TABLE public.spcc_plans
  DROP CONSTRAINT IF EXISTS spcc_plans_well_indices_in_range;

ALTER TABLE public.spcc_plans
  ADD CONSTRAINT spcc_plans_well_indices_in_range
  CHECK (assigned_well_indices <@ ARRAY[1,2,3,4,5,6,7,8,9,10]);

COMMENT ON COLUMN public.spcc_plans.assigned_well_indices IS
  'Array of well ordinals (1..10) this plan covers. Corresponds to well_name_N / well_api_N on the facility. Empty = no wells assigned (UI alert).';

-- 2. Mobile QR signature_tokens table + SECURITY DEFINER RPCs
CREATE TABLE IF NOT EXISTS public.signature_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token text NOT NULL UNIQUE,
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  full_name text NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_signature_tokens_token
  ON public.signature_tokens(token);

CREATE INDEX IF NOT EXISTS idx_signature_tokens_user_account
  ON public.signature_tokens(user_id, account_id);

ALTER TABLE public.signature_tokens ENABLE ROW LEVEL SECURITY;

DO $drop_sig_token_policies$
DECLARE
  pol record;
BEGIN
  FOR pol IN
    SELECT policyname
    FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'signature_tokens'
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.signature_tokens', pol.policyname);
  END LOOP;
END;
$drop_sig_token_policies$;

REVOKE ALL ON public.signature_tokens FROM anon;
GRANT SELECT, INSERT ON public.signature_tokens TO authenticated;

CREATE POLICY "Users can create own signature tokens"
  ON public.signature_tokens
  FOR INSERT
  TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.users u
      WHERE u.id = signature_tokens.user_id
        AND u.auth_user_id = auth.uid()
    )
    AND public.user_has_account_access(signature_tokens.account_id)
  );

CREATE POLICY "Users can view own signature tokens"
  ON public.signature_tokens
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.users u
      WHERE u.id = signature_tokens.user_id
        AND u.auth_user_id = auth.uid()
    )
  );

DROP FUNCTION IF EXISTS public.get_signature_token_by_token(text);
CREATE OR REPLACE FUNCTION public.get_signature_token_by_token(p_token text)
RETURNS TABLE (
  full_name text,
  user_id uuid,
  account_id uuid
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
STABLE
AS $$
  SELECT st.full_name, st.user_id, st.account_id
  FROM public.signature_tokens st
  WHERE st.token = p_token
    AND st.used_at IS NULL
    AND st.expires_at > now()
    AND p_token IS NOT NULL
    AND length(p_token) >= 20
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.get_signature_token_by_token(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_signature_token_by_token(text) TO anon, authenticated;

DROP FUNCTION IF EXISTS public.submit_mobile_signature(text, text);
CREATE OR REPLACE FUNCTION public.submit_mobile_signature(
  p_token text,
  p_signature_data text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_token_row public.signature_tokens%ROWTYPE;
BEGIN
  IF p_token IS NULL OR length(p_token) < 20 THEN
    RAISE EXCEPTION 'Invalid signature token';
  END IF;

  IF p_signature_data IS NULL
     OR p_signature_data NOT LIKE 'data:image/png;base64,%'
     OR length(p_signature_data) > 2097152 THEN
    RAISE EXCEPTION 'Invalid signature image payload';
  END IF;

  SELECT *
  INTO v_token_row
  FROM public.signature_tokens
  WHERE token = p_token
    AND used_at IS NULL
    AND expires_at > now()
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'This signature link has expired or already been used';
  END IF;

  UPDATE public.signature_tokens
  SET used_at = now()
  WHERE id = v_token_row.id;

  INSERT INTO public.user_signatures (
    user_id,
    account_id,
    signature_name,
    signature_data,
    updated_at
  )
  VALUES (
    v_token_row.user_id,
    v_token_row.account_id,
    v_token_row.full_name,
    p_signature_data,
    now()
  )
  ON CONFLICT (user_id, account_id)
  DO UPDATE SET
    signature_name = EXCLUDED.signature_name,
    signature_data = EXCLUDED.signature_data,
    updated_at = now();

  UPDATE public.users
  SET signature_completed = true
  WHERE id = v_token_row.user_id;
END;
$$;

REVOKE ALL ON FUNCTION public.submit_mobile_signature(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.submit_mobile_signature(text, text) TO anon, authenticated;

-- 3. Harden notification_preferences RLS & fix admin view policy
DROP POLICY IF EXISTS "Allow public unsubscribe by token" ON public.notification_preferences;
REVOKE ALL ON public.notification_preferences FROM anon;

DROP POLICY IF EXISTS "Account admins can view account notification preferences" ON public.notification_preferences;
CREATE POLICY "Account admins can view account notification preferences"
  ON public.notification_preferences
  FOR SELECT
  TO authenticated
  USING (public._can_manage_account_invitations(account_id));

-- 4. Ensure company_notification_settings exists and fix RLS policies (auth.uid() vs public.users.id)
CREATE TABLE IF NOT EXISTS public.company_notification_settings (
  account_id uuid PRIMARY KEY REFERENCES public.accounts(id) ON DELETE CASCADE,
  spcc_plan_creation_reminders integer[] DEFAULT ARRAY[90, 60, 30, 15, 1],
  spcc_plan_renewal_reminders integer[] DEFAULT ARRAY[90, 60, 30, 15, 1],
  spcc_annual_inspection_reminders integer[] DEFAULT ARRAY[30, 14, 7, 1],
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);

ALTER TABLE public.company_notification_settings ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.update_company_notification_settings_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS company_notification_settings_updated_at ON public.company_notification_settings;
CREATE TRIGGER company_notification_settings_updated_at
  BEFORE UPDATE ON public.company_notification_settings
  FOR EACH ROW
  EXECUTE FUNCTION public.update_company_notification_settings_updated_at();

REVOKE ALL ON public.company_notification_settings FROM anon;
GRANT SELECT, INSERT, UPDATE ON public.company_notification_settings TO authenticated;

DROP POLICY IF EXISTS "Users can view company notification settings" ON public.company_notification_settings;
CREATE POLICY "Users can view company notification settings"
  ON public.company_notification_settings
  FOR SELECT
  TO authenticated
  USING (public.user_has_account_access(account_id));

DROP POLICY IF EXISTS "Account admins can insert company notification settings" ON public.company_notification_settings;
CREATE POLICY "Account admins can insert company notification settings"
  ON public.company_notification_settings
  FOR INSERT
  TO authenticated
  WITH CHECK (public._can_manage_account_invitations(account_id));

DROP POLICY IF EXISTS "Account admins can update company notification settings" ON public.company_notification_settings;
CREATE POLICY "Account admins can update company notification settings"
  ON public.company_notification_settings
  FOR UPDATE
  TO authenticated
  USING (public._can_manage_account_invitations(account_id))
  WITH CHECK (public._can_manage_account_invitations(account_id));
