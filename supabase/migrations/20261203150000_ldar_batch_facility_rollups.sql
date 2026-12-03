/*
  # Stop LDAR imports from flooding the facilities table

  Why: the LDAR roll-up triggers on ldar_surveys / ldar_leaks were FOR EACH
  ROW and rewrote the parent facility on every row, even when nothing about
  the facility changed. Importing ~2,500 surveys and ~900 leaks therefore
  produced thousands of facility UPDATEs. Each one is broadcast over
  Realtime to every open tab, and each tab then reloaded inspections and
  comments for the whole account. That load is what made the database
  answer "upstream request timeout" / 504s and the SQL editor fail to
  connect on 2026-12-03.

  What changes (same results, far fewer writes):
  1. Set-based roll-up functions that take an array of facility ids and only
     write a facility row when a value actually changes.
  2. The old single-id functions keep their names and now call the set
     versions, so anything that calls them still works.
  3. The row-level triggers are replaced by statement-level triggers with
     transition tables: one roll-up per facility per INSERT/UPDATE/DELETE
     statement instead of one per row.

  Rules are unchanged: last survey = latest completed Routine/Initial
  survey; next due / window from ldar_survey_frequency (default quarterly);
  exempt → no due dates; open = status <> 'repaired'; DOR = dor_pending or
  dor_approved.
*/

-- 1. Survey dates, many facilities at once ----------------------------------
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
      (
        SELECT MAX(s.survey_date)
        FROM public.ldar_surveys s
        WHERE s.facility_id = f.id
          AND s.status = 'completed'
          AND s.survey_reason IN ('Routine', 'Initial')
      ) AS last_date
    FROM public.facilities f
    WHERE f.id = ANY (target_ids)
  ),
  calc AS (
    SELECT
      id,
      last_date,
      CASE
        WHEN last_date IS NULL OR freq = 'exempt' THEN NULL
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
        WHEN last_date IS NULL OR freq = 'exempt' THEN NULL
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

-- 2. Leak counters, many facilities at once ---------------------------------
CREATE OR REPLACE FUNCTION public._recompute_ldar_leak_counts_for(target_ids uuid[])
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  WITH counts AS (
    SELECT
      f.id,
      COALESCE((
        SELECT COUNT(*) FILTER (WHERE l.status <> 'repaired')
        FROM public.ldar_leaks l WHERE l.facility_id = f.id
      ), 0)::integer AS open_count,
      COALESCE((
        SELECT COUNT(*) FILTER (WHERE l.status IN ('dor_pending', 'dor_approved'))
        FROM public.ldar_leaks l WHERE l.facility_id = f.id
      ), 0)::integer AS dor_count
    FROM public.facilities f
    WHERE f.id = ANY (target_ids)
  )
  UPDATE public.facilities f
  SET ldar_open_leaks_count = c.open_count,
      ldar_dor_leaks_count = c.dor_count
  FROM counts c
  WHERE f.id = c.id
    AND (
      f.ldar_open_leaks_count IS DISTINCT FROM c.open_count
      OR f.ldar_dor_leaks_count IS DISTINCT FROM c.dor_count
    );
$$;
REVOKE ALL ON FUNCTION public._recompute_ldar_leak_counts_for(uuid[]) FROM PUBLIC, anon, authenticated;

-- 3. Old single-id entry points delegate to the set versions ----------------
CREATE OR REPLACE FUNCTION public._recompute_facility_ldar_survey_dates(target_facility_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF target_facility_id IS NULL THEN RETURN; END IF;
  PERFORM public._recompute_ldar_survey_dates_for(ARRAY[target_facility_id]);
END;
$$;
REVOKE ALL ON FUNCTION public._recompute_facility_ldar_survey_dates(uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public._recompute_facility_ldar_leak_counts(target_facility_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF target_facility_id IS NULL THEN RETURN; END IF;
  PERFORM public._recompute_ldar_leak_counts_for(ARRAY[target_facility_id]);
END;
$$;
REVOKE ALL ON FUNCTION public._recompute_facility_ldar_leak_counts(uuid) FROM PUBLIC, anon, authenticated;

-- 4. Statement-level triggers ------------------------------------------------
-- One function per table serves all three triggers. PL/pgSQL plans each
-- query on first use, so a branch that names a transition table the
-- current trigger does not define is never planned.
CREATE OR REPLACE FUNCTION public.sync_ldar_surveys_facility_rollup()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  ids uuid[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT array_agg(DISTINCT facility_id) INTO ids FROM new_rows WHERE facility_id IS NOT NULL;
  ELSIF TG_OP = 'DELETE' THEN
    SELECT array_agg(DISTINCT facility_id) INTO ids FROM old_rows WHERE facility_id IS NOT NULL;
  ELSE
    SELECT array_agg(DISTINCT fid) INTO ids FROM (
      SELECT facility_id AS fid FROM new_rows
      UNION
      SELECT facility_id FROM old_rows
    ) u WHERE fid IS NOT NULL;
  END IF;
  IF ids IS NOT NULL THEN
    PERFORM public._recompute_ldar_survey_dates_for(ids);
  END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.sync_ldar_leaks_facility_rollup()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  ids uuid[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT array_agg(DISTINCT facility_id) INTO ids FROM new_rows WHERE facility_id IS NOT NULL;
  ELSIF TG_OP = 'DELETE' THEN
    SELECT array_agg(DISTINCT facility_id) INTO ids FROM old_rows WHERE facility_id IS NOT NULL;
  ELSE
    SELECT array_agg(DISTINCT fid) INTO ids FROM (
      SELECT facility_id AS fid FROM new_rows
      UNION
      SELECT facility_id FROM old_rows
    ) u WHERE fid IS NOT NULL;
  END IF;
  IF ids IS NOT NULL THEN
    PERFORM public._recompute_ldar_leak_counts_for(ids);
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_sync_facility_ldar_survey_dates ON public.ldar_surveys;
DROP TRIGGER IF EXISTS trg_ldar_surveys_rollup_ins ON public.ldar_surveys;
DROP TRIGGER IF EXISTS trg_ldar_surveys_rollup_upd ON public.ldar_surveys;
DROP TRIGGER IF EXISTS trg_ldar_surveys_rollup_del ON public.ldar_surveys;

CREATE TRIGGER trg_ldar_surveys_rollup_ins
  AFTER INSERT ON public.ldar_surveys
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.sync_ldar_surveys_facility_rollup();
CREATE TRIGGER trg_ldar_surveys_rollup_upd
  AFTER UPDATE ON public.ldar_surveys
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.sync_ldar_surveys_facility_rollup();
CREATE TRIGGER trg_ldar_surveys_rollup_del
  AFTER DELETE ON public.ldar_surveys
  REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.sync_ldar_surveys_facility_rollup();

DROP TRIGGER IF EXISTS trg_sync_facility_ldar_leak_counts ON public.ldar_leaks;
DROP TRIGGER IF EXISTS trg_ldar_leaks_rollup_ins ON public.ldar_leaks;
DROP TRIGGER IF EXISTS trg_ldar_leaks_rollup_upd ON public.ldar_leaks;
DROP TRIGGER IF EXISTS trg_ldar_leaks_rollup_del ON public.ldar_leaks;

CREATE TRIGGER trg_ldar_leaks_rollup_ins
  AFTER INSERT ON public.ldar_leaks
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.sync_ldar_leaks_facility_rollup();
CREATE TRIGGER trg_ldar_leaks_rollup_upd
  AFTER UPDATE ON public.ldar_leaks
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.sync_ldar_leaks_facility_rollup();
CREATE TRIGGER trg_ldar_leaks_rollup_del
  AFTER DELETE ON public.ldar_leaks
  REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.sync_ldar_leaks_facility_rollup();
