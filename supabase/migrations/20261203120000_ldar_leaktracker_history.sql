/*
  # LDAR history import fields (LeakTracker Pro and other outside systems)

  Gives every account a place to hold a full LDAR history brought over from
  another system, so it lands in the existing LDAR tables instead of in notes:

  1. facilities: source system + its facility id/status, startup date,
     the per-regulation schedule (regulation, survey method, effective date)
     and a jsonb bag for the remaining descriptive fields (time zone, API,
     state facility id, well number, component count, service type...).
  2. ldar_surveys: source system + its survey number, start/end times
     already exist; adds the regulations the survey was done under, the
     open / re-surveyed leak counts the source reported, and a jsonb bag.
  3. ldar_leaks: source system + its leak number and survey number (used to
     link each leak to its survey), the original LDAR tag, and a jsonb bag.
  4. Unique indexes on (account_id, external_source, external_ref) so
     re-running an import never double-inserts, and same-day surveys at one
     facility are no longer collapsed into one.

  Additive only: every column is nullable or has a default; nothing existing
  is rewritten.
*/

-- 1. Facilities --------------------------------------------------------------
ALTER TABLE public.facilities
  ADD COLUMN IF NOT EXISTS ldar_external_source text,
  ADD COLUMN IF NOT EXISTS ldar_external_id text,
  ADD COLUMN IF NOT EXISTS ldar_external_status text,
  ADD COLUMN IF NOT EXISTS ldar_startup_date date,
  ADD COLUMN IF NOT EXISTS ldar_regulation_schedule jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS ldar_source_metadata jsonb NOT NULL DEFAULT '{}'::jsonb;

COMMENT ON COLUMN public.facilities.ldar_regulation_schedule IS
  'Array of {regulation, survey_method, effective_date} from the source LDAR system.';

CREATE INDEX IF NOT EXISTS idx_facilities_ldar_external
  ON public.facilities(account_id, ldar_external_source, ldar_external_id)
  WHERE ldar_external_id IS NOT NULL;

-- 2. Surveys -----------------------------------------------------------------
ALTER TABLE public.ldar_surveys
  ADD COLUMN IF NOT EXISTS external_source text,
  ADD COLUMN IF NOT EXISTS external_ref text,
  ADD COLUMN IF NOT EXISTS regulations text[] NOT NULL DEFAULT '{}'::text[],
  ADD COLUMN IF NOT EXISTS open_leaks_at_survey integer,
  ADD COLUMN IF NOT EXISTS resurveyed_leaks_count integer,
  ADD COLUMN IF NOT EXISTS source_metadata jsonb NOT NULL DEFAULT '{}'::jsonb;

CREATE UNIQUE INDEX IF NOT EXISTS uq_ldar_surveys_external
  ON public.ldar_surveys(account_id, external_source, external_ref)
  WHERE external_ref IS NOT NULL;

-- 3. Leaks -------------------------------------------------------------------
ALTER TABLE public.ldar_leaks
  ADD COLUMN IF NOT EXISTS external_source text,
  ADD COLUMN IF NOT EXISTS external_ref text,
  ADD COLUMN IF NOT EXISTS external_survey_ref text,
  ADD COLUMN IF NOT EXISTS original_tag text,
  ADD COLUMN IF NOT EXISTS source_metadata jsonb NOT NULL DEFAULT '{}'::jsonb;

CREATE UNIQUE INDEX IF NOT EXISTS uq_ldar_leaks_external
  ON public.ldar_leaks(account_id, external_source, external_ref)
  WHERE external_ref IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_ldar_leaks_survey
  ON public.ldar_leaks(survey_id)
  WHERE survey_id IS NOT NULL;
