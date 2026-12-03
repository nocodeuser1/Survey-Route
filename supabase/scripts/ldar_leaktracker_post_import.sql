/*
  One-time clean-up after importing LeakTracker Pro history (Facilities,
  Surveys, Leaks sheets). Safe to run more than once. Only touches
  facilities the importer tagged with ldar_external_source = 'LeakTracker Pro'.

  1. Survey frequency from the LeakTracker regulation text (the OGI program
     wins; plain OOOOa = semi-annual). Sites LeakTracker lists as
     Deactivated become 'exempt' so they never show as overdue.
     Same rules as deriveLdarFrequency() in LDARImportModal.tsx.
  2. Recompute last survey / next due / window dates from the imported
     surveys with the same function the survey trigger uses.
  3. Recompute the open / DOR leak counters.
  4. Returns a per-facility summary to eyeball.
*/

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
)
UPDATE public.facilities f
SET ldar_survey_frequency = CASE
    WHEN freq.word IN ('bimonthly', 'bi-monthly') THEN 'bi_monthly'
    WHEN freq.word IN ('semi-annual', 'semiannual') THEN 'semi_annual'
    ELSE freq.word
  END
FROM freq
WHERE f.id = freq.id
  AND freq.word IS NOT NULL;

SELECT public._recompute_facility_ldar_survey_dates(id)
FROM public.facilities
WHERE ldar_external_source = 'LeakTracker Pro';

SELECT public._recompute_facility_ldar_leak_counts(id)
FROM public.facilities
WHERE ldar_external_source = 'LeakTracker Pro';

SELECT
  f.name,
  f.status,
  f.ldar_external_status,
  f.ldar_survey_frequency,
  f.ldar_last_survey_date,
  f.ldar_next_survey_due,
  (SELECT count(*) FROM public.ldar_surveys s WHERE s.facility_id = f.id) AS surveys,
  (SELECT count(*) FROM public.ldar_leaks l WHERE l.facility_id = f.id) AS leaks,
  (SELECT count(*) FROM public.ldar_leaks l WHERE l.facility_id = f.id AND l.survey_id IS NULL) AS leaks_without_survey
FROM public.facilities f
WHERE f.ldar_external_source = 'LeakTracker Pro'
ORDER BY f.status, f.name;
