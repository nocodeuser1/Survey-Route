/*
  # Saved matches between outside-system LDAR facilities and Survey Route pads

  Why: LeakTracker Pro names its sites differently from Survey Route (and
  lists a pad's CVS / flare as its own "sub-facility"). The importer could
  only remember a manual "this LeakTracker site = that pad" choice for the
  sheet on screen, so surveys and leaks for a manually matched site did not
  follow it, and two LeakTracker records on one pad overwrote each other.

  1. ldar_external_facility_links: one row per outside facility record
     (name + sub-facility) per account. Holds every record from the export,
     matched or not, with its full source row, and the pad it belongs to.
     Several records may point at one pad. match_method says how the match
     was made (auto = id or exact name, guess = partial name, manual,
     created, skipped = user chose not to import it) or that it is still
     unmatched.
  2. ldar_surveys / ldar_leaks: external_facility_name and
     external_sub_facility, so imported history can be moved when a match
     is changed later.
  3. ldar_set_external_facility_names(): stamps those two columns on rows
     imported before they existed (matched on the source survey / leak
     number), in one call.
  4. ldar_relink_external_history(): moves every imported survey and leak
     to the pad its site's saved match points at (sub-facility records
     follow the site; names compared ignoring case and extra spaces via
     ldar_site_key()). Runs as the caller, so row-level
     security still applies.

  Additive only.
*/

CREATE TABLE IF NOT EXISTS public.ldar_external_facility_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  external_source text NOT NULL,
  external_name text NOT NULL,
  external_sub_facility text NOT NULL DEFAULT '',
  external_id text,
  external_status text,
  latitude double precision,
  longitude double precision,
  facility_id uuid REFERENCES public.facilities(id) ON DELETE SET NULL,
  match_method text NOT NULL DEFAULT 'unmatched'
    CHECK (match_method IN ('auto', 'guess', 'manual', 'created', 'skipped', 'unmatched')),
  source_record jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, external_source, external_name, external_sub_facility)
);

COMMENT ON TABLE public.ldar_external_facility_links IS
  'Every facility record from an outside LDAR system (e.g. LeakTracker Pro) and the Survey Route facility it belongs to.';

CREATE INDEX IF NOT EXISTS idx_ldar_ext_links_facility
  ON public.ldar_external_facility_links(facility_id)
  WHERE facility_id IS NOT NULL;

ALTER TABLE public.ldar_external_facility_links ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'ldar_external_facility_links' AND policyname = 'ldar_ext_links_select') THEN
    CREATE POLICY ldar_ext_links_select ON public.ldar_external_facility_links
      FOR SELECT USING (public.user_has_account_access(account_id));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'ldar_external_facility_links' AND policyname = 'ldar_ext_links_insert') THEN
    CREATE POLICY ldar_ext_links_insert ON public.ldar_external_facility_links
      FOR INSERT WITH CHECK (public.user_has_account_access(account_id));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'ldar_external_facility_links' AND policyname = 'ldar_ext_links_update') THEN
    CREATE POLICY ldar_ext_links_update ON public.ldar_external_facility_links
      FOR UPDATE USING (public.user_has_account_access(account_id))
      WITH CHECK (public.user_has_account_access(account_id));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'ldar_external_facility_links' AND policyname = 'ldar_ext_links_delete') THEN
    CREATE POLICY ldar_ext_links_delete ON public.ldar_external_facility_links
      FOR DELETE USING (public.user_has_account_access(account_id));
  END IF;
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.ldar_external_facility_links TO authenticated;

ALTER TABLE public.ldar_surveys
  ADD COLUMN IF NOT EXISTS external_facility_name text,
  ADD COLUMN IF NOT EXISTS external_sub_facility text;

ALTER TABLE public.ldar_leaks
  ADD COLUMN IF NOT EXISTS external_facility_name text,
  ADD COLUMN IF NOT EXISTS external_sub_facility text;

CREATE INDEX IF NOT EXISTS idx_ldar_surveys_ext_facility
  ON public.ldar_surveys(account_id, external_source, external_facility_name)
  WHERE external_facility_name IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_ldar_leaks_ext_facility
  ON public.ldar_leaks(account_id, external_source, external_facility_name)
  WHERE external_facility_name IS NOT NULL;

-- 3. Stamp source facility names on already-imported rows -------------------
CREATE OR REPLACE FUNCTION public.ldar_set_external_facility_names(
  p_account_id uuid,
  p_source text,
  p_table text,
  p_refs text[],
  p_names text[],
  p_subs text[]
)
RETURNS integer
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_count integer := 0;
BEGIN
  IF NOT public.user_has_account_access(p_account_id) THEN
    RAISE EXCEPTION 'No access to this account';
  END IF;
  IF p_table = 'ldar_surveys' THEN
    UPDATE public.ldar_surveys s
    SET external_facility_name = v.name,
        external_sub_facility = NULLIF(v.sub, '')
    FROM unnest(p_refs, p_names, p_subs) AS v(ref, name, sub)
    WHERE s.account_id = p_account_id
      AND s.external_source = p_source
      AND s.external_ref = v.ref
      AND (s.external_facility_name IS DISTINCT FROM v.name
           OR s.external_sub_facility IS DISTINCT FROM NULLIF(v.sub, ''));
    GET DIAGNOSTICS v_count = ROW_COUNT;
  ELSIF p_table = 'ldar_leaks' THEN
    UPDATE public.ldar_leaks l
    SET external_facility_name = v.name,
        external_sub_facility = NULLIF(v.sub, '')
    FROM unnest(p_refs, p_names, p_subs) AS v(ref, name, sub)
    WHERE l.account_id = p_account_id
      AND l.external_source = p_source
      AND l.external_ref = v.ref
      AND (l.external_facility_name IS DISTINCT FROM v.name
           OR l.external_sub_facility IS DISTINCT FROM NULLIF(v.sub, ''));
    GET DIAGNOSTICS v_count = ROW_COUNT;
  ELSE
    RAISE EXCEPTION 'Unknown table %', p_table;
  END IF;
  RETURN v_count;
END;
$$;
REVOKE ALL ON FUNCTION public.ldar_set_external_facility_names(uuid, text, text, text[], text[], text[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ldar_set_external_facility_names(uuid, text, text, text[], text[], text[]) TO authenticated;

-- 4. Move imported history to the facility each saved match points at -------
-- A LeakTracker site name is the unit of matching: a site's sub-facility
-- records (CVS, flare...) always go to the site's pad. Names are compared
-- ignoring case and extra spaces but not punctuation ("Federal 1-12H" and
-- "Federal 11-2H" stay two sites), the same way the importer does (siteKey
-- in LDARImportModal.tsx). When a site has
-- several saved links, a manual choice wins, then a pad created for it,
-- then an automatic (id / exact name) match, then a partial-name guess;
-- ties go to the site's own record, then the most recently saved. The
-- importer ranks them the same way.
CREATE OR REPLACE FUNCTION public.ldar_site_key(p_name text)
RETURNS text
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
  SELECT btrim(regexp_replace(lower(coalesce(p_name, '')), '\s+', ' ', 'g'));
$$;

CREATE OR REPLACE FUNCTION public.ldar_relink_external_history(
  p_account_id uuid,
  p_source text
)
RETURNS TABLE (surveys_moved integer, leaks_moved integer)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_surveys integer := 0;
  v_leaks integer := 0;
BEGIN
  IF NOT public.user_has_account_access(p_account_id) THEN
    RAISE EXCEPTION 'No access to this account';
  END IF;

  WITH best AS (
    SELECT DISTINCT ON (public.ldar_site_key(l.external_name))
      public.ldar_site_key(l.external_name) AS n,
      l.facility_id
    FROM public.ldar_external_facility_links l
    WHERE l.account_id = p_account_id
      AND l.external_source = p_source
      AND l.facility_id IS NOT NULL
    ORDER BY public.ldar_site_key(l.external_name),
      CASE l.match_method
        WHEN 'manual' THEN 4 WHEN 'created' THEN 3 WHEN 'auto' THEN 2 ELSE 1
      END DESC,
      (l.external_sub_facility = '') DESC,
      l.updated_at DESC,
      l.external_name,
      l.external_sub_facility
  ),
  target AS (
    SELECT s.id, b.facility_id AS fid
    FROM public.ldar_surveys s
    JOIN best b ON b.n = public.ldar_site_key(s.external_facility_name)
    WHERE s.account_id = p_account_id
      AND s.external_source = p_source
      AND s.external_facility_name IS NOT NULL
  )
  UPDATE public.ldar_surveys s
  SET facility_id = t.fid
  FROM target t
  WHERE s.id = t.id AND t.fid IS NOT NULL AND s.facility_id IS DISTINCT FROM t.fid;
  GET DIAGNOSTICS v_surveys = ROW_COUNT;

  WITH best AS (
    SELECT DISTINCT ON (public.ldar_site_key(l.external_name))
      public.ldar_site_key(l.external_name) AS n,
      l.facility_id
    FROM public.ldar_external_facility_links l
    WHERE l.account_id = p_account_id
      AND l.external_source = p_source
      AND l.facility_id IS NOT NULL
    ORDER BY public.ldar_site_key(l.external_name),
      CASE l.match_method
        WHEN 'manual' THEN 4 WHEN 'created' THEN 3 WHEN 'auto' THEN 2 ELSE 1
      END DESC,
      (l.external_sub_facility = '') DESC,
      l.updated_at DESC,
      l.external_name,
      l.external_sub_facility
  ),
  target AS (
    SELECT k.id, b.facility_id AS fid
    FROM public.ldar_leaks k
    JOIN best b ON b.n = public.ldar_site_key(k.external_facility_name)
    WHERE k.account_id = p_account_id
      AND k.external_source = p_source
      AND k.external_facility_name IS NOT NULL
  )
  UPDATE public.ldar_leaks k
  SET facility_id = t.fid
  FROM target t
  WHERE k.id = t.id AND t.fid IS NOT NULL AND k.facility_id IS DISTINCT FROM t.fid;
  GET DIAGNOSTICS v_leaks = ROW_COUNT;

  surveys_moved := v_surveys;
  leaks_moved := v_leaks;
  RETURN NEXT;
END;
$$;
REVOKE ALL ON FUNCTION public.ldar_relink_external_history(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ldar_relink_external_history(uuid, text) TO authenticated;
