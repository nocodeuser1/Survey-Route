/*
  # Draft LDAR surveys are private to their author and account admins

  Why: a survey saved as a draft (not submitted) was visible to, and
  editable by, every user of the account. A draft is one person's
  unfinished work: only they should see it, plus account admins, who can
  finish or delete it for them.

  1. ldar_can_access_survey(): the rule, in one place. Completed surveys
     are unchanged (anyone with account access). A draft is reachable by
     its author, by account admins (account_admin role, agency owner,
     agency co-owners: the same test as _can_manage_account_invitations),
     and by anyone when it has no recorded author (older rows).
  2. The SELECT / UPDATE / DELETE policies on ldar_surveys use it.
     INSERT is unchanged.

  No data is changed. Leaks tagged during a draft stay visible to the
  account: a leak is a field hazard, not private work.
*/

CREATE OR REPLACE FUNCTION public.ldar_can_access_survey(
  p_account_id uuid,
  p_status text,
  p_created_by uuid
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
  SELECT public.user_has_account_access(p_account_id)
    AND (
      p_status IS DISTINCT FROM 'draft'
      OR p_created_by IS NULL
      OR p_created_by = auth.uid()
      OR public._can_manage_account_invitations(p_account_id)
    );
$$;

REVOKE ALL ON FUNCTION public.ldar_can_access_survey(uuid, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ldar_can_access_survey(uuid, text, uuid) TO authenticated;

DROP POLICY IF EXISTS "Users can view ldar surveys for accessible accounts" ON public.ldar_surveys;
CREATE POLICY "Users can view ldar surveys for accessible accounts"
  ON public.ldar_surveys FOR SELECT
  USING (public.ldar_can_access_survey(account_id, status, created_by));

DROP POLICY IF EXISTS "Users can update ldar surveys for accessible accounts" ON public.ldar_surveys;
CREATE POLICY "Users can update ldar surveys for accessible accounts"
  ON public.ldar_surveys FOR UPDATE
  USING (public.ldar_can_access_survey(account_id, status, created_by))
  WITH CHECK (public.ldar_can_access_survey(account_id, status, created_by));

DROP POLICY IF EXISTS "Users can delete ldar surveys for accessible accounts" ON public.ldar_surveys;
CREATE POLICY "Users can delete ldar surveys for accessible accounts"
  ON public.ldar_surveys FOR DELETE
  USING (public.ldar_can_access_survey(account_id, status, created_by));
