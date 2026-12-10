/*
  # Agency-Wide User & Tab Access Management + Activity Log User Resolution

  1. Adds `allowed_tabs text[] DEFAULT NULL` to `public.account_users` and
     `public.user_invitations`:
       - NULL = all navigation tabs ('facilities', 'route-planning', 'survey', 'settings').
       - Admins and agency owners/co-owners always receive NULL (all tabs).
       - Non-null array restricts a regular `user` to those top-level navigation tabs.

  2. Extends existing team/invitation RPCs to support `allowed_tabs`:
       - `accept_user_invitation(invitation_token)`
       - `get_account_team_members(target_account_id)`
       - `update_account_member_access(target_account_id, target_user_id, new_allowed_states, new_allowed_modes, new_allowed_tabs)`
       - `update_account_member_role(target_account_id, target_user_id, new_role)`
       - `manage_user_account_access(target_user_id, target_account_id, new_role)`

  3. Adds agency-wide management RPCs:
       - `get_agency_users_overview(target_agency_id)` — single-round-trip overview
         of all agency users, memberships, roles, allowed tabs/modes/states,
         accounts (with facility/route counts, available states, and survey types),
         and invitations.
       - `set_agency_user_account_access(...)` — atomic upsert/revoke of a user's
         account membership, role, allowed states, allowed modes, and allowed tabs.

  4. Fixes activity log access & user name resolution:
       - Updates `can_access_activity_logs(check_account_id)` to honor `account_admin`,
         case-insensitive primary agency owner email, and `agency_co_owners`.
       - Adds `get_account_activity_logs(target_account_id, row_limit)` so admins
         can view user names/emails on activity logs without weakening `public.users` RLS.
*/

-- 1. Add allowed_tabs column -------------------------------------------------
ALTER TABLE public.account_users
  ADD COLUMN IF NOT EXISTS allowed_tabs text[] DEFAULT NULL;

ALTER TABLE public.user_invitations
  ADD COLUMN IF NOT EXISTS allowed_tabs text[] DEFAULT NULL;

COMMENT ON COLUMN public.account_users.allowed_tabs IS
  'NULL = all navigation tabs (admins always see all tabs). Non-null subset of (facilities, route-planning, survey, settings) restricts non-admin users to those navigation tabs.';
COMMENT ON COLUMN public.user_invitations.allowed_tabs IS
  'NULL = all navigation tabs. Copied onto account_users when a non-admin invitation is accepted.';

-- Helper to normalize allowed_tabs (NULL = all 4 system tabs) ----------------
CREATE OR REPLACE FUNCTION public._normalize_allowed_tabs(raw_tabs text[])
RETURNS text[]
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_clean text[];
BEGIN
  IF raw_tabs IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT array_agg(DISTINCT lower(trim(t)) ORDER BY lower(trim(t)))
  INTO v_clean
  FROM unnest(raw_tabs) AS t
  WHERE lower(trim(t)) IN ('facilities', 'route-planning', 'survey', 'settings');

  IF v_clean IS NULL OR cardinality(v_clean) = 0 THEN
    RAISE EXCEPTION 'At least one navigation tab must remain enabled';
  END IF;

  IF v_clean @> ARRAY['facilities', 'route-planning', 'survey', 'settings']::text[] THEN
    RETURN NULL;
  END IF;

  RETURN v_clean;
END;
$$;

REVOKE ALL ON FUNCTION public._normalize_allowed_tabs(text[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public._normalize_allowed_tabs(text[]) TO authenticated;

-- 2. Update accept_user_invitation -------------------------------------------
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
  v_eff_tabs text[];
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication is required';
  END IF;

  v_caller_email := lower(coalesce(auth.jwt()->>'email', ''));
  IF v_caller_email = '' THEN
    RAISE EXCEPTION 'Authenticated email is missing';
  END IF;

  SELECT ui.id, lower(ui.email) AS email, ui.account_id, ui.role, ui.invited_by,
         ui.allowed_states, ui.allowed_modes, ui.allowed_tabs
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

  v_eff_states := CASE WHEN v_invitation.role = 'account_admin' THEN NULL ELSE v_invitation.allowed_states END;
  v_eff_modes  := CASE WHEN v_invitation.role = 'account_admin' THEN NULL ELSE v_invitation.allowed_modes END;
  v_eff_tabs   := CASE WHEN v_invitation.role = 'account_admin' THEN NULL ELSE public._normalize_allowed_tabs(v_invitation.allowed_tabs) END;

  INSERT INTO public.account_users (
    account_id, user_id, role, invited_by, joined_at,
    allowed_states, allowed_modes, allowed_tabs
  )
  VALUES (
    v_invitation.account_id,
    v_profile_id,
    v_invitation.role,
    v_invitation.invited_by,
    now(),
    v_eff_states,
    v_eff_modes,
    v_eff_tabs
  )
  ON CONFLICT (account_id, user_id) DO UPDATE
  SET role = EXCLUDED.role,
      invited_by = EXCLUDED.invited_by,
      allowed_states = EXCLUDED.allowed_states,
      allowed_modes = EXCLUDED.allowed_modes,
      allowed_tabs = EXCLUDED.allowed_tabs;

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

REVOKE ALL ON FUNCTION public.accept_user_invitation(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.accept_user_invitation(text) TO authenticated;

-- 3. Update get_account_team_members to include allowed_tabs -----------------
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
  allowed_modes text[],
  allowed_tabs text[]
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF auth.uid() IS NULL OR NOT public._can_manage_account_invitations(target_account_id) THEN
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
    au.allowed_modes,
    au.allowed_tabs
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

-- 4. Update update_account_member_access with new_allowed_tabs ---------------
DROP FUNCTION IF EXISTS public.update_account_member_access(uuid, uuid, text[], text[]);
CREATE OR REPLACE FUNCTION public.update_account_member_access(
  target_account_id uuid,
  target_user_id uuid,
  new_allowed_states text[] DEFAULT NULL,
  new_allowed_modes text[] DEFAULT NULL,
  new_allowed_tabs text[] DEFAULT NULL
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
  v_clean_tabs text[];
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
    RAISE EXCEPTION 'Agency owners always have full access';
  END IF;

  IF v_target_role = 'account_admin' THEN
    v_clean_states := NULL;
    v_clean_modes := NULL;
    v_clean_tabs := NULL;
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

    v_clean_tabs := public._normalize_allowed_tabs(new_allowed_tabs);
  END IF;

  UPDATE public.account_users
  SET allowed_states = v_clean_states,
      allowed_modes = v_clean_modes,
      allowed_tabs = v_clean_tabs
  WHERE account_id = target_account_id
    AND user_id = target_user_id;

  RETURN jsonb_build_object(
    'success', true,
    'allowed_states', v_clean_states,
    'allowed_modes', v_clean_modes,
    'allowed_tabs', v_clean_tabs
  );
END;
$$;

REVOKE ALL ON FUNCTION public.update_account_member_access(uuid, uuid, text[], text[], text[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_account_member_access(uuid, uuid, text[], text[], text[]) TO authenticated;

-- 5. Update role-change functions to also clear allowed_tabs on promotion ----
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
      allowed_modes  = CASE WHEN new_role = 'account_admin' THEN NULL ELSE allowed_modes END,
      allowed_tabs   = CASE WHEN new_role = 'account_admin' THEN NULL ELSE allowed_tabs END
  WHERE account_id = target_account_id
    AND user_id = target_user_id;

  RETURN jsonb_build_object('success', true, 'role', new_role);
END;
$$;

REVOKE ALL ON FUNCTION public.update_account_member_role(uuid, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_account_member_role(uuid, uuid, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.manage_user_account_access(
  target_user_id uuid,
  target_account_id uuid,
  new_role text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_agency_id uuid;
  v_caller_id uuid;
  v_owner_email text;
  v_target_email text;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication is required';
  END IF;

  IF new_role NOT IN ('account_admin', 'user') THEN
    RAISE EXCEPTION 'Invalid account role';
  END IF;

  SELECT a.agency_id, ag.owner_email
  INTO v_agency_id, v_owner_email
  FROM public.accounts a
  JOIN public.agencies ag ON ag.id = a.agency_id
  WHERE a.id = target_account_id;

  IF v_agency_id IS NULL OR NOT public._is_agency_admin(v_agency_id) THEN
    RAISE EXCEPTION 'Not authorized to manage this account';
  END IF;

  SELECT u.id
  INTO v_caller_id
  FROM public.users u
  WHERE u.auth_user_id = auth.uid()
  LIMIT 1;

  SELECT u.email
  INTO v_target_email
  FROM public.users u
  WHERE u.id = target_user_id;

  IF v_target_email IS NULL THEN
    RAISE EXCEPTION 'User not found';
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

  INSERT INTO public.account_users (account_id, user_id, role, invited_by)
  VALUES (target_account_id, target_user_id, new_role, v_caller_id)
  ON CONFLICT (account_id, user_id) DO UPDATE
  SET role = EXCLUDED.role,
      allowed_states = CASE WHEN EXCLUDED.role = 'account_admin' THEN NULL ELSE public.account_users.allowed_states END,
      allowed_modes  = CASE WHEN EXCLUDED.role = 'account_admin' THEN NULL ELSE public.account_users.allowed_modes END,
      allowed_tabs   = CASE WHEN EXCLUDED.role = 'account_admin' THEN NULL ELSE public.account_users.allowed_tabs END;
END;
$$;

REVOKE ALL ON FUNCTION public.manage_user_account_access(uuid, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.manage_user_account_access(uuid, uuid, text) TO authenticated;

-- 6. Agency-wide atomic membership + access RPC ------------------------------
CREATE OR REPLACE FUNCTION public.set_agency_user_account_access(
  target_user_id uuid,
  target_account_id uuid,
  new_role text,
  new_allowed_states text[] DEFAULT NULL,
  new_allowed_modes text[] DEFAULT NULL,
  new_allowed_tabs text[] DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_agency_id uuid;
  v_caller_id uuid;
  v_owner_email text;
  v_target_email text;
  v_clean_states text[];
  v_clean_modes text[];
  v_clean_tabs text[];
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication is required';
  END IF;

  SELECT a.agency_id, ag.owner_email
  INTO v_agency_id, v_owner_email
  FROM public.accounts a
  JOIN public.agencies ag ON ag.id = a.agency_id
  WHERE a.id = target_account_id;

  IF v_agency_id IS NULL OR NOT public._is_agency_admin(v_agency_id) THEN
    RAISE EXCEPTION 'Not authorized to manage this account';
  END IF;

  SELECT u.id
  INTO v_caller_id
  FROM public.users u
  WHERE u.auth_user_id = auth.uid()
  LIMIT 1;

  SELECT u.email
  INTO v_target_email
  FROM public.users u
  WHERE u.id = target_user_id;

  IF v_target_email IS NULL THEN
    RAISE EXCEPTION 'User not found';
  END IF;

  IF lower(v_target_email) = lower(v_owner_email)
     OR EXISTS (
       SELECT 1
       FROM public.agency_co_owners co
       WHERE co.agency_id = v_agency_id
         AND co.user_id = target_user_id
     )
  THEN
    RAISE EXCEPTION 'Agency owners and co-owners automatically have full administrator access to every account. Manage co-owners in Agency Settings.';
  END IF;

  IF new_role IS NULL OR new_role = 'none' THEN
    DELETE FROM public.account_users
    WHERE account_id = target_account_id
      AND user_id = target_user_id;

    RETURN jsonb_build_object(
      'success', true,
      'role', NULL,
      'allowed_states', NULL,
      'allowed_modes', NULL,
      'allowed_tabs', NULL
    );
  END IF;

  IF new_role NOT IN ('account_admin', 'user') THEN
    RAISE EXCEPTION 'Invalid account role';
  END IF;

  IF new_role = 'account_admin' THEN
    v_clean_states := NULL;
    v_clean_modes := NULL;
    v_clean_tabs := NULL;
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

    v_clean_tabs := public._normalize_allowed_tabs(new_allowed_tabs);
  END IF;

  INSERT INTO public.account_users (
    account_id, user_id, role, invited_by, joined_at,
    allowed_states, allowed_modes, allowed_tabs
  )
  VALUES (
    target_account_id,
    target_user_id,
    new_role,
    v_caller_id,
    now(),
    v_clean_states,
    v_clean_modes,
    v_clean_tabs
  )
  ON CONFLICT (account_id, user_id) DO UPDATE
  SET role = EXCLUDED.role,
      allowed_states = EXCLUDED.allowed_states,
      allowed_modes = EXCLUDED.allowed_modes,
      allowed_tabs = EXCLUDED.allowed_tabs;

  RETURN jsonb_build_object(
    'success', true,
    'role', new_role,
    'allowed_states', v_clean_states,
    'allowed_modes', v_clean_modes,
    'allowed_tabs', v_clean_tabs
  );
END;
$$;

REVOKE ALL ON FUNCTION public.set_agency_user_account_access(uuid, uuid, text, text[], text[], text[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_agency_user_account_access(uuid, uuid, text, text[], text[], text[]) TO authenticated;

-- 7. Agency-wide single-round-trip overview RPC ------------------------------
CREATE OR REPLACE FUNCTION public.get_agency_users_overview(target_agency_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_owner_email text;
  v_accounts jsonb;
  v_users jsonb;
  v_invitations jsonb;
BEGIN
  IF auth.uid() IS NULL OR NOT public._is_agency_admin(target_agency_id) THEN
    RAISE EXCEPTION 'Not authorized to view agency users';
  END IF;

  SELECT ag.owner_email
  INTO v_owner_email
  FROM public.agencies ag
  WHERE ag.id = target_agency_id;

  IF v_owner_email IS NULL THEN
    RAISE EXCEPTION 'Agency not found';
  END IF;

  SELECT coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', a.id,
        'account_name', a.account_name,
        'company_name', a.company_name,
        'display_name', coalesce(nullif(trim(a.company_name), ''), a.account_name),
        'status', a.status,
        'created_at', a.created_at,
        'facility_count', (
          SELECT count(*)::int
          FROM public.facilities f
          WHERE f.account_id = a.id
        ),
        'route_count', (
          SELECT count(*)::int
          FROM public.route_plans rp
          WHERE rp.account_id = a.id
        ),
        'user_count', (
          SELECT count(*)::int
          FROM public.account_users au
          WHERE au.account_id = a.id
        ),
        'available_states', (
          SELECT coalesce(jsonb_agg(s.st ORDER BY s.st), '[]'::jsonb)
          FROM (
            SELECT DISTINCT upper(trim(f.state_code)) AS st
            FROM public.facilities f
            WHERE f.account_id = a.id
              AND f.state_code IS NOT NULL
              AND length(trim(f.state_code)) >= 2
          ) s
        ),
        'survey_types', (
          SELECT coalesce(
            jsonb_agg(
              jsonb_build_object(
                'id', st.id,
                'name', st.name,
                'system_kind', st.system_kind,
                'is_system', coalesce(st.is_system, false),
                'enabled', coalesce(st.enabled, true),
                'show_as_route_mode', coalesce(st.show_as_route_mode, false),
                'sort_order', coalesce(st.sort_order, 0)
              )
              ORDER BY st.sort_order, st.name
            ),
            '[]'::jsonb
          )
          FROM public.survey_types st
          WHERE st.account_id = a.id
            AND st.enabled = true
        )
      )
      ORDER BY a.created_at DESC
    ),
    '[]'::jsonb
  )
  INTO v_accounts
  FROM public.accounts a
  WHERE a.agency_id = target_agency_id;

  SELECT coalesce(
    jsonb_agg(
      jsonb_build_object(
        'user_id', u_row.id,
        'auth_user_id', u_row.auth_user_id,
        'email', u_row.email,
        'full_name', u_row.full_name,
        'signature_completed', u_row.signature_completed,
        'created_at', u_row.created_at,
        'last_sign_in_at', u_row.last_sign_in_at,
        'is_primary_owner', u_row.is_primary_owner,
        'is_co_owner', u_row.is_co_owner,
        'memberships', u_row.memberships
      )
      ORDER BY
        u_row.is_primary_owner DESC,
        u_row.is_co_owner DESC,
        lower(coalesce(nullif(trim(u_row.full_name), ''), u_row.email)) ASC
    ),
    '[]'::jsonb
  )
  INTO v_users
  FROM (
    SELECT
      u.id,
      u.auth_user_id,
      u.email,
      u.full_name,
      coalesce(u.signature_completed, false) AS signature_completed,
      u.created_at,
      au_auth.last_sign_in_at,
      (lower(u.email) = lower(v_owner_email)) AS is_primary_owner,
      EXISTS (
        SELECT 1
        FROM public.agency_co_owners co
        WHERE co.agency_id = target_agency_id
          AND co.user_id = u.id
      ) AS is_co_owner,
      (
        SELECT coalesce(
          jsonb_agg(
            jsonb_build_object(
              'account_id', a.id,
              'account_name', a.account_name,
              'display_name', coalesce(nullif(trim(a.company_name), ''), a.account_name),
              'role', au.role,
              'joined_at', au.joined_at,
              'team_assignment', au.team_assignment,
              'allowed_states', au.allowed_states,
              'allowed_modes', au.allowed_modes,
              'allowed_tabs', au.allowed_tabs
            )
            ORDER BY coalesce(nullif(trim(a.company_name), ''), a.account_name) ASC
          ),
          '[]'::jsonb
        )
        FROM public.account_users au
        JOIN public.accounts a ON a.id = au.account_id
        WHERE au.user_id = u.id
          AND a.agency_id = target_agency_id
      ) AS memberships
    FROM public.users u
    LEFT JOIN auth.users au_auth ON au_auth.id = u.auth_user_id
    WHERE
      lower(u.email) = lower(v_owner_email)
      OR EXISTS (
        SELECT 1
        FROM public.agency_co_owners co
        WHERE co.agency_id = target_agency_id
          AND co.user_id = u.id
      )
      OR EXISTS (
        SELECT 1
        FROM public.account_users au
        JOIN public.accounts a ON a.id = au.account_id
        WHERE a.agency_id = target_agency_id
          AND au.user_id = u.id
      )
  ) u_row;

  SELECT coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', ui.id,
        'email', ui.email,
        'account_id', ui.account_id,
        'account_name', a.account_name,
        'display_name', coalesce(nullif(trim(a.company_name), ''), a.account_name),
        'role', ui.role,
        'status', ui.status,
        'expires_at', ui.expires_at,
        'created_at', ui.created_at,
        'token', ui.token,
        'allowed_states', ui.allowed_states,
        'allowed_modes', ui.allowed_modes,
        'allowed_tabs', ui.allowed_tabs
      )
      ORDER BY ui.created_at DESC
    ),
    '[]'::jsonb
  )
  INTO v_invitations
  FROM public.user_invitations ui
  JOIN public.accounts a ON a.id = ui.account_id
  WHERE a.agency_id = target_agency_id;

  RETURN jsonb_build_object(
    'accounts', v_accounts,
    'users', v_users,
    'invitations', v_invitations
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_agency_users_overview(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_agency_users_overview(uuid) TO authenticated;

-- 8. Fix activity log access helper & add user-enriched activity log RPC -----
CREATE OR REPLACE FUNCTION public.can_access_activity_logs(check_account_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT auth.uid() IS NOT NULL
    AND public._can_manage_account_invitations(check_account_id);
$$;

REVOKE ALL ON FUNCTION public.can_access_activity_logs(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_access_activity_logs(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.get_account_activity_logs(
  target_account_id uuid,
  row_limit integer DEFAULT 500
)
RETURNS TABLE(
  id uuid,
  account_id uuid,
  user_id uuid,
  action_type text,
  tab_viewed text,
  metadata jsonb,
  created_at timestamptz,
  user_email text,
  user_full_name text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF auth.uid() IS NULL OR NOT public.can_access_activity_logs(target_account_id) THEN
    RAISE EXCEPTION 'Not authorized to view activity logs for this account';
  END IF;

  RETURN QUERY
  SELECT
    l.id,
    l.account_id,
    l.user_id,
    l.action_type,
    l.tab_viewed,
    coalesce(l.metadata, '{}'::jsonb),
    l.created_at,
    coalesce(u.email, au.email, 'Unknown') AS user_email,
    coalesce(nullif(trim(u.full_name), ''), u.email, au.email, 'Unknown User') AS user_full_name
  FROM public.user_activity_logs l
  LEFT JOIN public.users u ON u.auth_user_id = l.user_id
  LEFT JOIN auth.users au ON au.id = l.user_id
  WHERE l.account_id = target_account_id
  ORDER BY l.created_at DESC
  LIMIT greatest(1, least(coalesce(row_limit, 500), 2000));
END;
$$;

REVOKE ALL ON FUNCTION public.get_account_activity_logs(uuid, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_account_activity_logs(uuid, integer) TO authenticated;
