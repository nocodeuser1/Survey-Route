/*
  One-time clean-up after importing LeakTracker Pro history (Facilities,
  Surveys, Leaks sheets). Safe to run more than once. Only touches
  facilities the importer tagged with ldar_external_source = 'LeakTracker Pro'.

  Needs migration 20261203150000_ldar_batch_facility_rollups.sql first
  (it adds the set-based roll-up functions used in steps 2 and 3).

  Every step is a single set-based statement and only writes rows whose
  values actually change, so the whole script runs in seconds. If the SQL
  editor still times out, run the steps one at a time.

  1. Survey frequency from the LeakTracker regulation text (the OGI program
     wins; plain OOOOa = semi-annual). Sites LeakTracker lists as
     Deactivated become 'exempt' so they never show as overdue.
     Same rules as deriveLdarFrequency() in LDARImportModal.tsx.
  2. Recompute last survey / next due / window dates from the imported
     surveys (same rules as the ldar_surveys trigger).
  3. Recompute the open / DOR leak counters.
  4. A per-facility summary to eyeball.
*/

-- Step 1 ---------------------------------------------------------------------
WITH src AS (
  SELECT
    f.id,
    f.ldar_external_status AS st,
    lower(
      coalesce(f.ldar_source_metadata->>'regulations_text', '') || ' ' ||
      coalesce((
        SELECT string_agg((e->>'regulation') || ' ' || coalesce(e->>'survey_method', ''), ', ')
        FROM jsonb_array_elements(f.ldar_regulation_schedule) e
      ), '')
    ) AS t
  FROM public.facilities f
  WHERE f.ldar_external_source = 'LeakTracker Pro'
),
freq AS (
  SELECT
    id,
    CASE
      WHEN st ILIKE '%deactiv%' THEN 'exempt'
      ELSE coalesce(
        (regexp_match(t, '(weekly|bimonthly|bi-monthly|monthly|quarterly|semi-annual|semiannual|annual)\s+ogi'))[1],
        (regexp_match(t, '(weekly|bimonthly|bi-monthly|monthly|quarterly|semi-annual|semiannual|annual)\s+(avo|method 21)'))[1],
        CASE WHEN t LIKE '%ooooa%' THEN 'semi-annual' END
      )
    END AS word
  FROM src
),
mapped AS (
  SELECT
    id,
    CASE
      WHEN word IN ('bimonthly', 'bi-monthly') THEN 'bi_monthly'
      WHEN word IN ('semi-annual', 'semiannual') THEN 'semi_annual'
      ELSE word
    END AS frequency
  FROM freq
  WHERE word IS NOT NULL
)
UPDATE public.facilities f
SET ldar_survey_frequency = m.frequency
FROM mapped m
WHERE f.id = m.id
  AND f.ldar_survey_frequency IS DISTINCT FROM m.frequency;

-- Step 2 ---------------------------------------------------------------------
SELECT public._recompute_ldar_survey_dates_for(ARRAY(
  SELECT id FROM public.facilities WHERE ldar_external_source = 'LeakTracker Pro'
));

-- Step 3 ---------------------------------------------------------------------
SELECT public._recompute_ldar_leak_counts_for(ARRAY(
  SELECT id FROM public.facilities WHERE ldar_external_source = 'LeakTracker Pro'
));

-- Step 4: summary ------------------------------------------------------------
SELECT
  f.name,
  f.status,
  f.ldar_external_status,
  f.ldar_survey_frequency,
  f.ldar_last_survey_date,
  f.ldar_next_survey_due,
  f.ldar_open_leaks_count,
  COALESCE(s.surveys, 0) AS surveys,
  COALESCE(l.leaks, 0) AS leaks,
  COALESCE(l.leaks_without_survey, 0) AS leaks_without_survey
FROM public.facilities f
LEFT JOIN (
  SELECT facility_id, count(*) AS surveys
  FROM public.ldar_surveys
  GROUP BY facility_id
) s ON s.facility_id = f.id
LEFT JOIN (
  SELECT facility_id,
         count(*) AS leaks,
         count(*) FILTER (WHERE survey_id IS NULL) AS leaks_without_survey
  FROM public.ldar_leaks
  GROUP BY facility_id
) l ON l.facility_id = f.id
WHERE f.ldar_external_source = 'LeakTracker Pro'
ORDER BY f.status, f.name;
