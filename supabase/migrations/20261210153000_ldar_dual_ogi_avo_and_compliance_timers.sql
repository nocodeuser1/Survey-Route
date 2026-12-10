/*
  # LDAR Dual OGI + AVO Compliance Timers & Automatic 90-Day Initial Startup Clock (2026-12-10)

  1. New Columns on `public.facilities`
     - `ldar_avo_frequency` (`text`, nullable): Independent secondary AVO walk-around schedule
       (`'bi_monthly'` 60d for EPA NSPS OOOOb / EG OOOOc, `'monthly'` 30d for NM OCD Rule 27,
       `'quarterly'`, `'weekly'`, `'semi_annual'`, `'annual'`, or `'none'` to disable).
       When `NULL`, auto-infers from `ldar_applicable_regulations` / `ldar_regulation_schedule`.
     - `ldar_last_avo_date` (`date`, nullable): Most recent qualifying pad-level routine/initial
       AVO or full-pad OGI visit date anchoring the secondary AVO clock.
     - `ldar_next_avo_due` (`date`, nullable): Next due date for the secondary AVO walk-around.

  2. Upgraded `public._recompute_ldar_survey_dates_for(uuid[])`
     - Isolates the primary instrument clock (`ldar_last_survey_date` / `ldar_next_survey_due`)
       from AVO walk-around surveys whenever `COALESCE(ldar_primary_method, 'OGI') <> 'AVO'`,
       so logging a 60-day AVO inspection never masks or pushes out a 90-day OGI camera deadline.
     - Computes the independent secondary AVO clock (`ldar_last_avo_date` / `ldar_next_avo_due`)
       from `GREATEST(latest_avo_survey, latest_primary_survey)` once initial monitoring has begun.
     - Automatically populates the 90-day initial startup deadline (`startup + 90 days`, window
       open `startup + 30 days`) for new facilities that have `ldar_startup_date` (or post-12/6/2022
       `first_prod_date`) and no completed survey yet.

  3. Upgraded `public.sync_facility_ldar_schedule_on_frequency_change()`
     - Keeps both primary OGI and secondary AVO due dates synchronized on `INSERT` and `UPDATE`
       of `facilities` (including when a brand-new well pad first receives its `first_prod_date`
       or `ldar_startup_date`).
*/

-- 1. Add secondary AVO schedule columns to public.facilities
ALTER TABLE public.facilities
  ADD COLUMN IF NOT EXISTS ldar_avo_frequency text,
  ADD COLUMN IF NOT EXISTS ldar_last_avo_date date,
  ADD COLUMN IF NOT EXISTS ldar_next_avo_due date;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'facilities_ldar_avo_frequency_check'
      AND conrelid = 'public.facilities'::regclass
  ) THEN
    ALTER TABLE public.facilities
      ADD CONSTRAINT facilities_ldar_avo_frequency_check
      CHECK (
        ldar_avo_frequency IS NULL
        OR ldar_avo_frequency IN ('none', 'weekly', 'monthly', 'bi_monthly', 'quarterly', 'semi_annual', 'annual')
      );
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_facilities_ldar_next_avo_due
  ON public.facilities (account_id, ldar_next_avo_due)
  WHERE ldar_next_avo_due IS NOT NULL;

-- 2. Helper to resolve effective secondary AVO frequency for a facility
CREATE OR REPLACE FUNCTION public._resolve_effective_ldar_avo_frequency(
  p_survey_frequency text,
  p_primary_method text,
  p_avo_frequency text,
  p_applicable_regulations text[],
  p_regulation_schedule jsonb,
  p_first_prod_date date
)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
  SELECT CASE
    WHEN COALESCE(p_survey_frequency, 'quarterly') = 'exempt' THEN NULL
    WHEN COALESCE(p_primary_method, 'OGI') = 'AVO' THEN NULL
    WHEN p_avo_frequency = 'none' THEN NULL
    WHEN p_avo_frequency IN ('weekly', 'monthly', 'bi_monthly', 'quarterly', 'semi_annual', 'annual') THEN p_avo_frequency
    WHEN 'NM OCD Rule 27' = ANY(COALESCE(p_applicable_regulations, '{}'::text[])) THEN 'monthly'
    WHEN 'EPA NSPS OOOOb' = ANY(COALESCE(p_applicable_regulations, '{}'::text[]))
      OR 'EPA EG OOOOc' = ANY(COALESCE(p_applicable_regulations, '{}'::text[]))
      OR (
        p_first_prod_date > DATE '2022-12-06'
        AND cardinality(COALESCE(p_applicable_regulations, '{}'::text[])) = 0
      )
      OR EXISTS (
        SELECT 1
        FROM jsonb_array_elements(
          CASE
            WHEN jsonb_typeof(p_regulation_schedule) = 'array' THEN p_regulation_schedule
            ELSE '[]'::jsonb
          END
        ) elem
        WHERE upper(COALESCE(elem->>'survey_method', '')) = 'AVO'
      )
      THEN 'bi_monthly'
    ELSE NULL
  END;
$$;

-- 3. Upgrade _recompute_ldar_survey_dates_for to maintain independent Primary (OGI) & Secondary (AVO) clocks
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
      COALESCE(f.ldar_primary_method, 'OGI') AS primary_method,
      public._resolve_effective_ldar_avo_frequency(
        f.ldar_survey_frequency,
        f.ldar_primary_method,
        f.ldar_avo_frequency,
        f.ldar_applicable_regulations,
        f.ldar_regulation_schedule,
        f.first_prod_date
      ) AS eff_avo_freq,
      COALESCE(
        f.ldar_startup_date,
        CASE WHEN f.first_prod_date > DATE '2022-12-06' THEN f.first_prod_date ELSE NULL END
      ) AS startup_anchor,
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
          AND (
            COALESCE(f.ldar_primary_method, 'OGI') = 'AVO'
            OR s.survey_method <> 'AVO'
          )
      ) AS last_primary_date,
      (
        SELECT MAX(s.survey_date)
        FROM public.ldar_surveys s
        WHERE s.facility_id = f.id
          AND s.status = 'completed'
          AND s.survey_reason IN ('Routine', 'Initial')
          AND NULLIF(btrim(s.sub_facility_name), '') IS NULL
          AND s.survey_method = 'AVO'
      ) AS last_avo_only_date
    FROM public.facilities f
    WHERE f.id = ANY (target_ids)
  ),
  anchors AS (
    SELECT
      l.*,
      CASE
        WHEN l.last_avo_only_date IS NULL THEN l.last_primary_date
        WHEN l.last_primary_date IS NULL THEN l.last_avo_only_date
        ELSE GREATEST(l.last_avo_only_date, l.last_primary_date)
      END AS avo_anchor_date
    FROM latest l
  ),
  calc AS (
    SELECT
      id,
      last_primary_date AS last_date,
      CASE
        WHEN freq = 'exempt' THEN NULL
        WHEN last_primary_date IS NULL THEN
          CASE
            WHEN prev_last_date IS NULL AND prev_next_due IS NOT NULL THEN prev_next_due
            WHEN startup_anchor IS NOT NULL THEN (startup_anchor + INTERVAL '90 days')::date
            ELSE NULL
          END
        ELSE (last_primary_date + make_interval(days => CASE freq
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
        WHEN last_primary_date IS NULL THEN
          CASE
            WHEN prev_last_date IS NULL AND prev_window_start IS NOT NULL THEN prev_window_start
            WHEN startup_anchor IS NOT NULL THEN (startup_anchor + INTERVAL '30 days')::date
            ELSE NULL
          END
        ELSE (last_primary_date + make_interval(days => CASE freq
          WHEN 'weekly' THEN 4
          WHEN 'monthly' THEN 15
          WHEN 'bi_monthly' THEN 40
          WHEN 'quarterly' THEN 60
          WHEN 'semi_annual' THEN 120
          WHEN 'annual' THEN 300
          ELSE 60 END))::date
      END AS window_start,
      CASE
        WHEN eff_avo_freq IS NULL THEN last_avo_only_date
        ELSE avo_anchor_date
      END AS calc_last_avo,
      CASE
        WHEN eff_avo_freq IS NULL OR avo_anchor_date IS NULL THEN NULL
        ELSE (avo_anchor_date + make_interval(days => CASE eff_avo_freq
          WHEN 'weekly' THEN 7
          WHEN 'monthly' THEN 30
          WHEN 'bi_monthly' THEN 60
          WHEN 'quarterly' THEN 90
          WHEN 'semi_annual' THEN 180
          WHEN 'annual' THEN 365
          ELSE 60 END))::date
      END AS calc_next_avo_due
    FROM anchors
  )
  UPDATE public.facilities f
  SET ldar_last_survey_date = c.last_date,
      ldar_next_survey_due = c.next_due,
      ldar_earliest_window_date = c.window_start,
      ldar_last_avo_date = c.calc_last_avo,
      ldar_next_avo_due = c.calc_next_avo_due
  FROM calc c
  WHERE f.id = c.id
    AND (
      f.ldar_last_survey_date IS DISTINCT FROM c.last_date
      OR f.ldar_next_survey_due IS DISTINCT FROM c.next_due
      OR f.ldar_earliest_window_date IS DISTINCT FROM c.window_start
      OR f.ldar_last_avo_date IS DISTINCT FROM c.calc_last_avo
      OR f.ldar_next_avo_due IS DISTINCT FROM c.calc_next_avo_due
    );
$$;

REVOKE ALL ON FUNCTION public._recompute_ldar_survey_dates_for(uuid[]) FROM PUBLIC, anon, authenticated;

-- 4. Upgrade facilities BEFORE INSERT/UPDATE trigger to keep startup, OGI, and AVO schedules aligned
CREATE OR REPLACE FUNCTION public.sync_facility_ldar_schedule_on_frequency_change()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_freq text := COALESCE(NEW.ldar_survey_frequency, 'quarterly');
  v_due_days integer;
  v_win_days integer;
  v_startup date;
  v_eff_avo_freq text;
  v_avo_days integer;
  v_avo_anchor date;
BEGIN
  IF v_freq = 'exempt' THEN
    NEW.ldar_next_survey_due := NULL;
    NEW.ldar_earliest_window_date := NULL;
    NEW.ldar_next_avo_due := NULL;
    RETURN NEW;
  END IF;

  -- Primary schedule sync when frequency changes on a surveyed facility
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

  -- Automatic 90-day initial monitoring deadline when startup/IP date is set on an unsurveyed pad
  v_startup := COALESCE(
    NEW.ldar_startup_date,
    CASE WHEN NEW.first_prod_date > DATE '2022-12-06' THEN NEW.first_prod_date ELSE NULL END
  );
  IF NEW.ldar_last_survey_date IS NULL
     AND NEW.ldar_next_survey_due IS NULL
     AND v_startup IS NOT NULL
  THEN
    NEW.ldar_next_survey_due := (v_startup + INTERVAL '90 days')::date;
    NEW.ldar_earliest_window_date := COALESCE(NEW.ldar_earliest_window_date, (v_startup + INTERVAL '30 days')::date);
  END IF;

  -- Secondary AVO schedule sync
  v_eff_avo_freq := public._resolve_effective_ldar_avo_frequency(
    NEW.ldar_survey_frequency,
    NEW.ldar_primary_method,
    NEW.ldar_avo_frequency,
    NEW.ldar_applicable_regulations,
    NEW.ldar_regulation_schedule,
    NEW.first_prod_date
  );

  IF v_eff_avo_freq IS NULL THEN
    NEW.ldar_next_avo_due := NULL;
  ELSE
    v_avo_anchor := CASE
      WHEN NEW.ldar_last_avo_date IS NULL THEN NEW.ldar_last_survey_date
      WHEN NEW.ldar_last_survey_date IS NULL THEN NEW.ldar_last_avo_date
      ELSE GREATEST(NEW.ldar_last_avo_date, NEW.ldar_last_survey_date)
    END;
    IF v_avo_anchor IS NULL THEN
      IF TG_OP = 'UPDATE'
         AND NEW.ldar_next_avo_due IS NOT DISTINCT FROM OLD.ldar_next_avo_due
         AND (OLD.ldar_last_avo_date IS NOT NULL OR OLD.ldar_last_survey_date IS NOT NULL)
      THEN
        NEW.ldar_next_avo_due := NULL;
      END IF;
    ELSIF (
      TG_OP = 'INSERT'
      OR NEW.ldar_next_avo_due IS NULL
      OR NEW.ldar_avo_frequency IS DISTINCT FROM OLD.ldar_avo_frequency
      OR NEW.ldar_last_avo_date IS DISTINCT FROM OLD.ldar_last_avo_date
      OR NEW.ldar_last_survey_date IS DISTINCT FROM OLD.ldar_last_survey_date
      OR NEW.ldar_applicable_regulations IS DISTINCT FROM OLD.ldar_applicable_regulations
      OR NEW.ldar_primary_method IS DISTINCT FROM OLD.ldar_primary_method
    ) THEN
      v_avo_days := CASE v_eff_avo_freq
        WHEN 'weekly' THEN 7
        WHEN 'monthly' THEN 30
        WHEN 'bi_monthly' THEN 60
        WHEN 'quarterly' THEN 90
        WHEN 'semi_annual' THEN 180
        WHEN 'annual' THEN 365
        ELSE 60
      END;
      NEW.ldar_last_avo_date := v_avo_anchor;
      NEW.ldar_next_avo_due := (v_avo_anchor + make_interval(days => v_avo_days))::date;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_facilities_ldar_frequency_schedule ON public.facilities;
CREATE TRIGGER trg_facilities_ldar_frequency_schedule
  BEFORE INSERT OR UPDATE OF
    ldar_survey_frequency,
    ldar_primary_method,
    ldar_last_survey_date,
    ldar_startup_date,
    first_prod_date,
    ldar_avo_frequency,
    ldar_last_avo_date,
    ldar_applicable_regulations,
    ldar_regulation_schedule
  ON public.facilities
  FOR EACH ROW
  EXECUTE FUNCTION public.sync_facility_ldar_schedule_on_frequency_change();

-- 5. Backfill all existing facilities across all accounts
DO $$
DECLARE
  v_all_ids uuid[];
BEGIN
  SELECT array_agg(id) INTO v_all_ids FROM public.facilities;
  IF v_all_ids IS NOT NULL AND cardinality(v_all_ids) > 0 THEN
    PERFORM public._recompute_ldar_survey_dates_for(v_all_ids);
  END IF;
END $$;
