/*
  # Per-User Multi-State & Per-Mode Access Control

  Adds fine-grained, per-user state and mode access controls on `account_users`
  and `user_invitations`:
    - `allowed_states text[] DEFAULT NULL`
        NULL = all states (always enforced for agency admins & account_admins).
        Non-null uppercase 2-letter codes (e.g. ARRAY['OK'] or ARRAY['TX','NM'])
        restrict a regular `user` to only those states at the database RLS layer.
    - `allowed_modes text[] DEFAULT NULL`
        NULL = all modes (always enforced for agency admins & account_admins).
        Non-null mode keys (e.g. ARRAY['ldar'], or subset of 'ldar', 'spcc_plan',
        'spcc_inspection', and custom survey_type UUIDs) control which app modes
        a regular `user` can access.

  Also updates:
    - `user_can_access_facility_state(account_id, state_code)` &
      `user_can_access_facility_id(account_id, facility_id)` RLS helpers
    - RLS policies on `facilities`, `ldar_surveys`, `ldar_leaks`, `inspections`,
      and `spcc_plans` to enforce per-user `allowed_states`
    - `accept_user_invitation` to copy `allowed_states` & `allowed_modes` from
      `user_invitations` onto `account_users`
    - `get_account_team_members` to return `allowed_states` & `allowed_modes`
    - `update_account_member_access` RPC for admins to toggle states & modes per user
*/

-- 1. Columns on account_users and user_invitations ---------------------------
ALTER TABLE public.account_users
  ADD COLUMN IF NOT EXISTS allowed_states text[] DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS allowed_modes text[] DEFAULT NULL;

ALTER TABLE public.user_invitations
  ADD COLUMN IF NOT EXISTS allowed_states text[] DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS allowed_modes text[] DEFAULT NULL;

COMMENT ON COLUMN public.account_users.allowed_states IS
  'NULL = all states (admins always see all states). Non-null uppercase 2-letter state codes restrict non-admin users to those states.';
COMMENT ON COLUMN public.account_users.allowed_modes IS
  'NULL = all modes (admins always see all modes). Non-null mode keys (e.g. ldar, spcc_plan, spcc_inspection) restrict non-admin users to those modes.';

-- Index for fast state-scoped RLS filtering
CREATE INDEX IF NOT EXISTS idx_facilities_account_state
  ON public.facilities (account_id, state_code);

-- 2. RLS Helper Functions ----------------------------------------------------
CREATE OR REPLACE FUNCTION public.user_can_access_facility_state(
  p_account_id uuid,
  p_state_code text
)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid uuid;
BEGIN
  v_uid := auth.uid();
  IF v_uid IS NULL THEN
    RETURN false;
  END IF;

  -- Agency owners / co-owners always have full state access across agency accounts
  IF EXISTS (
    SELECT 1
    FROM public.accounts a
    WHERE a.id = p_account_id
      AND public._is_agency_admin(a.agency_id)
  ) THEN
    RETURN true;
  END IF;

  -- Account members: account_admins & NULL allowed_states see all states;
  -- restricted users only see rows matching their allowed_states array.
  RETURN EXISTS (
    SELECT 1
    FROM public.account_users au
    JOIN public.users u ON u.id = au.user_id
    WHERE au.account_id = p_account_id
      AND u.auth_user_id = v_uid
      AND (
        au.role = 'account_admin'
        OR au.allowed_states IS NULL
        OR (
          p_state_code IS NOT NULL
          AND upper(trim(p_state_code)) = ANY(au.allowed_states)
        )
      )
  );
END;
$$;

REVOKE ALL ON FUNCTION public.user_can_access_facility_state(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.user_can_access_facility_state(uuid, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.user_can_access_facility_id(
  p_account_id uuid,
  p_facility_id uuid
)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_state_code text;
  v_fac_account_id uuid;
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN false;
  END IF;

  IF p_facility_id IS NULL THEN
    RETURN public.user_has_account_access(p_account_id);
  END IF;

  SELECT f.account_id, f.state_code
  INTO v_fac_account_id, v_state_code
  FROM public.facilities f
  WHERE f.id = p_facility_id;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  IF p_account_id IS NOT NULL AND v_fac_account_id IS DISTINCT FROM p_account_id THEN
    RETURN false;
  END IF;

  RETURN public.user_can_access_facility_state(v_fac_account_id, v_state_code);
END;
$$;

REVOKE ALL ON FUNCTION public.user_can_access_facility_id(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.user_can_access_facility_id(uuid, uuid) TO authenticated;

-- 3. Enforce per-user state scoping in RLS policies --------------------------

-- facilities
DROP POLICY IF EXISTS "Users can view facilities" ON public.facilities;
CREATE POLICY "Users can view facilities" ON public.facilities
  FOR SELECT TO authenticated
  USING (public.user_can_access_facility_state(account_id, state_code));

DROP POLICY IF EXISTS "Users can insert facilities" ON public.facilities;
CREATE POLICY "Users can insert facilities" ON public.facilities
  FOR INSERT TO authenticated
  WITH CHECK (public.user_can_access_facility_state(account_id, state_code));

DROP POLICY IF EXISTS "Users can update facilities" ON public.facilities;
CREATE POLICY "Users can update facilities" ON public.facilities
  FOR UPDATE TO authenticated
  USING (public.user_can_access_facility_state(account_id, state_code))
  WITH CHECK (public.user_can_access_facility_state(account_id, state_code));

DROP POLICY IF EXISTS "Users can delete facilities" ON public.facilities;
CREATE POLICY "Users can delete facilities" ON public.facilities
  FOR DELETE TO authenticated
  USING (public.user_can_access_facility_state(account_id, state_code));

-- ldar_surveys
DROP POLICY IF EXISTS "Users can view ldar surveys for accessible accounts" ON public.ldar_surveys;
CREATE POLICY "Users can view ldar surveys for accessible accounts" ON public.ldar_surveys
  FOR SELECT TO authenticated
  USING (
    public.ldar_can_access_survey(account_id, status, created_by)
    AND public.user_can_access_facility_id(account_id, facility_id)
  );

DROP POLICY IF EXISTS "Users can insert ldar surveys for accessible accounts" ON public.ldar_surveys;
CREATE POLICY "Users can insert ldar surveys for accessible accounts" ON public.ldar_surveys
  FOR INSERT TO authenticated
  WITH CHECK (public.user_can_access_facility_id(account_id, facility_id));

DROP POLICY IF EXISTS "Users can update ldar surveys for accessible accounts" ON public.ldar_surveys;
CREATE POLICY "Users can update ldar surveys for accessible accounts" ON public.ldar_surveys
  FOR UPDATE TO authenticated
  USING (
    public.ldar_can_access_survey(account_id, status, created_by)
    AND public.user_can_access_facility_id(account_id, facility_id)
  )
  WITH CHECK (
    public.ldar_can_access_survey(account_id, status, created_by)
    AND public.user_can_access_facility_id(account_id, facility_id)
  );

DROP POLICY IF EXISTS "Users can delete ldar surveys for accessible accounts" ON public.ldar_surveys;
CREATE POLICY "Users can delete ldar surveys for accessible accounts" ON public.ldar_surveys
  FOR DELETE TO authenticated
  USING (
    public.ldar_can_access_survey(account_id, status, created_by)
    AND public.user_can_access_facility_id(account_id, facility_id)
  );

-- ldar_leaks
DROP POLICY IF EXISTS "Users can view ldar leaks for accessible accounts" ON public.ldar_leaks;
CREATE POLICY "Users can view ldar leaks for accessible accounts" ON public.ldar_leaks
  FOR SELECT TO authenticated
  USING (public.user_can_access_facility_id(account_id, facility_id));

DROP POLICY IF EXISTS "Users can insert ldar leaks for accessible accounts" ON public.ldar_leaks;
CREATE POLICY "Users can insert ldar leaks for accessible accounts" ON public.ldar_leaks
  FOR INSERT TO authenticated
  WITH CHECK (public.user_can_access_facility_id(account_id, facility_id));

DROP POLICY IF EXISTS "Users can update ldar leaks for accessible accounts" ON public.ldar_leaks;
CREATE POLICY "Users can update ldar leaks for accessible accounts" ON public.ldar_leaks
  FOR UPDATE TO authenticated
  USING (public.user_can_access_facility_id(account_id, facility_id))
  WITH CHECK (public.user_can_access_facility_id(account_id, facility_id));

DROP POLICY IF EXISTS "Users can delete ldar leaks for accessible accounts" ON public.ldar_leaks;
CREATE POLICY "Users can delete ldar leaks for accessible accounts" ON public.ldar_leaks
  FOR DELETE TO authenticated
  USING (public.user_can_access_facility_id(account_id, facility_id));

-- inspections
DROP POLICY IF EXISTS "Account members can manage inspections" ON public.inspections;
CREATE POLICY "Account members can manage inspections" ON public.inspections
  FOR ALL TO authenticated
  USING (public.user_can_access_facility_id(account_id, facility_id))
  WITH CHECK (public.user_can_access_facility_id(account_id, facility_id));

-- spcc_plans
DROP POLICY IF EXISTS "Users can view spcc plans for accessible facilities" ON public.spcc_plans;
CREATE POLICY "Users can view spcc plans for accessible facilities" ON public.spcc_plans
  FOR SELECT TO authenticated
  USING (public.user_can_access_facility_id(NULL, facility_id));

DROP POLICY IF EXISTS "Users can insert spcc plans for accessible facilities" ON public.spcc_plans;
CREATE POLICY "Users can insert spcc plans for accessible facilities" ON public.spcc_plans
  FOR INSERT TO authenticated
  WITH CHECK (public.user_can_access_facility_id(NULL, facility_id));

DROP POLICY IF EXISTS "Users can update spcc plans for accessible facilities" ON public.spcc_plans;
CREATE POLICY "Users can update spcc plans for accessible facilities" ON public.spcc_plans
  FOR UPDATE TO authenticated
  USING (public.user_can_access_facility_id(NULL, facility_id))
  WITH CHECK (public.user_can_access_facility_id(NULL, facility_id));

DROP POLICY IF EXISTS "Users can delete spcc plans for accessible facilities" ON public.spcc_plans;
CREATE POLICY "Users can delete spcc plans for accessible facilities" ON public.spcc_plans
  FOR DELETE TO authenticated
  USING (public.user_can_access_facility_id(NULL, facility_id));

-- 4. Update accept_user_invitation to propagate allowed_states & allowed_modes
CREATE OR REPLACE FUNCTION public.accept_user_invitation(invitation_token text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_invitation record;
  v_caller_email text;
  v_profile_id uuid;
  v_existing_profile_auth_id uuid;
  v_already_member boolean;
  v_full_name text;
  v_eff_states text[];
  v_eff_modes text[];
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication is required';
  END IF;

  v_caller_email := lower(coalesce(auth.jwt()->>'email', ''));
  IF v_caller_email = '' THEN
    RAISE EXCEPTION 'Authenticated email is missing';
  END IF;

  SELECT ui.id, lower(ui.email) AS email, ui.account_id, ui.role, ui.invited_by,
         ui.allowed_states, ui.allowed_modes
  INTO v_invitation
  FROM public.user_invitations ui
  WHERE ui.token = invitation_token
    AND ui.status = 'pending'
    AND ui.expires_at > now()
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invitation is invalid, expired, or already used';
  END IF;

  IF v_invitation.email <> v_caller_email THEN
    RAISE EXCEPTION 'Sign in with the email address that received this invitation';
  END IF;

  SELECT u.id
  INTO v_profile_id
  FROM public.users u
  WHERE u.auth_user_id = auth.uid()
  LIMIT 1;

  IF v_profile_id IS NULL THEN
    SELECT u.id, u.auth_user_id
    INTO v_profile_id, v_existing_profile_auth_id
    FROM public.users u
    WHERE lower(u.email) = v_caller_email
    LIMIT 1;

    IF v_profile_id IS NOT NULL AND v_existing_profile_auth_id IS NOT NULL
       AND v_existing_profile_auth_id <> auth.uid() THEN
      RAISE EXCEPTION 'This email is linked to a different sign-in account';
    END IF;

    IF v_profile_id IS NOT NULL THEN
      UPDATE public.users
      SET auth_user_id = auth.uid()
      WHERE id = v_profile_id
        AND auth_user_id IS NULL;
    ELSE
      v_full_name := coalesce(
        nullif(auth.jwt()->'user_metadata'->>'full_name', ''),
        split_part(v_caller_email, '@', 1)
      );

      INSERT INTO public.users (auth_user_id, email, full_name, is_agency_owner)
      VALUES (auth.uid(), v_caller_email, v_full_name, false)
      RETURNING id INTO v_profile_id;
    END IF;
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM public.account_users au
    WHERE au.account_id = v_invitation.account_id
      AND au.user_id = v_profile_id
  ) INTO v_already_member;

  -- Admins always get NULL (all states / all modes)
  v_eff_states := CASE WHEN v_invitation.role = 'account_admin' THEN NULL ELSE v_invitation.allowed_states END;
  v_eff_modes  := CASE WHEN v_invitation.role = 'account_admin' THEN NULL ELSE v_invitation.allowed_modes END;

  INSERT INTO public.account_users (account_id, user_id, role, invited_by, joined_at, allowed_states, allowed_modes)
  VALUES (
    v_invitation.account_id,
    v_profile_id,
    v_invitation.role,
    v_invitation.invited_by,
    now(),
    v_eff_states,
    v_eff_modes
  )
  ON CONFLICT (account_id, user_id) DO UPDATE
  SET role = EXCLUDED.role,
      invited_by = EXCLUDED.invited_by,
      allowed_states = EXCLUDED.allowed_states,
      allowed_modes = EXCLUDED.allowed_modes;

  UPDATE public.user_invitations
  SET status = 'accepted'
  WHERE id = v_invitation.id;

  RETURN jsonb_build_object(
    'success', true,
    'account_id', v_invitation.account_id,
    'role', v_invitation.role,
    'already_member', v_already_member
  );
END;
$$;

-- 5. Update get_account_team_members to include allowed_states & allowed_modes
DROP FUNCTION IF EXISTS public.get_account_team_members(uuid);
CREATE FUNCTION public.get_account_team_members(target_account_id uuid)
RETURNS TABLE(
  user_id uuid,
  email text,
  full_name text,
  role text,
  signature_completed boolean,
  joined_at timestamp with time zone,
  last_sign_in_at timestamp with time zone,
  is_agency_owner boolean,
  allowed_states text[],
  allowed_modes text[]
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT public._can_manage_account_invitations(target_account_id) THEN
    RAISE EXCEPTION 'Not authorized to view this account team';
  END IF;

  RETURN QUERY
  SELECT
    u.id,
    u.email,
    u.full_name,
    au.role,
    coalesce(u.signature_completed, false),
    au.joined_at,
    auth_user.last_sign_in_at,
    (
      lower(u.email) = lower(ag.owner_email)
      OR EXISTS (
        SELECT 1
        FROM public.agency_co_owners co
        WHERE co.agency_id = a.agency_id
          AND co.user_id = u.id
      )
    ) AS is_agency_owner,
    au.allowed_states,
    au.allowed_modes
  FROM public.users u
  JOIN public.account_users au ON au.user_id = u.id
  JOIN public.accounts a ON a.id = au.account_id
  JOIN public.agencies ag ON ag.id = a.agency_id
  LEFT JOIN auth.users auth_user ON auth_user.id = u.auth_user_id
  WHERE au.account_id = target_account_id;
END;
$$;

REVOKE ALL ON FUNCTION public.get_account_team_members(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_account_team_members(uuid) TO authenticated;

-- 6. New RPC: update_account_member_access -----------------------------------
CREATE OR REPLACE FUNCTION public.update_account_member_access(
  target_account_id uuid,
  target_user_id uuid,
  new_allowed_states text[] DEFAULT NULL,
  new_allowed_modes text[] DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_agency_id uuid;
  v_owner_email text;
  v_target_email text;
  v_target_role text;
  v_clean_states text[];
  v_clean_modes text[];
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication is required';
  END IF;

  IF NOT public._can_manage_account_invitations(target_account_id) THEN
    RAISE EXCEPTION 'Not authorized to manage this account';
  END IF;

  SELECT a.agency_id, ag.owner_email
  INTO v_agency_id, v_owner_email
  FROM public.accounts a
  JOIN public.agencies ag ON ag.id = a.agency_id
  WHERE a.id = target_account_id;

  SELECT u.email, au.role
  INTO v_target_email, v_target_role
  FROM public.account_users au
  JOIN public.users u ON u.id = au.user_id
  WHERE au.account_id = target_account_id
    AND au.user_id = target_user_id;

  IF v_target_email IS NULL THEN
    RAISE EXCEPTION 'Account member not found';
  END IF;

  IF lower(v_target_email) = lower(v_owner_email)
     OR EXISTS (
       SELECT 1
       FROM public.agency_co_owners co
       WHERE co.agency_id = v_agency_id
         AND co.user_id = target_user_id
     )
  THEN
    RAISE EXCEPTION 'Agency owners always have full state and mode access';
  END IF;

  -- Admins always retain full state/mode access
  IF v_target_role = 'account_admin' THEN
    v_clean_states := NULL;
    v_clean_modes := NULL;
  ELSE
    IF new_allowed_states IS NULL THEN
      v_clean_states := NULL;
    ELSE
      SELECT array_agg(DISTINCT upper(trim(s)) ORDER BY upper(trim(s)))
      INTO v_clean_states
      FROM unnest(new_allowed_states) AS s
      WHERE trim(s) <> '';
    END IF;

    IF new_allowed_modes IS NULL THEN
      v_clean_modes := NULL;
    ELSE
      SELECT array_agg(DISTINCT trim(m) ORDER BY trim(m))
      INTO v_clean_modes
      FROM unnest(new_allowed_modes) AS m
      WHERE trim(m) <> '';
    END IF;
  END IF;

  UPDATE public.account_users
  SET allowed_states = v_clean_states,
      allowed_modes = v_clean_modes
  WHERE account_id = target_account_id
    AND user_id = target_user_id;

  RETURN jsonb_build_object(
    'success', true,
    'allowed_states', v_clean_states,
    'allowed_modes', v_clean_modes
  );
END;
$$;

REVOKE ALL ON FUNCTION public.update_account_member_access(uuid, uuid, text[], text[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_account_member_access(uuid, uuid, text[], text[]) TO authenticated;

-- Also clear any restrictions when a member is promoted to account_admin
CREATE OR REPLACE FUNCTION public.update_account_member_role(
  target_account_id uuid,
  target_user_id uuid,
  new_role text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_agency_id uuid;
  v_caller_user_id uuid;
  v_target_email text;
  v_owner_email text;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication is required';
  END IF;

  IF new_role NOT IN ('account_admin', 'user') THEN
    RAISE EXCEPTION 'Invalid account role';
  END IF;

  IF NOT public._can_manage_account_invitations(target_account_id) THEN
    RAISE EXCEPTION 'Not authorized to manage this account';
  END IF;

  SELECT a.agency_id, ag.owner_email
  INTO v_agency_id, v_owner_email
  FROM public.accounts a
  JOIN public.agencies ag ON ag.id = a.agency_id
  WHERE a.id = target_account_id;

  SELECT u.id
  INTO v_caller_user_id
  FROM public.users u
  WHERE u.auth_user_id = auth.uid()
  LIMIT 1;

  SELECT u.email
  INTO v_target_email
  FROM public.account_users au
  JOIN public.users u ON u.id = au.user_id
  WHERE au.account_id = target_account_id
    AND au.user_id = target_user_id;

  IF v_target_email IS NULL THEN
    RAISE EXCEPTION 'Account member not found';
  END IF;

  IF target_user_id = v_caller_user_id THEN
    RAISE EXCEPTION 'You cannot change your own account role';
  END IF;

  IF lower(v_target_email) = lower(v_owner_email)
     OR EXISTS (
       SELECT 1
       FROM public.agency_co_owners co
       WHERE co.agency_id = v_agency_id
         AND co.user_id = target_user_id
     )
  THEN
    RAISE EXCEPTION 'Agency owner roles are managed at the agency level';
  END IF;

  UPDATE public.account_users
  SET role = new_role,
      allowed_states = CASE WHEN new_role = 'account_admin' THEN NULL ELSE allowed_states END,
      allowed_modes = CASE WHEN new_role = 'account_admin' THEN NULL ELSE allowed_modes END
  WHERE account_id = target_account_id
    AND user_id = target_user_id;

  RETURN jsonb_build_object('success', true, 'role', new_role);
END;
$$;
