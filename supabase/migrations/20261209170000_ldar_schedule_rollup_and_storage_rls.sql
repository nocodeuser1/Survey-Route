/*
  # LDAR Schedule Frequency Trigger, Sub-Facility Rollup Isolation, Invoice Constraint & Storage RLS (2026-12-09)

  1. `public._recompute_ldar_survey_dates_for(uuid[])`
     - Excludes sub-facility-scoped surveys (`NULLIF(btrim(s.sub_facility_name), '') IS NULL`)
       from rolling forward the parent pad's whole-site `ldar_last_survey_date` /
       `ldar_next_survey_due` (sub-facility schedules live in `ldar_equipment_inventory`).
     - Preserves a manually scheduled initial `ldar_next_survey_due` when no survey
       has been logged yet (`last_date IS NULL AND freq <> 'exempt'`).

  2. `trg_facilities_ldar_frequency_schedule` (`BEFORE INSERT OR UPDATE OF ldar_survey_frequency, ldar_last_survey_date ON public.facilities`)
     - Automatically recomputes `ldar_next_survey_due` and `ldar_earliest_window_date`
       whenever `ldar_survey_frequency` changes directly on `facilities` (e.g. via
       AI Account Manager `propose_changes` or SQL/API updates), and clears due dates
       immediately when set to `'exempt'`.

  3. `facilities_ldar_paid_requires_invoiced` CHECK constraint
     - Mirrors `plan_paid` and `inspection_paid` invariants so `ldar_paid = true`
       always requires `ldar_invoiced = true` (auto-backfilling any stray rows first).

  4. `storage.objects` (`ldar-site-plans` bucket)
     - Scopes `INSERT`, `UPDATE`, and `DELETE` policies on `ldar-site-plans` to
       verify `public.user_has_account_access(...)` against either the leading
       `<account_id>` folder (field survey/leak media) or `<facility_id>` folder
       (LDAR site plan & annotated walking-path PDFs).

  Not applied automatically: paste into the Supabase SQL editor and run.
*/

-- 1. Exclude sub-facility-only surveys from whole-pad rollup & preserve manual initial due dates
CREATE OR REPLACE FUNCTION public._recompute_ldar_survey_dates_for(target_ids uuid[])
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  WITH latest AS (
    SELECT
      f.id,
      COALESCE(f.ldar_survey_frequency, 'quarterly') AS freq,
      f.ldar_last_survey_date AS prev_last_date,
      f.ldar_next_survey_due AS prev_next_due,
      f.ldar_earliest_window_date AS prev_window_start,
      (
        SELECT MAX(s.survey_date)
        FROM public.ldar_surveys s
        WHERE s.facility_id = f.id
          AND s.status = 'completed'
          AND s.survey_reason IN ('Routine', 'Initial')
          AND NULLIF(btrim(s.sub_facility_name), '') IS NULL
      ) AS last_date
    FROM public.facilities f
    WHERE f.id = ANY (target_ids)
  ),
  calc AS (
    SELECT
      id,
      last_date,
      CASE
        WHEN freq = 'exempt' THEN NULL
        WHEN last_date IS NULL THEN
          CASE WHEN prev_last_date IS NULL THEN prev_next_due ELSE NULL END
        ELSE (last_date + make_interval(days => CASE freq
          WHEN 'weekly' THEN 7
          WHEN 'monthly' THEN 30
          WHEN 'bi_monthly' THEN 60
          WHEN 'quarterly' THEN 90
          WHEN 'semi_annual' THEN 180
          WHEN 'annual' THEN 365
          ELSE 90 END))::date
      END AS next_due,
      CASE
        WHEN freq = 'exempt' THEN NULL
        WHEN last_date IS NULL THEN
          CASE WHEN prev_last_date IS NULL THEN prev_window_start ELSE NULL END
        ELSE (last_date + make_interval(days => CASE freq
          WHEN 'weekly' THEN 4
          WHEN 'monthly' THEN 15
          WHEN 'bi_monthly' THEN 40
          WHEN 'quarterly' THEN 60
          WHEN 'semi_annual' THEN 120
          WHEN 'annual' THEN 300
          ELSE 60 END))::date
      END AS window_start
    FROM latest
  )
  UPDATE public.facilities f
  SET ldar_last_survey_date = c.last_date,
      ldar_next_survey_due = c.next_due,
      ldar_earliest_window_date = c.window_start
  FROM calc c
  WHERE f.id = c.id
    AND (
      f.ldar_last_survey_date IS DISTINCT FROM c.last_date
      OR f.ldar_next_survey_due IS DISTINCT FROM c.next_due
      OR f.ldar_earliest_window_date IS DISTINCT FROM c.window_start
    );
$$;
REVOKE ALL ON FUNCTION public._recompute_ldar_survey_dates_for(uuid[]) FROM PUBLIC, anon, authenticated;

-- 2. Trigger on facilities when ldar_survey_frequency changes directly
CREATE OR REPLACE FUNCTION public.sync_facility_ldar_schedule_on_frequency_change()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_freq text := COALESCE(NEW.ldar_survey_frequency, 'quarterly');
  v_due_days integer;
  v_win_days integer;
BEGIN
  IF v_freq = 'exempt' THEN
    NEW.ldar_next_survey_due := NULL;
    NEW.ldar_earliest_window_date := NULL;
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE'
     AND NEW.ldar_survey_frequency IS DISTINCT FROM OLD.ldar_survey_frequency
     AND NEW.ldar_last_survey_date IS NOT NULL
     AND NEW.ldar_next_survey_due IS NOT DISTINCT FROM OLD.ldar_next_survey_due
  THEN
    v_due_days := CASE v_freq
      WHEN 'weekly' THEN 7
      WHEN 'monthly' THEN 30
      WHEN 'bi_monthly' THEN 60
      WHEN 'quarterly' THEN 90
      WHEN 'semi_annual' THEN 180
      WHEN 'annual' THEN 365
      ELSE 90
    END;
    v_win_days := CASE v_freq
      WHEN 'weekly' THEN 4
      WHEN 'monthly' THEN 15
      WHEN 'bi_monthly' THEN 40
      WHEN 'quarterly' THEN 60
      WHEN 'semi_annual' THEN 120
      WHEN 'annual' THEN 300
      ELSE 60
    END;
    NEW.ldar_next_survey_due := (NEW.ldar_last_survey_date + make_interval(days => v_due_days))::date;
    NEW.ldar_earliest_window_date := (NEW.ldar_last_survey_date + make_interval(days => v_win_days))::date;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_facilities_ldar_frequency_schedule ON public.facilities;
CREATE TRIGGER trg_facilities_ldar_frequency_schedule
  BEFORE INSERT OR UPDATE OF ldar_survey_frequency, ldar_last_survey_date ON public.facilities
  FOR EACH ROW
  EXECUTE FUNCTION public.sync_facility_ldar_schedule_on_frequency_change();

-- 3. Enforce ldar_paid => ldar_invoiced invariant on facilities
UPDATE public.facilities
SET ldar_invoiced = true,
    ldar_invoiced_at = COALESCE(ldar_invoiced_at, ldar_paid_at, now())
WHERE ldar_paid = true AND ldar_invoiced = false;

ALTER TABLE public.facilities
  DROP CONSTRAINT IF EXISTS facilities_ldar_paid_requires_invoiced;
ALTER TABLE public.facilities
  ADD CONSTRAINT facilities_ldar_paid_requires_invoiced
  CHECK (ldar_paid = false OR ldar_invoiced = true);

-- 4. Harden ldar-site-plans storage write/delete policies to enforce account ownership
CREATE OR REPLACE FUNCTION public.ldar_can_write_storage_object(object_name text)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_first text;
  v_uuid uuid;
  v_fac_account uuid;
BEGIN
  IF auth.uid() IS NULL OR object_name IS NULL THEN
    RETURN false;
  END IF;

  v_first := split_part(ltrim(object_name, '/'), '/', 1);
  BEGIN
    v_uuid := v_first::uuid;
  EXCEPTION WHEN OTHERS THEN
    RETURN false;
  END;

  -- Path shape A: {account_id}/surveys/... or {account_id}/leaks/...
  IF public.user_has_account_access(v_uuid) THEN
    RETURN true;
  END IF;

  -- Path shape B: {facility_id}/site-plan.pdf or {facility_id}/{canonical}.pdf
  SELECT f.account_id INTO v_fac_account
  FROM public.facilities f
  WHERE f.id = v_uuid;

  IF v_fac_account IS NOT NULL AND public.user_has_account_access(v_fac_account) THEN
    RETURN true;
  END IF;

  RETURN false;
END;
$$;
REVOKE ALL ON FUNCTION public.ldar_can_write_storage_object(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ldar_can_write_storage_object(text) TO authenticated;

DROP POLICY IF EXISTS "Authenticated users can upload ldar site plans" ON storage.objects;
DROP POLICY IF EXISTS "Authenticated users can update ldar site plans" ON storage.objects;
DROP POLICY IF EXISTS "Authenticated users can delete ldar site plans" ON storage.objects;

CREATE POLICY "Authenticated users can upload ldar site plans"
  ON storage.objects FOR INSERT
  TO authenticated
  WITH CHECK (bucket_id = 'ldar-site-plans' AND public.ldar_can_write_storage_object(name));

CREATE POLICY "Authenticated users can update ldar site plans"
  ON storage.objects FOR UPDATE
  TO authenticated
  USING (bucket_id = 'ldar-site-plans' AND public.ldar_can_write_storage_object(name))
  WITH CHECK (bucket_id = 'ldar-site-plans' AND public.ldar_can_write_storage_object(name));

CREATE POLICY "Authenticated users can delete ldar site plans"
  ON storage.objects FOR DELETE
  TO authenticated
  USING (bucket_id = 'ldar-site-plans' AND public.ldar_can_write_storage_object(name));
