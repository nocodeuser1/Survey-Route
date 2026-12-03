/*
  # Private `survey-photos` bucket for hands-free survey photos

  Hands-free mode used to store every photo inline in
  facility_survey_data.photos as a base64 data URL. New photos are uploaded to
  this private bucket instead and the row keeps only `{ id, path, caption, ... }`.
  Existing rows are not migrated: legacy base64 entries keep working.

  Every object is stored as `<account_id>/<facility_id>/<photo_id>.jpg`, so the
  first path segment is the account id. Like the inspection-photos policies
  (20261029190000_inspection_photos_storage_account_scope.sql), each policy
  requires that segment to be an account the user can access
  (public.user_has_account_access). A first segment that is not a uuid fails
  the check: the CASE only casts after the format test passes, so a bad path
  never raises an error.

  There is no UPDATE policy: the app never overwrites an object (a retried
  upload that finds the object already there is treated as done).

  Until this runs, uploads fail and the app falls back to storing base64 in the
  row, logging a warning. Saving a survey never fails because of it.

  Not applied automatically: paste into the Supabase SQL editor and run.
*/

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('survey-photos', 'survey-photos', false, 10485760, ARRAY['image/*'])
ON CONFLICT (id) DO NOTHING;

DROP POLICY IF EXISTS "Users can view their account survey photos" ON storage.objects;
DROP POLICY IF EXISTS "Users can upload their account survey photos" ON storage.objects;
DROP POLICY IF EXISTS "Users can delete their account survey photos" ON storage.objects;

CREATE POLICY "Users can view their account survey photos"
  ON storage.objects FOR SELECT
  TO authenticated
  USING (
    bucket_id = 'survey-photos'
    AND public.user_has_account_access(
      CASE
        WHEN (storage.foldername(objects.name))[1] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        THEN ((storage.foldername(objects.name))[1])::uuid
      END
    )
  );

CREATE POLICY "Users can upload their account survey photos"
  ON storage.objects FOR INSERT
  TO authenticated
  WITH CHECK (
    bucket_id = 'survey-photos'
    AND public.user_has_account_access(
      CASE
        WHEN (storage.foldername(objects.name))[1] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        THEN ((storage.foldername(objects.name))[1])::uuid
      END
    )
  );

CREATE POLICY "Users can delete their account survey photos"
  ON storage.objects FOR DELETE
  TO authenticated
  USING (
    bucket_id = 'survey-photos'
    AND public.user_has_account_access(
      CASE
        WHEN (storage.foldername(objects.name))[1] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        THEN ((storage.foldername(objects.name))[1])::uuid
      END
    )
  );
